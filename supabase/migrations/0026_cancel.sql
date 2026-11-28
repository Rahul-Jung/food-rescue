-- 0026_cancel (T8.3 database half, T8.4). Plan section 12 calls this 0023_cancel.
--   refunds.manual / last_error: a refund the gateway API could not do waits in
--     AD-08's manual queue; the admin refunds from the merchant portal and
--     records provider_ref (section 7).
--   request_refund(): refunds row "requested"; an insert trigger POSTs every new
--     request to issue-refund (pg_net, Vault issue_refund_url /
--     issue_refund_secret, like send-push), S7's late-money refunds included.
--   refund_for_issue / settle_refund / mark_refund_manual: what issue-refund calls.
--     settle_refund writes the section 7 ledger rows in one transaction:
--       before collection: refund, pending, -amount (no commission taken)
--       after collection (dispute): refund, available, -amount and
--         adjustment, available, +commission share (commission reversed)
--       no sale row (late money, double payment): nothing.
--     A full refund moves the order to refunded (cancelled_* / collected /
--     no_show -> refunded) and the payment to refunded; a part refund marks the
--     payment partially_refunded. Customer gets "Refund done".
--   return_order_units(): units of a cancelled order go back to the offer.
--   cancel_order (BR5): own paid order, at least cancel_window_minutes before
--     pickup start -> cancelled_by_customer + full refund; later ->
--     CANCEL_WINDOW_PASSED (the order stays paid, no refund).
--   my_order now also returns refunds and the cancel window (C-18, C-19).

alter table public.refunds
  add column manual boolean not null default false,
  add column last_error text check (char_length(last_error) <= 500);

-- Units of a cancelled order go back; a sold-out offer opens again while live.
create function public.return_order_units(o public.orders)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  update public.offers
     set quantity_reserved = greatest(quantity_reserved - o.quantity, 0),
         status = case when status = 'sold_out' and expires_at > now()
                       then 'live'::public.offer_status else status end
   where id = o.offer_id;
end;
$$;
revoke execute on function public.return_order_units(public.orders) from public, anon, authenticated;

