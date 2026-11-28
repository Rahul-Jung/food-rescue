-- T7.3 / T7.4 / T7.5 / T7.7 database half: start_payment (amount from
-- orders.total), settle_payment (one transaction, idempotent, amount check,
-- late money), fail_payment, and the customer's read functions.
begin;
create extension if not exists pgtap with schema extensions;
select plan(41);

create temp table ids (name text primary key, id uuid) on commit drop;
grant select on ids to authenticated;
insert into ids values
  ('v_owner', tests.create_user('pf-v@example.test', 'vendor')),
  ('cust', tests.create_user('pf-c@example.test', 'customer')),
  ('other', tests.create_user('pf-o@example.test', 'customer'));

with x as (
  insert into public.vendors (owner_id, name, type, status, location, approved_at, phone, address)
  values ((select id from ids where name = 'v_owner'), 'Pay Momo', 'restaurant', 'approved',
          extensions.st_setsrid(extensions.st_makepoint(85.31, 27.68), 4326)::extensions.geography,
          now(), '+9779800000999', 'Jawalakhel')
  returning id)
insert into ids select 'v', id from x;

create function pg_temp.offer(p_qty int) returns uuid language sql as $$
  insert into public.offers (vendor_id, offer_kind, title, food_type, original_price, price,
    quantity_total, pickup_start, pickup_end, expires_at, status)
  values ((select id from ids where name = 'v'), 'surplus', 'Momo box', 'veg', 40000, 25000, p_qty,
    now(), now() + interval '3 hours', now() + interval '3 hours', 'live')
  returning id;
$$;
create function pg_temp.hold(p_who text, p_offer text, p_qty int) returns uuid language sql as $$
  select (public.create_order_hold((select id from ids where name = p_who),
                                   (select id from ids where name = p_offer), p_qty)).id;
$$;
create function pg_temp.start(p_order text, p_provider public.pay_provider default 'esewa')
returns uuid language sql as $$
  select (public.start_payment((select customer_id from public.orders where id = (select id from ids where name = p_order)),
                               (select id from ids where name = p_order), p_provider)).id;
$$;
create function pg_temp.i(p text) returns uuid language sql as $$ select id from ids where name = p $$;

update public.app_settings set value = 'true'
 where key in ('payments_enabled', 'esewa_enabled', 'khalti_enabled');

insert into ids values ('o', pg_temp.offer(10)), ('o_last', pg_temp.offer(1));
insert into ids values ('ord', pg_temp.hold('cust', 'o', 2));

-- 1-3: service role only
select ok(not has_function_privilege('authenticated', 'public.start_payment(uuid, uuid, public.pay_provider)', 'execute')
          and not has_function_privilege('authenticated', 'public.settle_payment(uuid, text, bigint, jsonb)', 'execute')
          and not has_function_privilege('authenticated', 'public.fail_payment(uuid, jsonb)', 'execute'),
          'payment functions are service role only');
select ok(has_function_privilege('authenticated', 'public.my_order(uuid)', 'execute')
          and has_function_privilege('authenticated', 'public.my_orders(text, timestamptz, int)', 'execute')
          and has_function_privilege('authenticated', 'public.my_payments(timestamptz, int)', 'execute'),
          'customer read functions are open to signed-in users');
select ok(not has_function_privilege('anon', 'public.my_order(uuid)', 'execute'), 'anon cannot read orders');

-- 4-8: start_payment
insert into ids values ('pay', pg_temp.start('ord'));
select is((select amount from public.payments where id = pg_temp.i('pay')), 50000::bigint,
          'payment amount = orders.total (the app sends none)');
select is((select status::text from public.payments where id = pg_temp.i('pay')), 'initiated', 'payment starts initiated');
select throws_ok($$ select public.start_payment(pg_temp.i('other'), pg_temp.i('ord'), 'esewa') $$,
                 '22023', 'VALIDATION_FAILED', 'nobody pays someone else''s order');
