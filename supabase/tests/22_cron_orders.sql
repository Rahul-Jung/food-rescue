-- T8.6 mark-no-shows, pickup-reminders, pay at pickup. Done-when: no-show pays
-- the vendor minus commission; the reminder arrives 30 min before; the flag on
-- creates at_pickup orders with no ledger rows.
begin;
create extension if not exists pgtap with schema extensions;
select plan(15);

create temp table ids (name text primary key, id uuid) on commit drop;
insert into ids values
  ('v_owner', tests.create_user('co8-v@example.test', 'vendor')),
  ('cust', tests.create_user('co8-c@example.test', 'customer')),
  ('quiet', tests.create_user('co8-q@example.test', 'customer'));
create function pg_temp.i(p text) returns uuid language sql as $$ select id from ids where name = p $$;
update public.profiles set pickup_reminders = false where id = pg_temp.i('quiet');

with x as (
  insert into public.vendors (owner_id, name, type, status, location, approved_at,
                              commission_rate_bp, commission_free_until)
  values (pg_temp.i('v_owner'), 'Cron Kitchen', 'restaurant', 'approved',
          extensions.st_setsrid(extensions.st_makepoint(85.31, 27.68), 4326)::extensions.geography,
          now() - interval '60 days', 1200, now() - interval '30 days')
  returning id)
insert into ids select 'v', id from x;
create function pg_temp.offer(p_start interval) returns uuid language sql as $$
  insert into public.offers (vendor_id, offer_kind, title, food_type, original_price, price,
    quantity_total, pickup_start, pickup_end, expires_at, status)
  values (pg_temp.i('v'), 'surplus', 'Thali', 'veg', 45000, 30000, 10,
    now() + p_start, now() + p_start + interval '2 hours', now() + p_start + interval '1 hour', 'live')
  returning id;
$$;
update public.app_settings set value = 'true' where key in ('payments_enabled', 'esewa_enabled', 'khalti_enabled');
update public.app_settings set value = '100' where key = 'order_rate_per_minute';

create function pg_temp.paid(p_who text, p_offer text) returns uuid language plpgsql as $$
declare
  v_order uuid;
  v_pay uuid;
begin
  v_order := (public.create_order_hold(pg_temp.i(p_who), pg_temp.i(p_offer), 1)).id;
  v_pay := (public.start_payment(pg_temp.i(p_who), v_order, 'esewa')).id;
  perform public.settle_payment(v_pay, 'E-' || v_order::text, 30000, '{}');
  return v_order;
end $$;

-- 1-2: jobs
select is((select schedule from cron.job where jobname = 'mark-no-shows'), '*/5 * * * *', 'mark-no-shows every 5 min');
select is((select schedule from cron.job where jobname = 'pickup-reminders'), '*/5 * * * *', 'pickup-reminders every 5 min');

-- 3-6: no-show pays the vendor minus commission
insert into ids values ('o_past', pg_temp.offer(interval '20 minutes'));
insert into ids values ('ns', pg_temp.paid('cust', 'o_past'));
update public.offers set pickup_start = now() - interval '3 hours', pickup_end = now() - interval '16 minutes',
                         expires_at = now() - interval '2 hours'
 where id = pg_temp.i('o_past');
select ok(public.mark_no_shows() >= 1, 'mark-no-shows ran');
select is((select status::text from public.orders where id = pg_temp.i('ns')), 'no_show', 'past end + 15 min grace = no_show');
select is((select sum(amount)::bigint from public.ledger_entries where order_id = pg_temp.i('ns') and bucket = 'available'),
          26400::bigint, 'vendor paid Rs. 300 minus 12% commission');
select is((select count(*)::int from public.refunds where order_id = pg_temp.i('ns')), 0, 'no refund for a no-show');

-- 7: inside the grace, still paid
insert into ids values ('o_grace', pg_temp.offer(interval '20 minutes'));
insert into ids values ('in_grace', pg_temp.paid('cust', 'o_grace'));
update public.offers set pickup_start = now() - interval '3 hours', pickup_end = now() - interval '10 minutes',
                         expires_at = now() - interval '2 hours'
 where id = pg_temp.i('o_grace');
select public.mark_no_shows();
select is((select status::text from public.orders where id = pg_temp.i('in_grace')), 'paid', 'within the grace: still paid');

-- 8-11: reminder 30 min before; "ready now" for a late order; once only
insert into ids values ('o_soon', pg_temp.offer(interval '2 hours'));
insert into ids values ('early', pg_temp.paid('cust', 'o_soon')), ('quiet_ord', pg_temp.paid('quiet', 'o_soon'));
update public.orders set created_at = now() - interval '3 hours' where id in (pg_temp.i('early'), pg_temp.i('quiet_ord'));
update public.offers set pickup_start = now() + interval '29 minutes', pickup_end = now() + interval '2 hours',
                         expires_at = now() + interval '1 hour'
 where id = pg_temp.i('o_soon');
insert into ids values ('o_now', pg_temp.offer(interval '-5 minutes'));
insert into ids values ('late', pg_temp.paid('cust', 'o_now'));
select public.pickup_reminders();
select is((select type from public.notifications where data ->> 'order_id' = pg_temp.i('early')::text
             and type like 'pickup%'), 'pickup_soon', 'reminder arrives 30 min before pickup');
select is((select type from public.notifications where data ->> 'order_id' = pg_temp.i('late')::text
             and type like 'pickup%'), 'pickup_ready', 'order placed later gets "ready now"');
select is((select count(*)::int from public.notifications where data ->> 'order_id' = pg_temp.i('quiet_ord')::text
             and type like 'pickup%'), 0, 'reminders off in settings: none sent');
select public.pickup_reminders();
select is((select count(*)::int from public.notifications where data ->> 'order_id' = pg_temp.i('early')::text
             and type like 'pickup%'), 1, 'sent once');

-- 12-15: pay at pickup behind the flag
update public.app_settings set value = 'false' where key = 'pay_at_pickup_enabled';
select throws_ok($$ select public.create_order_hold(pg_temp.i('cust'), pg_temp.i('o_soon'), 1, 'at_pickup') $$,
                 '42501', 'FORBIDDEN', 'flag off: no pay-at-pickup orders');
update public.app_settings set value = 'true' where key = 'pay_at_pickup_enabled';
insert into ids select 'cash', (public.create_order_hold(pg_temp.i('cust'), pg_temp.i('o_soon'), 1, 'at_pickup')).id;
select results_eq($$ select status::text, payment_mode, hold_expires_at is null from public.orders where id = pg_temp.i('cash') $$,
                  $$ values ('paid', 'at_pickup', true) $$, 'flag on: at_pickup order starts paid');
select is((select count(*)::int from public.payments where order_id = pg_temp.i('cash')), 0, 'no payment row');
-- A pay-at-pickup no-show writes no ledger rows either.
update public.offers set pickup_start = now() - interval '3 hours', pickup_end = now() - interval '16 minutes',
                         expires_at = now() - interval '2 hours'
 where id = pg_temp.i('o_soon');
select public.mark_no_shows();
select is((select count(*)::int from public.ledger_entries where order_id = pg_temp.i('cash')), 0,
          'pay at pickup: no ledger rows, even as a no-show');

select * from finish();
rollback;