-- POST { refund_id } to issue-refund. Without the Vault values nothing is sent
-- and the refund stays "requested" (visible in AD-08).
create function public.call_issue_refund(p_refund_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_url text;
  v_secret text;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'issue_refund_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'issue_refund_secret';
  if coalesce(v_url, '') = '' or coalesce(v_secret, '') = '' then
    return;
  end if;
  perform net.http_post(
    url := v_url,
    body := jsonb_build_object('refund_id', p_refund_id),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-webhook-secret', v_secret),
    timeout_milliseconds := 15000
  );
end;
$$;
revoke execute on function public.call_issue_refund(uuid) from public, anon, authenticated;

-- A refund of the order's verified payment (the amount check is the refunds trigger).
create function public.request_refund(
  p_order_id uuid,
  p_amount bigint,
  p_reason text,
  p_requested_by uuid
)
returns public.refunds
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  p public.payments%rowtype;
  r public.refunds%rowtype;
begin
  select * into p from public.payments
   where order_id = p_order_id and status in ('verified', 'partially_refunded')
   order by verified_at desc limit 1;
  if not found then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'no_payment';
  end if;
  insert into public.refunds (payment_id, order_id, amount, reason, status, requested_by)
  values (p.id, p_order_id, coalesce(p_amount, p.amount), p_reason, 'requested', p_requested_by)
  returning * into r; -- refunds_call_issue_refund sends it to issue-refund
  return r;
end;
$$;
revoke execute on function public.request_refund(uuid, bigint, text, uuid) from public, anon, authenticated;

-- Every new refund request goes to issue-refund, including the S7 ones
-- (late money, double payment) that settle_payment writes.
create function public.refunds_call_issue_refund()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status = 'requested' then
    perform public.call_issue_refund(new.id);
  end if;
  return new;
end;
$$;
revoke execute on function public.refunds_call_issue_refund() from public, anon, authenticated;
create trigger refunds_call_issue_refund
  after insert on public.refunds
  for each row execute function public.refunds_call_issue_refund();

-- What issue-refund needs about one refund (service role).
create function public.refund_for_issue(p_refund_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', r.id, 'status', r.status, 'amount', r.amount, 'manual', r.manual,
    'order_id', r.order_id, 'payment_id', p.id, 'provider', p.provider,
    'provider_txn_id', p.provider_txn_id, 'pidx', p.pidx, 'payment_amount', p.amount,
    'refunded_before', coalesce((select sum(x.amount) from public.refunds x
                                  where x.payment_id = p.id and x.status = 'done'
                                    and x.id <> r.id), 0))
  from public.refunds r join public.payments p on p.id = r.payment_id
  where r.id = p_refund_id;
$$;
revoke execute on function public.refund_for_issue(uuid) from public, anon, authenticated;
grant execute on function public.refund_for_issue(uuid) to service_role;

-- The gateway could not refund it: AD-08's manual queue.
create function public.mark_refund_manual(p_refund_id uuid, p_error text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform set_config('app.money_write', 'on', true);
  update public.refunds
     set manual = true, last_error = left(coalesce(p_error, 'manual'), 500)
   where id = p_refund_id and status = 'requested';
  perform set_config('app.money_write', 'off', true);
end;
$$;
revoke execute on function public.mark_refund_manual(uuid, text) from public, anon, authenticated;
grant execute on function public.mark_refund_manual(uuid, text) to service_role;

-- The money went back: refund done, ledger rows, order / payment status,
-- customer notified. Idempotent: a done refund returns as it is.
create function public.settle_refund(p_refund_id uuid, p_provider_ref text, p_actor uuid default null)
returns public.refunds
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  r public.refunds%rowtype;
  p public.payments%rowtype;
  o public.orders%rowtype;
  v_sale bigint;
  v_released bigint;
  v_commission bigint;
  v_reversed bigint;
  v_share bigint;
  v_refunded bigint;
begin
  select * into r from public.refunds where id = p_refund_id for update;
  if not found then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'refund_id';
  end if;
  if r.status = 'done' then
    return r;
  end if;
  select * into p from public.payments where id = r.payment_id for update;
  select * into o from public.orders where id = r.order_id for update;

  perform set_config('app.money_write', 'on', true);
  update public.refunds
     set status = 'done', done_at = now(), manual = r.manual,
         provider_ref = coalesce(nullif(btrim(coalesce(p_provider_ref, '')), ''), provider_ref),
         last_error = null
   where id = r.id
  returning * into r;

  -- Ledger (section 7). Only orders that had a sale row move money.
  select coalesce(sum(amount) filter (where type = 'sale' and bucket = 'pending' and amount > 0), 0),
         coalesce(sum(amount) filter (where type = 'sale' and bucket = 'available'), 0),
         coalesce(-sum(amount) filter (where type = 'commission'), 0),
         coalesce(sum(amount) filter (where type = 'adjustment' and memo like 'commission reversed%'), 0)
    into v_sale, v_released, v_commission, v_reversed
    from public.ledger_entries where order_id = o.id;

  if v_sale > 0 and v_released = 0 then
    -- Before collection: the pending sale goes back, no commission was taken.
    insert into public.ledger_entries (vendor_id, order_id, type, bucket, amount, memo, created_by)
    values (o.vendor_id, o.id, 'refund', 'pending', -r.amount, 'refund ' || r.id::text, p_actor);
  elsif v_released > 0 then
    -- After collection (dispute): vendor carries only their share.
    insert into public.ledger_entries (vendor_id, order_id, type, bucket, amount, memo, created_by)
    values (o.vendor_id, o.id, 'refund', 'available', -r.amount, 'refund ' || r.id::text, p_actor);
    v_share := least(public.commission_for(r.amount, o.commission_rate_bp), v_commission - v_reversed);
    if v_share > 0 then
      insert into public.ledger_entries (vendor_id, order_id, type, bucket, amount, memo, created_by)
      values (o.vendor_id, o.id, 'adjustment', 'available', v_share,
              'commission reversed for refund ' || r.id::text, p_actor);
    end if;
  end if;

  select coalesce(sum(amount), 0) into v_refunded from public.refunds
   where payment_id = p.id and status = 'done';
  update public.payments
     set status = case when v_refunded >= p.amount then 'refunded'::public.payment_status
                       else 'partially_refunded'::public.payment_status end
   where id = p.id;
  perform set_config('app.money_write', 'off', true);

  if v_refunded >= p.amount and public.order_move_allowed(o.status, 'refunded') then
    perform public.transition_order(o.id, 'refunded', p_actor, 'refund done');
  end if;

  insert into public.notifications (user_id, type, title_key, body_key, data)
  values (o.customer_id, 'refund_done', 'notif.refund_done.title', 'notif.refund_done.body',
          jsonb_build_object('order_id', o.id, 'amount', r.amount));
  return r;
end;
$$;
revoke execute on function public.settle_refund(uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.settle_refund(uuid, text, uuid) to service_role;

-- The gateway refused it outright (wrong state etc.): failed, to look at in AD-08.
create function public.fail_refund(p_refund_id uuid, p_error text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform set_config('app.money_write', 'on', true);
  update public.refunds
     set status = 'failed', last_error = left(coalesce(p_error, 'failed'), 500)
   where id = p_refund_id and status = 'requested';
  perform set_config('app.money_write', 'off', true);
end;
$$;
revoke execute on function public.fail_refund(uuid, text) from public, anon, authenticated;
grant execute on function public.fail_refund(uuid, text) to service_role;

-- cancel_order (BR5) ------------------------------------------------------------------
create function public.cancel_order(p_order_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
  f public.offers%rowtype;
  r public.refunds%rowtype;
  v_window int := coalesce((public.app_setting('cancel_window_minutes') #>> '{}')::int, 60);
  v_owner uuid;
begin
  if auth.uid() is null then
    raise exception 'NOT_AUTHENTICATED' using errcode = '42501';
  end if;
  if not public.jwt_is_active() then
    raise exception 'ACCOUNT_SUSPENDED' using errcode = '42501';
  end if;
  select * into o from public.orders where id = p_order_id and customer_id = auth.uid() for update;
  if not found then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'order_id';
  end if;
  if o.status <> 'paid' then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'status';
  end if;
  select * into f from public.offers where id = o.offer_id;
  if f.pickup_start is null or now() > f.pickup_start - make_interval(mins => v_window) then
    raise exception 'CANCEL_WINDOW_PASSED' using errcode = '22023';
  end if;

  o := public.transition_order(o.id, 'cancelled_by_customer', auth.uid(), 'cancelled by customer');
  perform public.return_order_units(o);

  if o.payment_mode = 'online' then
    r := public.request_refund(o.id, null, 'customer cancelled', auth.uid());
  end if;

  select owner_id into v_owner from public.vendors where id = o.vendor_id;
  insert into public.notifications (user_id, type, title_key, body_key, data)
  values (v_owner, 'customer_cancelled', 'notif.customer_cancelled.title',
          'notif.customer_cancelled.body',
          jsonb_build_object('order_id', o.id, 'offer', f.title, 'quantity', o.quantity));

  return jsonb_build_object('order_id', o.id, 'status', o.status,
                            'refund', case when r.id is null then null
                                           else jsonb_build_object('id', r.id, 'amount', r.amount,
                                                                   'status', r.status) end);
end;
$$;
revoke execute on function public.cancel_order(uuid) from public, anon;
grant execute on function public.cancel_order(uuid) to authenticated;

-- my_order: + refunds, payment_mode and the cancel window (C-18, C-19).
create or replace function public.my_order(p_order_id uuid)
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
    'cancel_reason', o.cancel_reason, 'payment_mode', o.payment_mode,
    'code', case when o.status in ('paid', 'collected') then o.code end,
    'server_now', now(),
    'cancel_window_minutes', coalesce((public.app_setting('cancel_window_minutes') #>> '{}')::int, 60),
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
        from public.payments p where p.order_id = o.id), '[]'::jsonb),
    'refunds', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', x.id, 'amount', x.amount, 'status', x.status, 'manual', x.manual,
               'created_at', x.created_at, 'done_at', x.done_at)
             order by x.created_at)
        from public.refunds x where x.order_id = o.id), '[]'::jsonb)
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
