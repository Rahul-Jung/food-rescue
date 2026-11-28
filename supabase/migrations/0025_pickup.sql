-- 0025_pickup (T8.1, plus the T8.2 data it needs). Plan section 12 calls this 0022_pickup.
--   commission_for(): round_half_up(total x rate_bp / 10000) in paisa (section 7).
--   release_order_money(): the ledger moves at Collected or No-show (BR9, BR10):
--     sale pending -total, sale available +total, commission available -commission.
--     Nothing for pay-at-pickup orders (no ledger rows, section 7) and no
--     commission row at 0% (free period).
--   confirm_pickup(order_id or code): owner vendor; status paid; pickup start to
--     pickup end + grace (BR4); 10 wrong tries per order then a 5-minute lock;
--     already collected; ledger release + commission; one transaction.
--   Orders: vendors may read their own rows, so the orders:vendor_id channel
--     (V-06, V-13) reaches them; vendor_orders stays the screen's read path.
--   vendor_dashboard: pickups today, collected today, available and pending now real.

create function public.commission_for(p_total bigint, p_rate_bp int)
returns bigint
language sql
immutable
set search_path = ''
as $$
  -- round half up; total and rate are never negative.
  select (p_total * p_rate_bp + 5000) / 10000;
$$;
grant execute on function public.commission_for(bigint, int) to authenticated, service_role;

-- Ledger moves when an order is Collected or a No-show. Internal.
create function public.release_order_money(o public.orders)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_commission bigint;
begin
  if o.payment_mode <> 'online' then
    return; -- pay at pickup: the vendor took the money, no ledger rows
  end if;
  insert into public.ledger_entries (vendor_id, order_id, type, bucket, amount, memo) values
    (o.vendor_id, o.id, 'sale', 'pending', -o.total, 'release ' || o.status::text),
    (o.vendor_id, o.id, 'sale', 'available', o.total, 'release ' || o.status::text);
  v_commission := public.commission_for(o.total, o.commission_rate_bp);
  if v_commission > 0 then
    insert into public.ledger_entries (vendor_id, order_id, type, bucket, amount, memo)
    values (o.vendor_id, o.id, 'commission', 'available', -v_commission,
            'commission ' || o.commission_rate_bp || ' bp');
  end if;
end;
$$;
revoke execute on function public.release_order_money(public.orders) from public, anon, authenticated;

