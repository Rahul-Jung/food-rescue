-- 0029_admin_orders (T8.7): the admin Orders page and AD-08 Refunds and disputes.
-- Every function is admin (aal2) only and writes audit_log with before / after.
--   admin_search_orders: by code, customer phone, vendor name, status.
--   admin_force_order_status (section 4, "any -> any listed"): still must be an
--     allowed move; reason required. Same side effects as the normal path:
--     Collected / No-show release the money, cancel / expired hold return the
--     units. Refunds are never implied: use admin_refund_order.
--   admin_refund_order: full or partial refund with a reason, on a cancelled,
--     collected or no-show order (a dispute after collection writes the
--     section 7 dispute rows when the refund is done).
--   admin_complete_refund: manual queue; the admin refunded from the merchant
--     portal and records provider_ref.
--   admin_retry_refund: send a requested / failed refund to issue-refund again.

create function public.admin_search_orders(
  p_q text default null,
  p_status public.order_status default null,
  p_limit int default 50
)
returns table (
  id uuid, code char(6), status public.order_status, quantity int, total bigint,
  payment_mode text, created_at timestamptz, paid_at timestamptz,
  customer_name text, customer_phone text, vendor_id uuid, vendor_name text,
  offer_title text, pickup_start timestamptz, pickup_end timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_q text := nullif(btrim(coalesce(p_q, '')), '');
  v_digits text;
begin
  perform public.admin_require();
  v_digits := regexp_replace(coalesce(v_q, ''), '\D', '', 'g');
  return query
    select o.id, o.code, o.status, o.quantity, o.total, o.payment_mode, o.created_at, o.paid_at,
           p.full_name, p.phone, v.id, v.name, f.title, f.pickup_start, f.pickup_end
      from public.orders o
      join public.profiles p on p.id = o.customer_id
      join public.vendors v on v.id = o.vendor_id
      join public.offers f on f.id = o.offer_id
     where (p_status is null or o.status = p_status)
       and (v_q is null
            or o.code = v_q
            or o.id::text = v_q
            or (char_length(v_digits) >= 6 and regexp_replace(coalesce(p.phone, ''), '\D', '', 'g') like '%' || v_digits || '%')
            or v.name ilike '%' || v_q || '%')
     order by o.created_at desc
     limit least(greatest(coalesce(p_limit, 50), 1), 200);
end;
$$;
revoke execute on function public.admin_search_orders(text, public.order_status, int) from public, anon;
grant execute on function public.admin_search_orders(text, public.order_status, int) to authenticated;

create function public.admin_force_order_status(
  p_order_id uuid,
  p_to public.order_status,
  p_reason text
)
returns public.orders
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_admin uuid := public.admin_require();
  v_reason text := btrim(coalesce(p_reason, ''));
  b public.orders%rowtype;
  a public.orders%rowtype;
  f public.offers%rowtype;
begin
  if char_length(v_reason) < 3 or char_length(v_reason) > 500 then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'reason';
  end if;
  select * into b from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'order_id';
  end if;
  if p_to is null or not public.order_move_allowed(b.status, p_to) then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'status';
  end if;
  if p_to = 'paid' and b.status = 'expired_hold' then
    -- Reviving an expired hold takes the units again, if they are there.
    select * into f from public.offers where id = b.offer_id for update;
    if f.quantity_total - f.quantity_reserved < b.quantity then
      raise exception 'QUANTITY_EXCEEDED' using errcode = '22023';
    end if;
    update public.offers
       set quantity_reserved = quantity_reserved + b.quantity,
           status = case when quantity_reserved + b.quantity >= quantity_total
                         then 'sold_out'::public.offer_status else status end
     where id = f.id;
  end if;

  a := public.transition_order(b.id, p_to, v_admin, 'admin: ' || v_reason);

  if p_to in ('collected', 'no_show') then
    perform public.release_order_money(a);
  elsif p_to in ('cancelled_by_customer', 'cancelled_by_vendor', 'expired_hold') then
    perform public.return_order_units(a);
  end if;

  insert into public.audit_log (actor_id, action, entity, entity_id, before, after)
  values (v_admin, 'admin_force_order_status', 'order', b.id::text,
          jsonb_build_object('status', b.status),
          jsonb_build_object('status', a.status, 'reason', v_reason));
  return a;
end;
$$;
revoke execute on function public.admin_force_order_status(uuid, public.order_status, text) from public, anon;
grant execute on function public.admin_force_order_status(uuid, public.order_status, text) to authenticated;

create function public.admin_refund_order(p_order_id uuid, p_amount bigint, p_reason text)
returns public.refunds
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_admin uuid := public.admin_require();
  v_reason text := btrim(coalesce(p_reason, ''));
  o public.orders%rowtype;
  r public.refunds%rowtype;
begin
  if char_length(v_reason) < 3 or char_length(v_reason) > 500 then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'reason';
  end if;
  if p_amount is null or p_amount <= 0 then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'amount';
  end if;
  select * into o from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'order_id';
  end if;
  -- A paid order is cancelled first (that refunds it); pending orders have no money.
  if o.status not in ('collected', 'no_show', 'cancelled_by_customer', 'cancelled_by_vendor') then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'status';
  end if;
  if exists (select 1 from public.refunds where order_id = o.id and status = 'requested') then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'open_refund';
  end if;

  r := public.request_refund(o.id, p_amount, 'admin: ' || v_reason, v_admin);

  insert into public.audit_log (actor_id, action, entity, entity_id, before, after)
  values (v_admin, 'admin_refund_order', 'order', o.id::text,
          jsonb_build_object('status', o.status),
          jsonb_build_object('refund_id', r.id, 'amount', r.amount, 'reason', v_reason));
  return r;
end;
$$;
revoke execute on function public.admin_refund_order(uuid, bigint, text) from public, anon;
grant execute on function public.admin_refund_order(uuid, bigint, text) to authenticated;

create function public.admin_complete_refund(p_refund_id uuid, p_provider_ref text)
returns public.refunds
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_admin uuid := public.admin_require();
  v_ref text := btrim(coalesce(p_provider_ref, ''));
  b public.refunds%rowtype;
  a public.refunds%rowtype;
begin
  if char_length(v_ref) < 3 or char_length(v_ref) > 100 then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'provider_ref';
  end if;
  select * into b from public.refunds where id = p_refund_id;
  if not found or b.status = 'done' then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'refund_id';
  end if;
  a := public.settle_refund(p_refund_id, v_ref, v_admin);
  insert into public.audit_log (actor_id, action, entity, entity_id, before, after)
  values (v_admin, 'admin_complete_refund', 'refund', b.id::text,
          jsonb_build_object('status', b.status), jsonb_build_object('status', a.status, 'provider_ref', v_ref));
  return a;
end;
$$;
revoke execute on function public.admin_complete_refund(uuid, text) from public, anon;
grant execute on function public.admin_complete_refund(uuid, text) to authenticated;

create function public.admin_retry_refund(p_refund_id uuid)
returns public.refunds
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_admin uuid := public.admin_require();
  b public.refunds%rowtype;
  a public.refunds%rowtype;
begin
  select * into b from public.refunds where id = p_refund_id for update;
  if not found or b.status = 'done' then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'refund_id';
  end if;
  perform set_config('app.money_write', 'on', true);
  update public.refunds set status = 'requested', manual = false, last_error = null
   where id = b.id returning * into a;
  perform set_config('app.money_write', 'off', true);
  perform public.call_issue_refund(a.id);
  insert into public.audit_log (actor_id, action, entity, entity_id, before, after)
  values (v_admin, 'admin_retry_refund', 'refund', b.id::text,
          jsonb_build_object('status', b.status, 'manual', b.manual),
          jsonb_build_object('status', a.status));
  return a;
end;
$$;
revoke execute on function public.admin_retry_refund(uuid) from public, anon;
grant execute on function public.admin_retry_refund(uuid) to authenticated;
