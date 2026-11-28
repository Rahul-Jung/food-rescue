-- T8.5 vendor_cancel_order (BR6), strikes, strike-check. Done-when: the third
-- strike in 30 days flags the vendor on AD-03 (strikes_30d reaches strike_limit).
begin;
create extension if not exists pgtap with schema extensions;
select plan(17);

create temp table ids (name text primary key, id uuid) on commit drop;
grant select on ids to authenticated;
insert into ids values
  ('v_owner', tests.create_user('vc-v@example.test', 'vendor')),
  ('w_owner', tests.create_user('vc-w@example.test', 'vendor')),
  ('cust', tests.create_user('vc-c@example.test', 'customer'));
create function pg_temp.i(p text) returns uuid language sql as $$ select id from ids where name = p $$;

with x as (
  insert into public.vendors (owner_id, name, type, status, location, approved_at)
  values (pg_temp.i('v_owner'), 'Strike Momo', 'restaurant', 'approved',
          extensions.st_setsrid(extensions.st_makepoint(85.31, 27.68), 4326)::extensions.geography, now())
  returning id)
insert into ids select 'v', id from x;
with x as (
  insert into public.vendors (owner_id, name, type, status, location, approved_at)
  values (pg_temp.i('w_owner'), 'Other Shop', 'grocery', 'approved',
          extensions.st_setsrid(extensions.st_makepoint(85.32, 27.68), 4326)::extensions.geography, now())
  returning id)
insert into ids select 'w', id from x;
with x as (
  insert into public.offers (vendor_id, offer_kind, title, food_type, original_price, price,
    quantity_total, pickup_start, pickup_end, expires_at, status)
  values (pg_temp.i('v'), 'surplus', 'Momo', 'veg', 45000, 30000, 10,
    now() + interval '1 hour', now() + interval '3 hours', now() + interval '2 hours', 'live')
  returning id)
insert into ids select 'o', id from x;
update public.app_settings set value = 'true' where key in ('payments_enabled', 'esewa_enabled', 'khalti_enabled');
update public.app_settings set value = '100' where key = 'order_rate_per_minute';

create function pg_temp.paid() returns uuid language plpgsql as $$
declare
  v_order uuid;
  v_pay uuid;
begin
  v_order := (public.create_order_hold(pg_temp.i('cust'), pg_temp.i('o'), 1)).id;
  v_pay := (public.start_payment(pg_temp.i('cust'), v_order, 'esewa')).id;
  perform public.settle_payment(v_pay, 'E-' || v_order::text, 30000, '{}');
  return v_order;
end $$;
insert into ids values ('a', pg_temp.paid()), ('b', pg_temp.paid()), ('c', pg_temp.paid()), ('d', pg_temp.paid());

-- 1-4: checks
select ok(has_function_privilege('authenticated', 'public.vendor_cancel_order(uuid, text)', 'execute'),
          'vendors call vendor_cancel_order');
select tests.authenticate_as(pg_temp.i('v_owner'));
select throws_ok($$ select public.vendor_cancel_order(pg_temp.i('a'), '') $$, '22023', 'VALIDATION_FAILED',
                 'a reason is required');
select tests.clear_authentication();
select tests.authenticate_as(pg_temp.i('w_owner'));
select throws_ok($$ select public.vendor_cancel_order(pg_temp.i('a'), 'Ran out of momo') $$, '22023',
                 'VALIDATION_FAILED', 'another vendor cannot cancel it');
select tests.clear_authentication();
select tests.authenticate_as(pg_temp.i('cust'));
select throws_ok($$ select public.vendor_cancel_order(pg_temp.i('a'), 'Ran out of momo') $$, '42501', 'FORBIDDEN',
                 'a customer cannot use it');
select tests.clear_authentication();

-- 5-11: first cancel: refund, strike, units back, both told
select tests.authenticate_as(pg_temp.i('v_owner'));
select is(public.vendor_cancel_order(pg_temp.i('a'), 'Ran out of momo') ->> 'status', 'cancelled_by_vendor',
          'vendor cancels the paid order');
select tests.clear_authentication();
select results_eq($$ select amount, status::text from public.refunds where order_id = pg_temp.i('a') $$,
                  $$ values (30000::bigint, 'requested') $$, 'full refund requested automatically');
select is((select count(*)::int from public.strikes where vendor_id = pg_temp.i('v') and order_id = pg_temp.i('a')), 1,
          'a strike is written');
select is((select strikes_30d from public.vendors where id = pg_temp.i('v')), 1, 'strikes_30d = 1');
select is((select quantity_reserved from public.offers where id = pg_temp.i('o')), 3, 'the unit goes back on sale');
select is((select count(*)::int from public.notifications where user_id = pg_temp.i('cust') and type = 'vendor_cancelled'), 1,
          'customer told: refund started');
select is((select count(*)::int from public.notifications where user_id = pg_temp.i('v_owner') and type = 'vendor_strike'),
          1, 'vendor told about the strike');

-- 12-14: third strike in 30 days flags the vendor (AD-03 shows strikes_30d >= limit)
select tests.authenticate_as(pg_temp.i('v_owner'));
select public.vendor_cancel_order(pg_temp.i('b'), 'Oven broke');
select is((public.vendor_cancel_order(pg_temp.i('c'), 'Closed early') ->> 'strikes_30d')::int, 3, 'third strike');
select tests.clear_authentication();
select ok((select strikes_30d >= (public.app_setting('strike_limit') #>> '{}')::int from public.vendors
            where id = pg_temp.i('v')), 'third strike in 30 days flags the vendor for review');
select is((select count(*)::int from public.notifications
            where user_id = pg_temp.i('v_owner') and type = 'vendor_strike_review'), 1,
          'vendor told: account under review (push + email)');

-- 15-16: strike-check: strikes older than 30 days drop off
update public.strikes set created_at = now() - interval '31 days'
 where order_id in (pg_temp.i('a'), pg_temp.i('b'));
select public.strike_check();
select is((select strikes_30d from public.vendors where id = pg_temp.i('v')), 1, 'old strikes drop off at the daily recount');
select is((select schedule from cron.job where jobname = 'strike-check'), '15 19 * * *', 'strike-check runs daily at 01:00 NPT');

-- 17: vendors read only their own strikes
select tests.authenticate_as(pg_temp.i('w_owner'));
select is((select count(*)::int from public.strikes), 0, 'a vendor cannot read another vendor''s strikes');
select tests.clear_authentication();

select * from finish();
rollback;