-- confirm_pickup -----------------------------------------------------------------------
-- Returns { ok: true, order } or { ok: false, error, tries_left?, locked_until? }.
-- Wrong codes are answers, not exceptions, so the try counter is saved.
create function public.confirm_pickup(p_order_id uuid default null, p_code text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v public.vendors%rowtype;
  o public.orders%rowtype;
  f public.offers%rowtype;
  v_code text := btrim(coalesce(p_code, ''));
  v_tries int := coalesce((public.app_setting('pickup_code_tries') #>> '{}')::int, 10);
  v_lock int := coalesce((public.app_setting('pickup_code_lock_minutes') #>> '{}')::int, 5);
  v_grace int := coalesce((public.app_setting('pickup_grace_minutes') #>> '{}')::int, 15);
  v_attempts int;
begin
  if auth.uid() is null then
    raise exception 'NOT_AUTHENTICATED' using errcode = '42501';
  end if;
  if not public.jwt_is_active() then
    raise exception 'ACCOUNT_SUSPENDED' using errcode = '42501';
  end if;
  select * into v from public.vendors where owner_id = auth.uid();
  if not found or v.status <> 'approved' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if v_code !~ '^[0-9]{6}$' then
    return jsonb_build_object('ok', false, 'error', 'CODE_INVALID');
  end if;

  if p_order_id is not null then
    select * into o from public.orders where id = p_order_id and vendor_id = v.id for update;
    if not found then
      return jsonb_build_object('ok', false, 'error', 'CODE_INVALID');
    end if;
  else
    -- Scan / type without picking an order: the open order with this code,
    -- else the latest collected one (to say "already collected").
    select * into o from public.orders
     where vendor_id = v.id and code = v_code and status = 'paid'
     for update;
    if not found then
      select * into o from public.orders
       where vendor_id = v.id and code = v_code and status = 'collected'
       order by collected_at desc limit 1;
      if found then
        return jsonb_build_object('ok', false, 'error', 'ALREADY_COLLECTED', 'order_id', o.id);
      end if;
      return jsonb_build_object('ok', false, 'error', 'CODE_INVALID');
    end if;
  end if;

  if o.code_locked_until is not null and o.code_locked_until > now() then
    return jsonb_build_object('ok', false, 'error', 'CODE_LOCKED', 'locked_until', o.code_locked_until);
  end if;

  if o.code is distinct from v_code then
    v_attempts := o.code_attempts + 1;
    if v_attempts >= v_tries then
      update public.orders
         set code_attempts = 0, code_locked_until = now() + make_interval(mins => v_lock)
       where id = o.id;
      return jsonb_build_object('ok', false, 'error', 'CODE_LOCKED',
                                'locked_until', now() + make_interval(mins => v_lock));
    end if;
    update public.orders set code_attempts = v_attempts where id = o.id;
    return jsonb_build_object('ok', false, 'error', 'CODE_INVALID', 'tries_left', v_tries - v_attempts);
  end if;

  if o.status = 'collected' then
    return jsonb_build_object('ok', false, 'error', 'ALREADY_COLLECTED', 'order_id', o.id);
  end if;
  if o.status = 'no_show' then
    return jsonb_build_object('ok', false, 'error', 'OUTSIDE_PICKUP_WINDOW', 'order_id', o.id);
  end if;
  if o.status <> 'paid' then
    return jsonb_build_object('ok', false, 'error', 'CODE_INVALID');
  end if;

  select * into f from public.offers where id = o.offer_id;
  if f.pickup_start is null or now() < f.pickup_start
     or now() > f.pickup_end + make_interval(mins => v_grace) then
    return jsonb_build_object('ok', false, 'error', 'OUTSIDE_PICKUP_WINDOW', 'order_id', o.id,
                              'pickup_start', f.pickup_start, 'pickup_end', f.pickup_end);
  end if;

  update public.orders set code_attempts = 0, code_locked_until = null where id = o.id;
  o := public.transition_order(o.id, 'collected', auth.uid(), 'pickup confirmed');
  perform public.release_order_money(o);

  return jsonb_build_object('ok', true, 'order', jsonb_build_object(
    'id', o.id, 'code', o.code, 'status', o.status, 'quantity', o.quantity, 'total', o.total,
    'collected_at', o.collected_at, 'offer_title', f.title, 'payment_mode', o.payment_mode));
end;
$$;
revoke execute on function public.confirm_pickup(uuid, text) from public, anon;
grant execute on function public.confirm_pickup(uuid, text) to authenticated;

-- Realtime orders:vendor_id=eq.{id} (section 6): vendors read their own order
-- rows (ids, status, code; no customer phone or email lives on orders).
create policy "orders: vendor reads own (realtime)"
  on public.orders for select to authenticated
  using (public.jwt_owns_vendor(vendor_id) and (select public.jwt_is_active()));

-- V-06 tiles now that orders and the ledger exist (S4 leftover).
create or replace function public.vendor_dashboard()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v public.vendors%rowtype;
  v_day_start timestamptz := (date_trunc('day', now() at time zone 'Asia/Kathmandu'))
                             at time zone 'Asia/Kathmandu';
begin
  if auth.uid() is null then
    raise exception 'NOT_AUTHENTICATED' using errcode = '42501';
  end if;
  if not public.jwt_is_active() then
    raise exception 'ACCOUNT_SUSPENDED' using errcode = '42501';
  end if;
  select * into v from public.vendors where owner_id = auth.uid();
  if not found then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  return jsonb_build_object(
    'vendor_id', v.id,
    'status', v.status,
    'active_offers', (
      select count(*) from public.offers
       where vendor_id = v.id and offer_kind = 'surplus' and status = 'live'),
    'sold_out_offers', (
      select count(*) from public.offers
       where vendor_id = v.id and offer_kind = 'surplus' and status = 'sold_out'),
    'live_deals', (
      select count(*) from public.offers o
       where o.vendor_id = v.id and o.offer_kind = 'happy_hour' and public.is_deal_live(o.id)),
    'deals', (
      select count(*) from public.offers
       where vendor_id = v.id and offer_kind = 'happy_hour' and status in ('live', 'deactivated', 'draft')),
    -- Paid orders whose pickup is today (Nepal day), still waiting.
    'pickups_today', (
      select count(*) from public.orders o join public.offers f on f.id = o.offer_id
       where o.vendor_id = v.id and o.status = 'paid'
         and f.pickup_start < v_day_start + interval '1 day' and f.pickup_end >= v_day_start),
    'collected_today', (
      select count(*) from public.orders
       where vendor_id = v.id and status = 'collected' and collected_at >= v_day_start),
    'available_paisa', coalesce((
      select sum(amount) from public.ledger_entries where vendor_id = v.id and bucket = 'available'), 0),
    'pending_paisa', coalesce((
      select sum(amount) from public.ledger_entries where vendor_id = v.id and bucket = 'pending'), 0),
    'rating_avg', null,
    'rating_count', 0,
    'strikes_30d', v.strikes_30d
  );
end;
$$;
