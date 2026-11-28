-- T8.4 cancel_order (BR5). Done-when: 61 min before start refunds; 59 min
-- returns CANCEL_WINDOW_PASSED. Plus the refund plumbing of T8.3: every new
-- request is sent to issue-refund, settle_refund writes the section 7 row
-- (before collection: refund, pending, -total), order and payment end refunded,
-- the manual queue and failures.
begin;
create extension if not exists pgtap with schema extensions;
select plan(24);

create temp table ids (name text primary key, id uuid) on commit drop;
grant select on ids to authenticated;
insert into ids values
  ('v_owner', tests.create_user('cr-v@example.test', 'vendor')),
  ('cust', tests.create_user('cr-c@example.test', 'customer')),
  ('other', tests.create_user('cr-o@example.test', 'customer'));
create function pg_temp.i(p text) returns uuid language sql as $$ select id from ids where name = p $$;

with x as (
  insert into public.vendors (owner_id, name, type, status, location, approved_at,
                              commission_rate_bp, commission_free_until)
  values (pg_temp.i('v_owner'), 'Cancel Cafe', 'cafe', 'approved',
          extensions.st_setsrid(extensions.st_makepoint(85.31, 27.68), 4326)::extensions.geography,
          now() - interval '60 days', 1200, now() - interval '30 days')
  returning id)
insert into ids select 'v', id from x;

create function pg_temp.offer(p_start interval) returns uuid language sql as $$
  insert into public.offers (vendor_id, offer_kind, title, food_type, original_price, price,
    quantity_total, pickup_start, pickup_end, expires_at, status)
  values (pg_temp.i('v'), 'surplus', 'Cake', 'veg', 45000, 30000, 5,
    now() + p_start, now() + p_start + interval '2 hours', now() + p_start, 'live')
  returning id;
$$;
update public.app_settings set value = 'true'
 where key in ('payments_enabled', 'esewa_enabled', 'khalti_enabled', 'pay_at_pickup_enabled');
update public.app_settings set value = '100' where key = 'order_rate_per_minute';

insert into ids values ('o61', pg_temp.offer(interval '61 minutes')),
                       ('o59', pg_temp.offer(interval '59 minutes'));

create function pg_temp.paid(p_who text, p_offer text, p_provider public.pay_provider default 'khalti')
returns uuid language plpgsql as $$
declare
  v_order uuid;
  v_pay uuid;
begin
  v_order := (public.create_order_hold(pg_temp.i(p_who), pg_temp.i(p_offer), 1)).id;
  v_pay := (public.start_payment(pg_temp.i(p_who), v_order, p_provider)).id;
  perform public.settle_payment(v_pay, 'TXN-' || v_order::text, 30000, '{}');
  return v_order;
end $$;

insert into ids values ('ord61', pg_temp.paid('cust', 'o61')), ('ord59', pg_temp.paid('cust', 'o59')),
                       ('ord_other', pg_temp.paid('other', 'o61'));
create temp table q0 as select count(*)::int n from net.http_request_queue where url like '%issue-refund%';

-- 1-2: who may cancel
select ok(has_function_privilege('authenticated', 'public.cancel_order(uuid)', 'execute'), 'customers call cancel_order');
select tests.authenticate_as(pg_temp.i('cust'));
select throws_ok($$ select public.cancel_order(pg_temp.i('ord_other')) $$, '22023', 'VALIDATION_FAILED',
                 'nobody cancels someone else''s order');

-- 3-4: 59 minutes before pickup start: CANCEL_WINDOW_PASSED, order stays paid
select throws_ok($$ select public.cancel_order(pg_temp.i('ord59')) $$, '22023', 'CANCEL_WINDOW_PASSED',
                 '59 min before start returns CANCEL_WINDOW_PASSED');
select tests.clear_authentication();
select is((select status::text from public.orders where id = pg_temp.i('ord59')), 'paid',
          'late cancel: the order stays paid, no refund');

-- 5-11: 61 minutes before pickup start: cancelled + full refund requested
select tests.authenticate_as(pg_temp.i('cust'));
create temp table c as select public.cancel_order(pg_temp.i('ord61')) as r;
grant select on c to authenticated;
select is((select r ->> 'status' from c), 'cancelled_by_customer', '61 min before start cancels');
select is((select (r -> 'refund' ->> 'amount')::bigint from c), 30000::bigint, 'full refund requested');
select tests.clear_authentication();
select results_eq($$ select amount, status::text, reason from public.refunds where order_id = pg_temp.i('ord61') $$,
                  $$ values (30000::bigint, 'requested', 'customer cancelled') $$, 'refunds row: requested');
