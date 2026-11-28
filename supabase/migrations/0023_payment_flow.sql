-- 0023_payment_flow (T7.3, T7.4, T7.7): the database half of payment-init and
-- payment-verify, plus the customer's read functions for C-14 to C-21.
--   start_payment: payments row "initiated" for a pending_payment order; the
--     amount is orders.total, never a number from the app (T7.3).
--   set_payment_pidx: stores Khalti's pidx after initiate.
--   settle_payment: one transaction (T7.4): payment verified, order paid,
--     pickup code issued, ledger sale +total to pending, notifications for both
--     sides. Idempotent: a second call for the same payment or provider_txn_id
--     returns the stored result and does nothing (N6). Money that arrives after
--     the hold expired is honoured if the units are still free, otherwise the
--     payment gets a full refund request (late-money rule, T7.5).
--   fail_payment: initiated -> failed; the order keeps its hold (C-15).
--   my_orders / my_order / my_payments: C-17, C-16 + C-18, C-21.
--   orders joins the supabase_realtime publication (C-14, C-16, C-17).

-- Late money: an expired hold may still become paid (honoured), see above.
create or replace function public.order_move_allowed(p_from public.order_status, p_to public.order_status)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select (p_from, p_to) in (
    ('pending_payment'::public.order_status, 'paid'::public.order_status),
    ('pending_payment', 'expired_hold'),
    ('expired_hold', 'paid'),
    ('paid', 'collected'),
    ('paid', 'no_show'),
    ('paid', 'cancelled_by_customer'),
    ('paid', 'cancelled_by_vendor'),
    ('cancelled_by_customer', 'refunded'),
    ('cancelled_by_vendor', 'refunded'),
    ('collected', 'refunded'),
    ('no_show', 'refunded')
  );
$$;

-- start_payment -----------------------------------------------------------------------
create function public.start_payment(p_customer_id uuid, p_order_id uuid, p_provider public.pay_provider)
returns public.payments
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c public.profiles%rowtype;
  o public.orders%rowtype;
  n public.payments%rowtype;
  v_tries int;
