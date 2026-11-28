-- T7.1 money tables. Done-when: UPDATE / DELETE on ledger as admin fails;
-- balances equal sums. Plus RLS (section 8), the insert-only guards, the
-- refund-amount and minimum-withdrawal checks.
begin;
create extension if not exists pgtap with schema extensions;
select plan(30);

create temp table ids (name text primary key, id uuid) on commit drop;
grant select on ids to authenticated;
insert into ids values
  ('v1_owner', tests.create_user('m-v1@example.test', 'vendor')),
  ('v2_owner', tests.create_user('m-v2@example.test', 'vendor')),
  ('cust', tests.create_user('m-c@example.test', 'customer')),
  ('other', tests.create_user('m-o@example.test', 'customer')),
  ('admin', tests.create_user('m-a@example.test', 'admin'));

with x as (
  insert into public.vendors (owner_id, name, type, status, location, approved_at)
  values ((select id from ids where name = 'v1_owner'), 'Money Momo', 'restaurant', 'approved',
          extensions.st_setsrid(extensions.st_makepoint(85.31, 27.68), 4326)::extensions.geography, now())
  returning id)
insert into ids select 'v1', id from x;
with x as (
  insert into public.vendors (owner_id, name, type, status, location, approved_at)
  values ((select id from ids where name = 'v2_owner'), 'Money Bakery', 'bakery', 'approved',
          extensions.st_setsrid(extensions.st_makepoint(85.32, 27.68), 4326)::extensions.geography, now())
  returning id)
insert into ids select 'v2', id from x;

with x as (
  insert into public.offers (vendor_id, offer_kind, title, food_type, original_price, price,
    quantity_total, pickup_start, pickup_end, expires_at, status)
  values ((select id from ids where name = 'v1'), 'surplus', 'Box', 'veg', 40000, 25000, 10,
    now(), now() + interval '3 hours', now() + interval '3 hours', 'live')
  returning id)
insert into ids select 'offer', id from x;

insert into ids select 'ord', (public.create_order_hold((select id from ids where name = 'cust'),
                                                        (select id from ids where name = 'offer'), 2)).id;
insert into ids select 'ord_other', (public.create_order_hold((select id from ids where name = 'other'),
                                                              (select id from ids where name = 'offer'), 1)).id;

-- Rows written as the table owner (the money functions do this in the app).
with x as (
  insert into public.payments (order_id, provider, transaction_uuid, amount)
  values ((select id from ids where name = 'ord'), 'esewa', 'm-tx-1', 50000) returning id)
insert into ids select 'pay', id from x;
with x as (
  insert into public.payments (order_id, provider, transaction_uuid, amount)
  values ((select id from ids where name = 'ord_other'), 'khalti', 'm-tx-2', 25000) returning id)
insert into ids select 'pay_other', id from x;

insert into public.ledger_entries (vendor_id, order_id, type, bucket, amount, memo) values
  ((select id from ids where name = 'v1'), (select id from ids where name = 'ord'), 'sale', 'pending', 50000, 't'),
  ((select id from ids where name = 'v1'), (select id from ids where name = 'ord'), 'sale', 'pending', -50000, 't'),
  ((select id from ids where name = 'v1'), (select id from ids where name = 'ord'), 'sale', 'available', 50000, 't'),
  ((select id from ids where name = 'v1'), (select id from ids where name = 'ord'), 'commission', 'available', -6000, 't'),
  ((select id from ids where name = 'v1'), null, 'sale', 'pending', 25000, 't'),
  ((select id from ids where name = 'v2'), null, 'sale', 'pending', 9900, 't');

-- 1-4: tables exist
select has_table('public', 'payments', 'payments table');
select has_table('public', 'refunds', 'refunds table');
select has_table('public', 'ledger_entries', 'ledger_entries table');
select has_table('public', 'withdrawals', 'withdrawals table');

-- 5-8: no role has UPDATE / DELETE on money tables
select ok(not has_table_privilege('authenticated', 'public.ledger_entries', 'update')
          and not has_table_privilege('authenticated', 'public.ledger_entries', 'delete'),
          'authenticated: no UPDATE / DELETE on ledger_entries');
select ok(not has_table_privilege('service_role', 'public.ledger_entries', 'update')
          and not has_table_privilege('service_role', 'public.ledger_entries', 'delete'),
          'service_role: no UPDATE / DELETE on ledger_entries');
select ok(not has_table_privilege('service_role', 'public.payments', 'update')
          and not has_table_privilege('service_role', 'public.refunds', 'delete')
          and not has_table_privilege('service_role', 'public.withdrawals', 'update'),
          'service_role: no UPDATE / DELETE on payments, refunds, withdrawals');
select ok(not has_table_privilege('authenticated', 'public.payments', 'insert')
          and not has_table_privilege('authenticated', 'public.ledger_entries', 'insert'),
          'apps cannot insert money rows');

