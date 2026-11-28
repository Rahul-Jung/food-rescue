-- T8.7 admin orders and AD-08. Done-when: an admin partial refund on a
-- collected order writes the dispute rows from section 7 (refund, available,
-- -amount; adjustment, available, +commission share).
begin;
create extension if not exists pgtap with schema extensions;
select plan(16);

create temp table ids (name text primary key, id uuid) on commit drop;
grant select on ids to authenticated;
insert into ids values
  ('v_owner', tests.create_user('ao-v@example.test', 'vendor')),
  ('cust', tests.create_user('ao-c@example.test', 'customer')),
  ('admin', tests.create_user('ao-a@example.test', 'admin'));
create function pg_temp.i(p text) returns uuid language sql as $$ select id from ids where name = p $$;
update public.profiles set phone = '+9779811122233', full_name = 'Gita Thapa' where id = pg_temp.i('cust');

with x as (
  insert into public.vendors (owner_id, name, type, status, location, approved_at,
                              commission_rate_bp, commission_free_until)
  values (pg_temp.i('v_owner'), 'Dispute Dhaba', 'restaurant', 'approved',
          extensions.st_setsrid(extensions.st_makepoint(85.31, 27.68), 4326)::extensions.geography,
          now() - interval '60 days', 1200, now() - interval '30 days')
  returning id)
insert into ids select 'v', id from x;
with x as (
  insert into public.offers (vendor_id, offer_kind, title, food_type, original_price, price,
    quantity_total, pickup_start, pickup_end, expires_at, status)
  values (pg_temp.i('v'), 'surplus', 'Dal bhat', 'veg', 45000, 30000, 10,
    now() - interval '10 minutes', now() + interval '2 hours', now() + interval '1 hour', 'live')
  returning id)
insert into ids select 'o', id from x;
update public.app_settings set value = 'true' where key in ('payments_enabled', 'esewa_enabled', 'khalti_enabled');

create function pg_temp.paid() returns uuid language plpgsql as $$
declare
  v_order uuid;
  v_pay uuid;
begin
  v_order := (public.create_order_hold(pg_temp.i('cust'), pg_temp.i('o'), 1)).id;
  v_pay := (public.start_payment(pg_temp.i('cust'), v_order, 'khalti')).id;
  perform public.settle_payment(v_pay, 'K-' || v_order::text, 30000, '{}');
  return v_order;
end $$;
insert into ids values ('col', pg_temp.paid()), ('force', pg_temp.paid());

-- 1-2: admin only
select tests.authenticate_as(pg_temp.i('cust'));
select throws_ok($$ select * from public.admin_search_orders('x') $$, '42501', 'FORBIDDEN', 'customers cannot search orders');
select tests.clear_authentication();
select tests.authenticate_as(pg_temp.i('admin'), 'aal1');
select throws_ok($$ select public.admin_force_order_status(pg_temp.i('col'), 'collected', 'test reason') $$,
                 '42501', 'FORBIDDEN', 'admin without TOTP (aal1) is refused');
select tests.clear_authentication();

-- 3-5: search by code, phone, vendor
select tests.authenticate_as_admin(pg_temp.i('admin'));
select is((select count(*)::int from public.admin_search_orders((select code::text from public.orders where id = pg_temp.i('col')))),
          1, 'search by pickup code');
select is((select count(*)::int from public.admin_search_orders('9811122233')), 2, 'search by customer phone');
select is((select count(*)::int from public.admin_search_orders('dispute dha')), 2, 'search by vendor name');

-- 6-9: force status with reason: still an allowed move, side effects, audit
select throws_ok($$ select public.admin_force_order_status(pg_temp.i('col'), 'collected', '') $$,
                 '22023', 'VALIDATION_FAILED', 'a reason is required');
select throws_ok($$ select public.admin_force_order_status(pg_temp.i('col'), 'pending_payment', 'go back') $$,
                 '22023', 'VALIDATION_FAILED', 'must be an allowed move');
select is((public.admin_force_order_status(pg_temp.i('col'), 'collected', 'Customer showed the code, app was offline')).status::text,
          'collected', 'admin forces collected');
select tests.clear_authentication();
select ok(exists (select 1 from public.audit_log where action = 'admin_force_order_status'
                    and entity_id = pg_temp.i('col')::text and after ->> 'reason' like 'Customer showed%'),
          'audit_log row with the reason');

-- 10: forced collected releases the money like a normal pickup
select is((select sum(amount)::bigint from public.ledger_entries where order_id = pg_temp.i('col') and bucket = 'available'),
          26400::bigint, 'forced collected: vendor share available');

-- 11-14: partial refund on the collected order writes the dispute rows
select tests.authenticate_as_admin(pg_temp.i('admin'));
select is((public.admin_refund_order(pg_temp.i('col'), 10000, 'Half the box was missing')).amount, 10000::bigint,
          'admin requests a Rs. 100 partial refund');
select throws_ok($$ select public.admin_refund_order(pg_temp.i('col'), 5000, 'second while open') $$,
                 '22023', 'VALIDATION_FAILED', 'one open refund at a time');
select tests.clear_authentication();
select public.settle_refund((select id from public.refunds where order_id = pg_temp.i('col')), 'khalti:K', pg_temp.i('admin'));
select results_eq(
  $$ select type::text, bucket::text, amount from public.ledger_entries
      where order_id = pg_temp.i('col') and type in ('refund', 'adjustment') order by id $$,
  $$ values ('refund', 'available', -10000::bigint), ('adjustment', 'available', 1200::bigint) $$,
  'dispute rows: refund available -100, adjustment available +12 (commission share reversed)');
select results_eq($$ select o.status::text, p.status::text from public.orders o
                      join public.payments p on p.order_id = o.id and p.status <> 'failed'
                     where o.id = pg_temp.i('col') $$,
                  $$ values ('collected', 'partially_refunded') $$, 'part refund: order stays collected');

-- 15-16: manual queue: admin completes it with the portal reference
select tests.authenticate_as_admin(pg_temp.i('admin'));
select public.admin_force_order_status(pg_temp.i('force'), 'cancelled_by_vendor', 'Shop closed (phone call)');
select public.admin_refund_order(pg_temp.i('force'), 30000, 'Shop closed');
select is((public.admin_complete_refund((select id from public.refunds where order_id = pg_temp.i('force')), 'ESW-REF-123')).status::text,
          'done', 'admin records the manual refund');
select tests.clear_authentication();
select is((select status::text from public.orders where id = pg_temp.i('force')), 'refunded', 'full refund: order refunded');

select * from finish();
rollback;