begin
  select * into c from public.profiles where id = p_customer_id;
  if not found then
    raise exception 'NOT_AUTHENTICATED' using errcode = '42501';
  end if;
  if c.status <> 'active' then
    raise exception 'ACCOUNT_SUSPENDED' using errcode = '42501';
  end if;
  if p_provider is null then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'provider';
  end if;
  if (public.app_setting('payments_enabled') #>> '{}') is distinct from 'true'
     or (public.app_setting(p_provider::text || '_enabled') #>> '{}') is distinct from 'true' then
    raise exception 'FORBIDDEN' using errcode = '42501', detail = 'provider';
  end if;

  select * into o from public.orders where id = p_order_id for update;
  if not found or o.customer_id <> p_customer_id then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'order_id';
  end if;
  if o.payment_mode <> 'online' then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'payment_mode';
  end if;
  if o.status = 'expired_hold' or (o.status = 'pending_payment' and o.hold_expires_at <= now()) then
    raise exception 'HOLD_EXPIRED' using errcode = '22023';
  end if;
  if o.status <> 'pending_payment' then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'status';
  end if;

  select count(*) into v_tries from public.payments where order_id = o.id;
  if v_tries >= 5 then
    raise exception 'RATE_LIMITED' using errcode = '22023';
  end if;

  insert into public.payments (order_id, provider, transaction_uuid, amount, status)
  values (o.id, p_provider, gen_random_uuid()::text, o.total, 'initiated')
  returning * into n;
  return n;
end;
$$;
revoke execute on function public.start_payment(uuid, uuid, public.pay_provider) from public, anon, authenticated;
grant execute on function public.start_payment(uuid, uuid, public.pay_provider) to service_role;

create function public.set_payment_pidx(p_payment_id uuid, p_pidx text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_pidx is null or btrim(p_pidx) = '' then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'pidx';
  end if;
  perform set_config('app.money_write', 'on', true);
  update public.payments set pidx = p_pidx
   where id = p_payment_id and provider = 'khalti' and pidx is null;
  perform set_config('app.money_write', 'off', true);
  if not found then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'payment_id';
  end if;
end;
$$;
revoke execute on function public.set_payment_pidx(uuid, text) from public, anon, authenticated;
grant execute on function public.set_payment_pidx(uuid, text) to service_role;

-- Notifications for a paid order: customer (code ready) and vendor (new order).
create function public.notify_order_paid(o public.orders)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_title text;
begin
  select owner_id into v_owner from public.vendors where id = o.vendor_id;
  select title into v_title from public.offers where id = o.offer_id;
  insert into public.notifications (user_id, type, title_key, body_key, data) values
    (o.customer_id, 'order_paid', 'notif.order_paid.title', 'notif.order_paid.body',
     jsonb_build_object('order_id', o.id, 'offer', v_title)),
    (v_owner, 'new_order', 'notif.new_order.title', 'notif.new_order.body',
     jsonb_build_object('order_id', o.id, 'offer', v_title, 'quantity', o.quantity));
end;
$$;
revoke execute on function public.notify_order_paid(public.orders) from public, anon, authenticated;

-- settle_payment ----------------------------------------------------------------------
create function public.settle_payment(
  p_payment_id uuid,
  p_provider_txn_id text,
  p_amount bigint,
  p_raw jsonb default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  p public.payments%rowtype;
  o public.orders%rowtype;
  f public.offers%rowtype;
  v_result text;
  v_txn text := nullif(btrim(coalesce(p_provider_txn_id, '')), '');
begin
  select * into p from public.payments where id = p_payment_id for update;
  if not found then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'payment_id';
  end if;
  select * into o from public.orders where id = p.order_id for update;

  -- N6: already settled -> the stored result, nothing written.
  if p.status in ('verified', 'refunded', 'partially_refunded') then
    return jsonb_build_object('result', 'already', 'payment_id', p.id, 'order_id', o.id,
                              'order_status', o.status, 'payment_status', p.status);
  end if;
  -- The same gateway transaction already settled another payment row.
  if v_txn is not null and exists (
    select 1 from public.payments
     where provider = p.provider and provider_txn_id = v_txn and id <> p.id
  ) then
    return jsonb_build_object('result', 'duplicate_txn', 'payment_id', p.id, 'order_id', o.id,
                              'order_status', o.status, 'payment_status', p.status);
  end if;

  perform set_config('app.money_write', 'on', true);

  -- Amount must equal what we asked for and orders.total.
  if p_amount is null or p_amount <> p.amount or p_amount <> o.total then
    update public.payments
       set status = 'failed',
           raw_response = coalesce(p_raw, '{}'::jsonb)
                          || jsonb_build_object('error', 'AMOUNT_MISMATCH', 'gateway_amount', p_amount)
     where id = p.id;
    perform set_config('app.money_write', 'off', true);
    return jsonb_build_object('result', 'amount_mismatch', 'payment_id', p.id, 'order_id', o.id,
                              'order_status', o.status, 'payment_status', 'failed');
  end if;

  update public.payments
     set status = 'verified', provider_txn_id = v_txn, raw_response = p_raw, verified_at = now()
   where id = p.id;

  if o.status = 'pending_payment' then
    v_result := 'paid';
  elsif o.status = 'expired_hold' then
    -- Late money: honour the order if the units are still free.
    select * into f from public.offers where id = o.offer_id for update;
    if f.status = 'live' and f.expires_at > now()
       and f.quantity_total - f.quantity_reserved >= o.quantity then
      update public.offers
         set quantity_reserved = quantity_reserved + o.quantity,
             status = case when quantity_reserved + o.quantity >= quantity_total
                           then 'sold_out'::public.offer_status else status end
       where id = f.id;
      v_result := 'paid_late';
    else
      v_result := 'refund_late';
    end if;
  else
    -- The order was already paid by another payment (or moved on): refund this one.
    v_result := 'refund_duplicate';
  end if;

  if v_result in ('paid', 'paid_late') then
    o := public.transition_order(o.id, 'paid', null,
           case when v_result = 'paid_late' then 'payment after hold, units still free'
                else 'payment verified' end);
    insert into public.ledger_entries (vendor_id, order_id, type, bucket, amount, memo)
    values (o.vendor_id, o.id, 'sale', 'pending', o.total, 'payment ' || p.id::text);
    perform public.notify_order_paid(o);
  else
    insert into public.refunds (payment_id, order_id, amount, reason, status)
    values (p.id, o.id, p.amount,
            case when v_result = 'refund_late' then 'late payment: hold expired, no units left'
                 else 'duplicate payment for an already paid order' end,
            'requested');
    insert into public.notifications (user_id, type, title_key, body_key, data)
    values (o.customer_id, 'payment_refund', 'notif.payment_refund.title',
            'notif.payment_refund.body', jsonb_build_object('order_id', o.id));
  end if;

  perform set_config('app.money_write', 'off', true);
  return jsonb_build_object('result', v_result, 'payment_id', p.id, 'order_id', o.id,
                            'order_status', o.status, 'payment_status', 'verified');
end;
$$;
revoke execute on function public.settle_payment(uuid, text, bigint, jsonb) from public, anon, authenticated;
grant execute on function public.settle_payment(uuid, text, bigint, jsonb) to service_role;

-- fail_payment: the gateway said failed / cancelled / expired. Only an
-- initiated payment moves; the order keeps its hold.
create function public.fail_payment(p_payment_id uuid, p_raw jsonb default null)
returns public.payment_status
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  p public.payments%rowtype;
begin
  select * into p from public.payments where id = p_payment_id for update;
  if not found then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'payment_id';
  end if;
  if p.status <> 'initiated' then
    return p.status;
  end if;
  perform set_config('app.money_write', 'on', true);
  update public.payments set status = 'failed', raw_response = p_raw where id = p.id;
  perform set_config('app.money_write', 'off', true);
  return 'failed';
end;
$$;
revoke execute on function public.fail_payment(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.fail_payment(uuid, jsonb) to service_role;

-- What payment-verify needs about one payment (service role).
create function public.payment_for_verify(p_payment_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p.id, 'order_id', p.order_id, 'provider', p.provider, 'status', p.status,
    'transaction_uuid', p.transaction_uuid, 'pidx', p.pidx, 'amount', p.amount,
    'order_total', o.total, 'order_status', o.status, 'created_at', p.created_at)
  from public.payments p join public.orders o on o.id = p.order_id
  where p.id = p_payment_id;
$$;
revoke execute on function public.payment_for_verify(uuid) from public, anon, authenticated;
grant execute on function public.payment_for_verify(uuid) to service_role;

-- Customer reads (C-16, C-17, C-18, C-21) ---------------------------------------------
-- my_orders (C-17): Upcoming = pending_payment / paid; Past = everything else.
-- Paginated by created_at (pass the last row's created_at as p_before).
create function public.my_orders(p_tab text, p_before timestamptz default null, p_limit int default 20)
returns table (
  id uuid, status public.order_status, quantity int, total bigint, created_at timestamptz,
  hold_expires_at timestamptz, paid_at timestamptz, offer_id uuid, offer_title text,
  offer_title_ne text, vendor_name text, pickup_start timestamptz, pickup_end timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'NOT_AUTHENTICATED' using errcode = '42501';
  end if;
  if not public.jwt_is_active() then
    raise exception 'ACCOUNT_SUSPENDED' using errcode = '42501';
  end if;
  if p_tab is null or p_tab not in ('upcoming', 'past') then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'tab';
  end if;
  return query
    select o.id, o.status, o.quantity, o.total, o.created_at, o.hold_expires_at, o.paid_at,
           o.offer_id, f.title, f.title_ne, v.name, f.pickup_start, f.pickup_end
      from public.orders o
      join public.offers f on f.id = o.offer_id
      join public.vendors v on v.id = o.vendor_id
     where o.customer_id = auth.uid()
       and (case when p_tab = 'upcoming' then o.status in ('pending_payment', 'paid')
                 else o.status not in ('pending_payment', 'paid') end)
       and (p_before is null or o.created_at < p_before)
     order by o.created_at desc
     limit least(greatest(coalesce(p_limit, 20), 1), 50);
end;
$$;
revoke execute on function public.my_orders(text, timestamptz, int) from public, anon;
grant execute on function public.my_orders(text, timestamptz, int) to authenticated;

-- my_order (C-14, C-15, C-16, C-18): one own order with its offer, vendor,
-- timeline (order_events) and payment attempts (with refunds). The code is
-- only returned once the order is paid.
create function public.my_order(p_order_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  r jsonb;
begin
  if auth.uid() is null then
    raise exception 'NOT_AUTHENTICATED' using errcode = '42501';
  end if;
  if not public.jwt_is_active() then
    raise exception 'ACCOUNT_SUSPENDED' using errcode = '42501';
  end if;
  select jsonb_build_object(
    'id', o.id, 'status', o.status, 'quantity', o.quantity, 'unit_price', o.unit_price,
    'total', o.total, 'hold_expires_at', o.hold_expires_at, 'paid_at', o.paid_at,
    'collected_at', o.collected_at, 'cancelled_at', o.cancelled_at, 'created_at', o.created_at,
    'code', case when o.status in ('paid', 'collected') then o.code end,
    'server_now', now(),
    'offer', jsonb_build_object('id', f.id, 'title', f.title, 'title_ne', f.title_ne,
                                'pickup_start', f.pickup_start, 'pickup_end', f.pickup_end),
    'vendor', jsonb_build_object('id', v.id, 'name', v.name, 'address', v.address,
                                 'landmark', v.landmark, 'area', v.area, 'phone', v.phone,
                                 'lat', public.lat(v), 'lng', public.lng(v)),
    'events', coalesce((
      select jsonb_agg(jsonb_build_object('from', e.from_status, 'to', e.to_status, 'at', e.at)
                       order by e.at, e.id)
        from public.order_events e where e.order_id = o.id), '[]'::jsonb),
    'payments', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', p.id, 'provider', p.provider, 'amount', p.amount, 'status', p.status,
               'created_at', p.created_at, 'verified_at', p.verified_at)
             order by p.created_at)
        from public.payments p where p.order_id = o.id), '[]'::jsonb)
  ) into r
  from public.orders o
  join public.offers f on f.id = o.offer_id
  join public.vendors v on v.id = o.vendor_id
  where o.id = p_order_id and o.customer_id = auth.uid();

  if r is null then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'order_id';
  end if;
  return r;
end;
$$;
revoke execute on function public.my_order(uuid) from public, anon;
grant execute on function public.my_order(uuid) to authenticated;

-- my_payments (C-21): every payment attempt with its refunds, newest first.
create function public.my_payments(p_before timestamptz default null, p_limit int default 20)
returns table (
  id uuid, order_id uuid, provider public.pay_provider, amount bigint,
  status public.payment_status, created_at timestamptz, verified_at timestamptz,
  offer_title text, offer_title_ne text, vendor_name text, refunds jsonb
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'NOT_AUTHENTICATED' using errcode = '42501';
  end if;
  if not public.jwt_is_active() then
    raise exception 'ACCOUNT_SUSPENDED' using errcode = '42501';
  end if;
  return query
    select p.id, p.order_id, p.provider, p.amount, p.status, p.created_at, p.verified_at,
           f.title, f.title_ne, v.name,
           coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'amount', r.amount,
                                                         'status', r.status, 'created_at', r.created_at,
                                                         'done_at', r.done_at)
                                      order by r.created_at)
                       from public.refunds r where r.payment_id = p.id), '[]'::jsonb)
      from public.payments p
      join public.orders o on o.id = p.order_id
      join public.offers f on f.id = o.offer_id
      join public.vendors v on v.id = o.vendor_id
     where o.customer_id = auth.uid()
       and (p_before is null or p.created_at < p_before)
     order by p.created_at desc
     limit least(greatest(coalesce(p_limit, 20), 1), 50);
end;
$$;
revoke execute on function public.my_payments(timestamptz, int) from public, anon;
grant execute on function public.my_payments(timestamptz, int) to authenticated;

-- Realtime: the orders channel (orders:customer_id=eq.{id}) for C-14 / C-16 / C-17.
-- RLS still applies, so a customer only receives their own rows.
alter publication supabase_realtime add table public.orders;