update public.app_settings set value = 'false' where key = 'khalti_enabled';
select throws_ok($$ select pg_temp.start('ord', 'khalti') $$, '42501', 'FORBIDDEN', 'a switched-off wallet is refused');
update public.app_settings set value = 'true' where key = 'khalti_enabled';
insert into ids values ('ord_exp', pg_temp.hold('other', 'o', 1));
set local app.order_transition = 'on';
update public.orders set hold_expires_at = now() - interval '1 minute' where id = pg_temp.i('ord_exp');
set local app.order_transition = 'off';
select throws_ok($$ select pg_temp.start('ord_exp') $$, '22023', 'HOLD_EXPIRED', 'no payment after the hold ended');

-- 9-10: fail_payment keeps the hold
insert into ids values ('pay_fail', pg_temp.start('ord', 'khalti'));
select is(public.fail_payment(pg_temp.i('pay_fail'), '{"status":"User canceled"}')::text, 'failed', 'failed attempt marked failed');
select is((select status::text from public.orders where id = pg_temp.i('ord')), 'pending_payment',
          'order keeps its hold after a failed attempt');

-- 11-12: wrong amount
select is(public.settle_payment(pg_temp.i('pay'), 'REF-WRONG', 100, '{}') ->> 'result', 'amount_mismatch',
          'wrong amount is not accepted');
select is((select status::text from public.orders where id = pg_temp.i('ord')), 'pending_payment',
          'order not paid on a wrong amount');

-- 13-22: success in one transaction
insert into ids values ('pay_ok', pg_temp.start('ord'));
select is(public.settle_payment(pg_temp.i('pay_ok'), 'REF-1', 50000, '{"status":"COMPLETE"}') ->> 'result', 'paid',
          'verified payment pays the order');
select is((select status::text from public.payments where id = pg_temp.i('pay_ok')), 'verified', 'payment verified');
select isnt((select verified_at from public.payments where id = pg_temp.i('pay_ok')), null, 'verified_at stamped');
select is((select provider_txn_id from public.payments where id = pg_temp.i('pay_ok')), 'REF-1', 'provider_txn_id stored');
select is((select status::text from public.orders where id = pg_temp.i('ord')), 'paid', 'order paid');
select matches((select code from public.orders where id = pg_temp.i('ord'))::text, '^[0-9]{6}$', 'pickup code issued');
select results_eq(
  $$ select type::text, bucket::text, amount from public.ledger_entries where order_id = pg_temp.i('ord') $$,
  $$ values ('sale', 'pending', 50000::bigint) $$, 'ledger: sale +total to pending');
select is((select count(*)::int from public.notifications
            where data ->> 'order_id' = pg_temp.i('ord')::text and type = 'order_paid'
              and user_id = pg_temp.i('cust')), 1, 'customer notified: code ready');
select is((select count(*)::int from public.notifications
            where data ->> 'order_id' = pg_temp.i('ord')::text and type = 'new_order'
              and user_id = pg_temp.i('v_owner')), 1, 'vendor notified: new order');
select is((select count(*)::int from public.order_events
            where order_id = pg_temp.i('ord') and from_status = 'pending_payment' and to_status = 'paid'), 1,
          'one order event pending_payment -> paid');

-- 23-25: duplicate callback (N6)
select is(public.settle_payment(pg_temp.i('pay_ok'), 'REF-1', 50000, '{}') ->> 'result', 'already',
          'second call returns the stored result');
select is((select count(*)::int from public.ledger_entries where order_id = pg_temp.i('ord')), 1,
          'duplicate callback writes no second ledger row');
insert into ids values ('ord2', pg_temp.hold('cust', 'o', 1));
insert into ids values ('pay2', pg_temp.start('ord2'));
select is(public.settle_payment(pg_temp.i('pay2'), 'REF-1', 25000, '{}') ->> 'result', 'duplicate_txn',
          'the same gateway transaction cannot settle a second payment');