-- 9-12: as admin (aal2), UPDATE / DELETE on the ledger fails
select tests.authenticate_as_admin((select id from ids where name = 'admin'));
select throws_ok($$ update public.ledger_entries set amount = 1 $$, '42501', null,
                 'admin UPDATE on ledger_entries fails');
select throws_ok($$ delete from public.ledger_entries $$, '42501', null,
                 'admin DELETE on ledger_entries fails');
select throws_ok($$ update public.payments set status = 'verified' $$, '42501', null,
                 'admin UPDATE on payments fails');
select is((select count(*)::int from public.ledger_entries), 6, 'admin reads every ledger row');
select tests.clear_authentication();

-- 13-15: even the table owner cannot change the ledger or money rows outside the functions
select throws_ok($$ update public.ledger_entries set amount = 1 $$, '42501', 'ledger_entries is insert-only',
                 'owner UPDATE on ledger_entries fails (trigger)');
select throws_ok($$ delete from public.payments where id = (select id from ids where name = 'pay') $$,
                 '42501', null, 'payments are never deleted');
select throws_ok($$ update public.payments set status = 'verified' where id = (select id from ids where name = 'pay') $$,
                 '42501', null, 'payments change only through the money functions');

-- 16-18: balances equal sums
select tests.authenticate_as((select id from ids where name = 'v1_owner'));
select results_eq(
  $$ select pending, available, paid_out from public.vendor_balances $$,
  $$ values (25000::bigint, 44000::bigint, 0::bigint) $$,
  'vendor 1 balances: pending 25000, available 50000 - 6000');
select is((select pending + available + paid_out from public.vendor_balances),
          (select sum(amount)::bigint from public.ledger_entries),
          'balance total equals the sum of the vendor''s ledger rows');
select is((select count(*)::int from public.ledger_entries
            where vendor_id = (select id from ids where name = 'v2')), 0,
          'a vendor cannot read another vendor''s ledger');
select tests.clear_authentication();

select tests.authenticate_as_admin((select id from ids where name = 'admin'));
select results_eq(
  $$ select b.vendor_id, b.pending + b.available + b.paid_out from public.vendor_balances b order by 1 $$,
  $$ select vendor_id, sum(amount)::bigint from public.ledger_entries group by vendor_id order by 1 $$,
  'admin: every vendor''s balance equals its ledger sum');
select tests.clear_authentication();

-- 20-23: payments / refunds RLS
select tests.authenticate_as((select id from ids where name = 'cust'));
select results_eq($$ select id from public.payments $$,
                  $$ select id from ids where name = 'pay' $$,
                  'customer reads only own payments');
select is((select count(*)::int from public.ledger_entries), 0, 'customer reads no ledger rows');
select is((select count(*)::int from public.vendor_balances), 0, 'customer sees no balances');
select tests.clear_authentication();
select tests.authenticate_as((select id from ids where name = 'v1_owner'));
select is((select count(*)::int from public.payments), 0, 'vendor reads no payments');
select tests.clear_authentication();

-- 24-25: refunds: amount <= payment - earlier refunds
select lives_ok($$ insert into public.refunds (payment_id, order_id, amount, reason)
                   values ((select id from ids where name = 'pay'), (select id from ids where name = 'ord'), 30000, 'part') $$,
                'a refund up to the payment amount is accepted');
select throws_ok($$ insert into public.refunds (payment_id, order_id, amount, reason)
                    values ((select id from ids where name = 'pay'), (select id from ids where name = 'ord'), 20001, 'too much') $$,
                 '22023', 'VALIDATION_FAILED', 'refunds cannot pass the payment amount');

-- 26-28: withdrawals: minimum and one open request per vendor
select throws_ok($$ insert into public.withdrawals (vendor_id, amount, method, account_snapshot)
                    values ((select id from ids where name = 'v1'), 100, 'esewa', '{}') $$,
                 '22023', 'BELOW_MIN_WITHDRAWAL', 'withdrawal below the minimum is refused');
select lives_ok($$ insert into public.withdrawals (vendor_id, amount, method, account_snapshot)
                   values ((select id from ids where name = 'v1'), 50000, 'esewa', '{"number":"98"}') $$,
                'withdrawal at the minimum is accepted');
select throws_ok($$ insert into public.withdrawals (vendor_id, amount, method, account_snapshot)
                    values ((select id from ids where name = 'v1'), 60000, 'bank', '{}') $$,
                 '23505', null, 'only one open withdrawal per vendor');

-- 29-30: vendor reads own withdrawals only; payments ids are unique
select tests.authenticate_as((select id from ids where name = 'v2_owner'));
select is((select count(*)::int from public.withdrawals), 0, 'vendor cannot read another vendor''s withdrawals');
select tests.clear_authentication();
select throws_ok($$ insert into public.payments (order_id, provider, transaction_uuid, amount)
                    values ((select id from ids where name = 'ord'), 'esewa', 'm-tx-1', 50000) $$,
                 '23505', null, 'transaction_uuid is unique');

select * from finish();
rollback;
