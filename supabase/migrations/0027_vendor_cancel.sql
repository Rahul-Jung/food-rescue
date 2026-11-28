-- 0027_vendor_cancel (T8.5). Plan section 12 calls this 0024_vendor_cancel.
--   strikes (section 5): one row per vendor cancel; vendors read their own.
--   recount_strikes(): vendors.strikes_30d = strikes in the last strike_days.
--   vendor_cancel_order (BR6): owner vendor, uncollected (paid) order, reason
--     required -> cancelled_by_vendor, units back, full automatic refund (online
--     orders), a strike; customer told "refund started"; vendor told about the
--     strike, and "account under review" at strike_limit in strike_days.
--   strike-check cron (daily 01:00 NPT = 19:15 UTC): recount every vendor so
--     old strikes drop off; AD-03 flags vendors at the limit.

create table public.strikes (
  id uuid primary key default gen_random_uuid(),
  vendor_id uuid not null references public.vendors (id) on delete restrict,
  order_id uuid references public.orders (id) on delete restrict,
  reason text not null check (char_length(reason) between 1 and 500),
  created_at timestamptz not null default now()
);
create index strikes_vendor_created_idx on public.strikes (vendor_id, created_at);

alter table public.strikes enable row level security;
revoke all on public.strikes from anon, authenticated;
grant select on public.strikes to authenticated;
create policy "strikes: vendor reads own"
  on public.strikes for select to authenticated
  using (public.jwt_owns_vendor(vendor_id));
create policy "strikes: admin reads all"
  on public.strikes for select to authenticated
  using ((select public.jwt_is_admin()));

create function public.recount_strikes(p_vendor_id uuid)
returns int
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_days int := coalesce((public.app_setting('strike_days') #>> '{}')::int, 30);
  n int;
begin
  select count(*) into n from public.strikes
   where vendor_id = p_vendor_id and created_at > now() - make_interval(days => v_days);
  update public.vendors set strikes_30d = n where id = p_vendor_id and strikes_30d is distinct from n;
  return n;
end;
$$;
revoke execute on function public.recount_strikes(uuid) from public, anon, authenticated;

create function public.vendor_cancel_order(p_order_id uuid, p_reason text)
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
  r public.refunds%rowtype;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_limit int := coalesce((public.app_setting('strike_limit') #>> '{}')::int, 3);
  v_strikes int;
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
  if char_length(v_reason) < 3 or char_length(v_reason) > 500 then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'reason';
  end if;
  select * into o from public.orders where id = p_order_id and vendor_id = v.id for update;
  if not found then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'order_id';
  end if;
  if o.status <> 'paid' then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'status';
  end if;

  o := public.transition_order(o.id, 'cancelled_by_vendor', auth.uid(), v_reason);
  perform public.return_order_units(o);
  if o.payment_mode = 'online' then
    r := public.request_refund(o.id, null, 'vendor cancelled: ' || v_reason, auth.uid());
  end if;

  insert into public.strikes (vendor_id, order_id, reason) values (v.id, o.id, v_reason);
  v_strikes := public.recount_strikes(v.id);

  select title into f.title from public.offers where id = o.offer_id;
  insert into public.notifications (user_id, type, title_key, body_key, data)
  values (o.customer_id, 'vendor_cancelled', 'notif.vendor_cancelled.title',
          'notif.vendor_cancelled.body',
          jsonb_build_object('order_id', o.id, 'offer', f.title, 'vendor', v.name,
                             'refund', o.payment_mode = 'online'));
  insert into public.notifications (user_id, type, title_key, body_key, data)
  values (v.owner_id,
          case when v_strikes >= v_limit then 'vendor_strike_review' else 'vendor_strike' end,
          case when v_strikes >= v_limit then 'notif.vendor_strike_review.title'
               else 'notif.vendor_strike.title' end,
          case when v_strikes >= v_limit then 'notif.vendor_strike_review.body'
               else 'notif.vendor_strike.body' end,
          jsonb_build_object('order_id', o.id, 'strikes', v_strikes, 'limit', v_limit));

  return jsonb_build_object('order_id', o.id, 'status', o.status, 'strikes_30d', v_strikes,
                            'strike_limit', v_limit,
                            'refund', case when r.id is null then null
                                           else jsonb_build_object('id', r.id, 'amount', r.amount) end);
end;
$$;
revoke execute on function public.vendor_cancel_order(uuid, text) from public, anon;
grant execute on function public.vendor_cancel_order(uuid, text) to authenticated;

-- strike-check (BR6): daily recount; vendors at the limit show flagged on AD-03.
create function public.strike_check()
returns int
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_limit int := coalesce((public.app_setting('strike_limit') #>> '{}')::int, 3);
  r record;
  n int := 0;
begin
  for r in
    select id from public.vendors
     where strikes_30d > 0 or exists (select 1 from public.strikes s where s.vendor_id = vendors.id)
  loop
    if public.recount_strikes(r.id) >= v_limit then
      n := n + 1;
    end if;
  end loop;
  return n; -- vendors at or over the limit
end;
$$;
revoke execute on function public.strike_check() from public, anon, authenticated;
grant execute on function public.strike_check() to service_role;

select cron.schedule('strike-check', '15 19 * * *', $$select public.strike_check()$$);