-- 26-27: a second paid attempt for an already paid order -> full refund request
insert into ids values ('ord3', pg_temp.hold('cust', 'o', 1));
insert into ids values ('pay3a', pg_temp.start('ord3')), ('pay3b', pg_temp.start('ord3', 'khalti'));
select public.settle_payment(pg_temp.i('pay3a'), 'REF-3A', 25000, '{}');
select is(public.settle_payment(pg_temp.i('pay3b'), 'REF-3B', 25000, '{}') ->> 'result', 'refund_duplicate',
          'double payment of one order: the second is refunded');
select results_eq(
  $$ select amount, status::text from public.refunds where payment_id = pg_temp.i('pay3b') $$,
  $$ values (25000::bigint, 'requested') $$, 'full refund requested');

-- 28-31: late money, units still free -> honoured
insert into ids values ('ord_late', pg_temp.hold('other', 'o', 1));
insert into ids values ('pay_late', pg_temp.start('ord_late'));
set local app.order_transition = 'on';
update public.orders set hold_expires_at = now() - interval '1 minute' where id = pg_temp.i('ord_late');
set local app.order_transition = 'off';
select public.release_holds();
select is((select status::text from public.orders where id = pg_temp.i('ord_late')), 'expired_hold', 'hold expired first');
select is(public.settle_payment(pg_temp.i('pay_late'), 'REF-LATE', 25000, '{}') ->> 'result', 'paid_late',
          'late money honoured while units are free');
select is((select status::text from public.orders where id = pg_temp.i('ord_late')), 'paid', 'late order paid');
select is((select quantity_reserved from public.offers where id = pg_temp.i('o')),
          (select sum(quantity)::int from public.orders where offer_id = pg_temp.i('o') and status in ('pending_payment', 'paid')),
          'units reserved again for the honoured order');

-- 32-35: late money, no units left -> refund
insert into ids values ('ord_gone', pg_temp.hold('cust', 'o_last', 1));
insert into ids values ('pay_gone', pg_temp.start('ord_gone'));
set local app.order_transition = 'on';
update public.orders set hold_expires_at = now() - interval '1 minute' where id = pg_temp.i('ord_gone');
set local app.order_transition = 'off';
select public.release_holds();
insert into ids values ('ord_taken', pg_temp.hold('other', 'o_last', 1)); -- someone else took the last unit
select is(public.settle_payment(pg_temp.i('pay_gone'), 'REF-GONE', 25000, '{}') ->> 'result', 'refund_late',
          'late money with no units left is refunded');
select is((select status::text from public.orders where id = pg_temp.i('ord_gone')), 'expired_hold', 'order stays expired');
select is((select amount from public.refunds where payment_id = pg_temp.i('pay_gone')), 25000::bigint, 'full refund requested');
select is((select count(*)::int from public.ledger_entries where order_id = pg_temp.i('ord_gone')), 0,
          'no ledger sale for a refunded late payment');

-- 36-41: customer reads (C-16 to C-21)
select tests.authenticate_as(pg_temp.i('cust'));
select is((public.my_order(pg_temp.i('ord')) ->> 'code'), (select code::text from public.orders where id = pg_temp.i('ord')),
          'C-16: own paid order shows its code');
select is(jsonb_array_length(public.my_order(pg_temp.i('ord')) -> 'events'), 2, 'C-18: timeline has both events');
select is(jsonb_array_length(public.my_order(pg_temp.i('ord')) -> 'payments'), 3,
          'C-18: every attempt (wrong amount, cancelled, paid) is listed');
select throws_ok($$ select public.my_order(pg_temp.i('ord_late')) $$, '22023', 'VALIDATION_FAILED',
                 'another customer''s order is not readable');
select ok((select bool_and(status in ('pending_payment', 'paid')) from public.my_orders('upcoming'))
          and exists (select 1 from public.my_orders('past') where id = pg_temp.i('ord_gone')),
          'C-17: Upcoming and Past tabs');
select ok(exists (select 1 from public.my_payments() where id = pg_temp.i('pay_fail') and status = 'failed')
          and exists (select 1 from public.my_payments() where id = pg_temp.i('pay_gone')
                        and jsonb_array_length(refunds) = 1),
          'C-21: payment history shows failed attempts and refunds');
select tests.clear_authentication();

select * from finish();
rollback;