select is((select count(*)::int from net.http_request_queue where url like '%issue-refund%') - (select n from q0), 1,
          'the request is sent to issue-refund');
select ok(convert_from((select body from net.http_request_queue where url like '%issue-refund%'
                         order by id desc limit 1), 'UTF8')
            like '%' || (select id::text from public.refunds where order_id = pg_temp.i('ord61')) || '%',
          'with the refund id');
select is((select quantity_reserved from public.offers where id = pg_temp.i('o61')), 1,
          'the unit goes back on sale (only the other customer''s order holds one)');
select is((select count(*)::int from public.notifications
            where user_id = pg_temp.i('v_owner') and type = 'customer_cancelled'), 1, 'vendor told');

-- 12-18: issue-refund success -> settle_refund
select public.settle_refund((select id from public.refunds where order_id = pg_temp.i('ord61')), 'khalti:TXN', null);
select results_eq($$ select status::text, provider_ref from public.refunds where order_id = pg_temp.i('ord61') $$,
                  $$ values ('done', 'khalti:TXN') $$, 'refund done with the gateway reference');
select results_eq(
  $$ select type::text, bucket::text, amount from public.ledger_entries
      where order_id = pg_temp.i('ord61') order by id $$,
  $$ values ('sale', 'pending', 30000::bigint), ('refund', 'pending', -30000::bigint) $$,
  'before collection: refund, pending, -total (no commission taken)');
select is((select status::text from public.orders where id = pg_temp.i('ord61')), 'refunded', 'order refunded');
select is((select status::text from public.payments where order_id = pg_temp.i('ord61') and status <> 'failed'),
          'refunded', 'payment refunded');
select is((select count(*)::int from public.notifications
            where user_id = pg_temp.i('cust') and type = 'refund_done'), 1, 'customer told: refund done');
select lives_ok($$ select public.settle_refund((select id from public.refunds where order_id = pg_temp.i('ord61')), 'again', null) $$,
                'settling twice is harmless');
select is((select count(*)::int from public.ledger_entries where order_id = pg_temp.i('ord61')), 2,
          'no second refund row');

-- 19-21: C-18 / C-19 read: refunds and the cancel window in my_order
select tests.authenticate_as(pg_temp.i('cust'));
select is(jsonb_array_length(public.my_order(pg_temp.i('ord61')) -> 'refunds'), 1, 'my_order lists the refund');
select is((public.my_order(pg_temp.i('ord61')) ->> 'cancel_window_minutes')::int, 60, 'my_order gives the cancel window');
select tests.clear_authentication();
select ok(has_function_privilege('authenticated', 'public.my_order(uuid)', 'execute'), 'my_order still open to customers');

-- 22-23: manual queue and refused refunds
insert into public.refunds (payment_id, order_id, amount, reason)
values ((select id from public.payments where order_id = pg_temp.i('ord_other') and status = 'verified'),
        pg_temp.i('ord_other'), 1000, 'test manual');
select public.mark_refund_manual((select id from public.refunds where order_id = pg_temp.i('ord_other')), 'eSewa: no API');
select results_eq($$ select status::text, manual, last_error from public.refunds where order_id = pg_temp.i('ord_other') $$,
                  $$ values ('requested', true, 'eSewa: no API') $$, 'manual queue keeps it requested');
select public.fail_refund((select id from public.refunds where order_id = pg_temp.i('ord_other')), 'over remaining');
select is((select status::text from public.refunds where order_id = pg_temp.i('ord_other')), 'failed', 'refused refund fails');

-- 24: pay at pickup: cancel without a refund
insert into ids select 'cash', (public.create_order_hold(pg_temp.i('cust'), pg_temp.i('o61'), 1, 'at_pickup')).id;
select tests.authenticate_as(pg_temp.i('cust'));
select is(public.cancel_order(pg_temp.i('cash')) -> 'refund', 'null'::jsonb, 'pay-at-pickup cancel has no refund');
select tests.clear_authentication();

select * from finish();
rollback;
