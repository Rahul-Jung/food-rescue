-- 0028_cron_orders (T8.6). Plan section 12 calls this 0025_cron_orders.
--   mark-no-shows (every 5 min, BR7): paid orders past pickup end + grace ->
--     no_show; the vendor is paid minus commission (same ledger moves as
--     Collected, BR9). No refund.
--   pickup-reminders (every 5 min, C5): push 30 minutes before pickup start;
--     an order placed later than that gets "ready now" once pickup starts.
--     Only for customers with pickup reminders on (C-25). Sent once per order.
--   Pay at pickup (section 7, behind pay_at_pickup_enabled): create_order_hold
--     takes a payment mode; at_pickup skips pending_payment and starts as paid
--     with a code, no payment row and no ledger rows; the vendor collects cash
--     or their own QR. Commission for these is invoiced by hand (AD-06).

alter table public.orders add column reminder_sent_at timestamptz;

-- mark-no-shows ------------------------------------------------------------------------
create function public.mark_no_shows()
returns int
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_grace int := coalesce((public.app_setting('pickup_grace_minutes') #>> '{}')::int, 15);
  r record;
  o public.orders%rowtype;
  n int := 0;
begin
  for r in
    select o2.id from public.orders o2 join public.offers f on f.id = o2.offer_id
     where o2.status = 'paid' and f.pickup_end + make_interval(mins => v_grace) < now()
     order by f.pickup_end
     for update of o2 skip locked
  loop
    o := public.transition_order(r.id, 'no_show', null, 'not collected by pickup end + grace');
    perform public.release_order_money(o);
    n := n + 1;
  end loop;
  return n;
end;
$$;
revoke execute on function public.mark_no_shows() from public, anon, authenticated;
grant execute on function public.mark_no_shows() to service_role;

-- pickup-reminders ---------------------------------------------------------------------
create function public.pickup_reminders()
returns int
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  r record;
  n int := 0;
begin
  for r in
    select o.id, o.customer_id, o.created_at, f.title, f.pickup_start, f.pickup_end, v.name as vendor
      from public.orders o
      join public.offers f on f.id = o.offer_id
      join public.vendors v on v.id = o.vendor_id
      join public.profiles p on p.id = o.customer_id
     where o.status = 'paid' and o.reminder_sent_at is null
       and p.pickup_reminders and p.status = 'active'
       and f.pickup_start is not null and f.pickup_end > now()
       and (
         -- placed before the 30-minute mark: remind at the mark
         (o.created_at <= f.pickup_start - interval '30 minutes' and now() >= f.pickup_start - interval '30 minutes')
         -- placed later: "ready now" once pickup starts
         or (o.created_at > f.pickup_start - interval '30 minutes' and now() >= f.pickup_start)
       )
     for update of o skip locked
  loop
    insert into public.notifications (user_id, type, title_key, body_key, data)
    values (r.customer_id,
            case when r.created_at > r.pickup_start - interval '30 minutes' then 'pickup_ready' else 'pickup_soon' end,
            case when r.created_at > r.pickup_start - interval '30 minutes'
                 then 'notif.pickup_ready.title' else 'notif.pickup_soon.title' end,
            case when r.created_at > r.pickup_start - interval '30 minutes'
                 then 'notif.pickup_ready.body' else 'notif.pickup_soon.body' end,
            jsonb_build_object('order_id', r.id, 'offer', r.title, 'vendor', r.vendor,
                               'pickup_start', r.pickup_start));
    update public.orders set reminder_sent_at = now() where id = r.id;
    n := n + 1;
  end loop;
  return n;
end;
$$;
revoke execute on function public.pickup_reminders() from public, anon, authenticated;
grant execute on function public.pickup_reminders() to service_role;

select cron.schedule('mark-no-shows', '*/5 * * * *', $$select public.mark_no_shows()$$);
select cron.schedule('pickup-reminders', '*/5 * * * *', $$select public.pickup_reminders()$$);

-- Pay at pickup: create_order_hold gets a payment mode -------------------------------
drop function public.create_order_hold(uuid, uuid, int);

create function public.create_order_hold(
  p_customer_id uuid,
  p_offer_id uuid,
  p_quantity int,
  p_payment_mode text default 'online'
)
returns public.orders
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c public.profiles%rowtype;
  o public.offers%rowtype;
  v public.vendors%rowtype;
  n public.orders%rowtype;
  v_max int := (public.app_setting('max_order_qty_per_order') #>> '{}')::int;
  v_rate int := (public.app_setting('order_rate_per_minute') #>> '{}')::int;
  v_hold int := (public.app_setting('hold_minutes') #>> '{}')::int;
  v_recent int;
  v_rate_bp int;
  v_mode text := coalesce(p_payment_mode, 'online');
begin
  -- Lock the customer row first so one person's parallel taps queue up and
  -- the rate limit counts them all.
  select * into c from public.profiles where id = p_customer_id for update;
  if not found then
    raise exception 'NOT_AUTHENTICATED' using errcode = '42501';
  end if;
  if c.status <> 'active' then
    raise exception 'ACCOUNT_SUSPENDED' using errcode = '42501';
  end if;
  if v_mode not in ('online', 'at_pickup') then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'payment_mode';
  end if;
  if v_mode = 'at_pickup'
     and (public.app_setting('pay_at_pickup_enabled') #>> '{}') is distinct from 'true' then
    raise exception 'FORBIDDEN' using errcode = '42501', detail = 'payment_mode';
  end if;
  if p_quantity is null or p_quantity < 1 or p_quantity > v_max then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'quantity';
  end if;

  select count(*) into v_recent from public.orders
   where customer_id = p_customer_id and created_at > now() - interval '1 minute';
  if v_recent >= v_rate then
    raise exception 'RATE_LIMITED' using errcode = '22023';
  end if;

  -- The row lock: two buyers of the last unit queue here; the second one
  -- sees the first one's reservation.
  select * into o from public.offers where id = p_offer_id for update;
  if not found or o.offer_kind <> 'surplus' then
    raise exception 'OFFER_UNAVAILABLE' using errcode = '22023';
  end if;
  select * into v from public.vendors where id = o.vendor_id;
  if v.status <> 'approved' or o.status not in ('live', 'sold_out') or o.expires_at <= now() then
    raise exception 'OFFER_UNAVAILABLE' using errcode = '22023';
  end if;
  if o.status = 'sold_out' or o.quantity_total - o.quantity_reserved < p_quantity then
    raise exception 'QUANTITY_EXCEEDED' using errcode = '22023';
  end if;

  v_rate_bp := case when v.commission_free_until is not null and now() < v.commission_free_until
                    then 0 else v.commission_rate_bp end;

  if v_mode = 'online' then
    insert into public.orders (customer_id, vendor_id, offer_id, quantity, unit_price, total,
                               commission_rate_bp, status, hold_expires_at, payment_mode)
    values (c.id, v.id, o.id, p_quantity, o.price, o.price * p_quantity,
            v_rate_bp, 'pending_payment', now() + make_interval(mins => v_hold), 'online')
    returning * into n;
    -- "(new) -> pending_payment" is the first event of every online order.
    insert into public.order_events (order_id, from_status, to_status, actor_id, reason)
    values (n.id, null, 'pending_payment', c.id, null);
  else
    -- Pay at pickup: paid at once, with a code, no payment row, no ledger rows.
    insert into public.orders (customer_id, vendor_id, offer_id, quantity, unit_price, total,
                               commission_rate_bp, status, paid_at, code, payment_mode)
    values (c.id, v.id, o.id, p_quantity, o.price, o.price * p_quantity,
            v_rate_bp, 'paid', now(), public.generate_pickup_code(v.id), 'at_pickup')
    returning * into n;
    insert into public.order_events (order_id, from_status, to_status, actor_id, reason)
    values (n.id, null, 'paid', c.id, 'pay at pickup');
    insert into public.notifications (user_id, type, title_key, body_key, data) values
      (c.id, 'order_reserved', 'notif.order_reserved.title', 'notif.order_reserved.body',
       jsonb_build_object('order_id', n.id, 'offer', o.title)),
      (v.owner_id, 'new_order', 'notif.new_order_cash.title', 'notif.new_order_cash.body',
       jsonb_build_object('order_id', n.id, 'offer', o.title, 'quantity', n.quantity));
  end if;

  update public.offers
     set quantity_reserved = quantity_reserved + p_quantity,
         status = case when quantity_reserved + p_quantity >= quantity_total
                       then 'sold_out'::public.offer_status else status end
   where id = o.id;
  return n;
end;
$$;
revoke execute on function public.create_order_hold(uuid, uuid, int, text) from public, anon, authenticated;
grant execute on function public.create_order_hold(uuid, uuid, int, text) to service_role;
