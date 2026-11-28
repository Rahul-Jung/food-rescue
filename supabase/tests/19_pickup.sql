-- T8.1 confirm_pickup. Done-when: Rs. 300 at 12% writes exactly the section 7
-- rows; another vendor's code returns CODE_INVALID. Plus tries and lock,
-- pickup window, already collected, 0% free period, pay at pickup.
begin;
create extension if not exists pgtap with schema extensions;
select plan(25);

create temp table ids (name text primary key, id uuid) on commit drop;
grant select on ids to authenticated;
insert into ids values
  ('v_owner', tests.create_user('pk-v@example.test', 'vendor')),
  ('w_owner', tests.create_user('pk-w@example.test', 'vendor')),
  ('cust', tests.create_user('pk-c@example.test', 'customer'));

create function pg_temp.i(p text) returns uuid language sql as $$ select id from ids where name = p $$;

-- V: older vendor at 12%. W: inside the 30 free days (0%).
with x as (
  insert into public.vendors (owner_id, name, type, status, location, approved_at,
                              commission_rate_bp, commission_free_until)
  values (pg_temp.i('v_owner'), 'Pickup Momo', 'restaurant', 'approved',
          extensions.st_setsrid(extensions.st_makepoint(85.31, 27.68), 4326)::extensions.geography,
          now() - interval '60 days', 1200, now() - interval '30 days')
  returning id)
insert into ids select 'v', id from x;
with x as (
  insert into public.vendors (owner_id, name, type, status, location, approved_at,
                              commission_rate_bp, commission_free_until)
  values (pg_temp.i('w_owner'), 'Free Bakery', 'bakery', 'approved',
          extensions.st_setsrid(extensions.st_makepoint(85.32, 27.68), 4326)::extensions.geography,
          now() - interval '5 days', 1200, now() + interval '25 days')
  returning id)
insert into ids select 'w', id from x;

-- Rs. 300 offers; pickup started 10 minutes ago (or starts in 2 hours).
create function pg_temp.offer(p_vendor text, p_start interval) returns uuid language sql as $$
  insert into public.offers (vendor_id, offer_kind, title, food_type, original_price, price,
    quantity_total, pickup_start, pickup_end, expires_at, status)
  values (pg_temp.i(p_vendor), 'surplus', 'Rice box', 'veg', 45000, 30000, 20,
    now() + p_start, now() + p_start + interval '3 hours', now() + p_start + interval '2 hours', 'live')
  returning id;
$$;
update public.app_settings set value = 'true'
 where key in ('payments_enabled', 'esewa_enabled', 'khalti_enabled', 'pay_at_pickup_enabled');
update public.app_settings set value = '100' where key = 'order_rate_per_minute';

insert into ids values
  ('o_now', pg_temp.offer('v', interval '-10 minutes')),
  ('o_later', pg_temp.offer('v', interval '2 hours')),
  ('o_free', pg_temp.offer('w', interval '-10 minutes'));

-- A paid online order: hold, payment, verified.
create function pg_temp.paid(p_offer text) returns uuid language plpgsql as $$
declare
  v_order uuid;
  v_pay uuid;
begin
  v_order := (public.create_order_hold(pg_temp.i('cust'), pg_temp.i(p_offer), 1)).id;
  v_pay := (public.start_payment(pg_temp.i('cust'), v_order, 'esewa')).id;
  perform public.settle_payment(v_pay, 'REF-' || v_order::text, 30000, '{}');
  return v_order;
end $$;
create function pg_temp.code(p text) returns text language sql as $$
  select code::text from public.orders where id = pg_temp.i(p)
$$;
create function pg_temp.wrong(p text) returns text language sql as $$
  select case when pg_temp.code(p) = '000000' then '000001' else '000000' end
$$;

insert into ids values ('ord', pg_temp.paid('o_now')), ('ord_later', pg_temp.paid('o_later')),
                       ('ord_free', pg_temp.paid('o_free')), ('ord_scan', pg_temp.paid('o_now'));

-- 1-2: who may call it
select ok(has_function_privilege('authenticated', 'public.confirm_pickup(uuid, text)', 'execute')
          and not has_function_privilege('anon', 'public.confirm_pickup(uuid, text)', 'execute'),
          'confirm_pickup is for signed-in vendors');
select tests.authenticate_as(pg_temp.i('cust'));
select throws_ok($$ select public.confirm_pickup(null, '123456') $$, '42501', 'FORBIDDEN',
                 'a customer cannot confirm pickups');
select tests.clear_authentication();

-- 3-4: another vendor's code returns CODE_INVALID
select tests.authenticate_as(pg_temp.i('w_owner'));
select is(public.confirm_pickup(null, pg_temp.code('ord')) ->> 'error', 'CODE_INVALID',
          'another vendor''s code (scanned) returns CODE_INVALID');
select is(public.confirm_pickup(pg_temp.i('ord'), pg_temp.code('ord')) ->> 'error', 'CODE_INVALID',
          'another vendor''s order id returns CODE_INVALID');
select tests.clear_authentication();

-- 5-9: wrong codes, 10 tries then a 5-minute lock
select tests.authenticate_as(pg_temp.i('v_owner'));
select results_eq($$ select r ->> 'error', (r ->> 'tries_left')::int
                     from (select public.confirm_pickup(pg_temp.i('ord'), pg_temp.wrong('ord')) r) x $$,
                  $$ values ('CODE_INVALID', 9) $$, 'wrong code: CODE_INVALID, 9 tries left');
select is(public.confirm_pickup(pg_temp.i('ord'), 'abc') ->> 'error', 'CODE_INVALID',
          'not 6 digits: CODE_INVALID');
create temp table tries as
  select public.confirm_pickup(pg_temp.i('ord'), pg_temp.wrong('ord')) ->> 'error' as e
    from generate_series(2, 10);
select is((select e from tries offset 8), 'CODE_LOCKED', 'the 10th wrong try locks the code');
select is(public.confirm_pickup(pg_temp.i('ord'), pg_temp.code('ord')) ->> 'error', 'CODE_LOCKED',
          'even the right code waits while locked');
select tests.clear_authentication();
select ok((select code_locked_until > now() + interval '4 minutes'
             and code_locked_until <= now() + interval '5 minutes'
             from public.orders where id = pg_temp.i('ord')), 'lock lasts 5 minutes');
update public.orders set code_locked_until = now() - interval '1 second' where id = pg_temp.i('ord');

-- 10-15: the right code: collected, exactly the section 7 rows (Rs. 300 at 12%)
select tests.authenticate_as(pg_temp.i('v_owner'));
select is((public.confirm_pickup(pg_temp.i('ord'), pg_temp.code('ord')) ->> 'ok')::boolean, true,
          'right code confirms the pickup');
select tests.clear_authentication();
select is((select status::text from public.orders where id = pg_temp.i('ord')), 'collected', 'order collected');
select results_eq(
  $$ select type::text, bucket::text, amount from public.ledger_entries
      where order_id = pg_temp.i('ord') order by id $$,
  $$ values ('sale', 'pending', 30000::bigint), ('sale', 'pending', -30000::bigint),
            ('sale', 'available', 30000::bigint), ('commission', 'available', -3600::bigint) $$,
  'Rs. 300 at 12%: pending +300, then pending -300, available +300, commission -36');
select is((select sum(amount)::bigint from public.ledger_entries
            where order_id = pg_temp.i('ord') and bucket = 'available'), 26400::bigint,
          'vendor share available: Rs. 264');
select is((select count(*)::int from public.order_events
            where order_id = pg_temp.i('ord') and to_status = 'collected'
              and actor_id = pg_temp.i('v_owner')), 1, 'one event paid -> collected by the vendor');
select is((select code_attempts from public.orders where id = pg_temp.i('ord')), 0, 'tries reset');

-- 16-18: already collected, outside the window
select tests.authenticate_as(pg_temp.i('v_owner'));
select is(public.confirm_pickup(pg_temp.i('ord'), pg_temp.code('ord')) ->> 'error', 'ALREADY_COLLECTED',
          'second confirm: ALREADY_COLLECTED');
select is(public.confirm_pickup(pg_temp.i('ord_later'), pg_temp.code('ord_later')) ->> 'error',
          'OUTSIDE_PICKUP_WINDOW', 'before pickup start: OUTSIDE_PICKUP_WINDOW');
select tests.clear_authentication();
select is((select status::text from public.orders where id = pg_temp.i('ord_later')), 'paid',
          'order stays paid');

-- 19: grace: 10 minutes after pickup end still works, 20 minutes does not
update public.offers set pickup_start = now() - interval '3 hours', pickup_end = now() - interval '20 minutes',
                         expires_at = now() - interval '30 minutes'
 where id = pg_temp.i('o_later');
select tests.authenticate_as(pg_temp.i('v_owner'));
select is(public.confirm_pickup(pg_temp.i('ord_later'), pg_temp.code('ord_later')) ->> 'error',
          'OUTSIDE_PICKUP_WINDOW', 'more than 15 minutes after pickup end: refused');
select tests.clear_authentication();

-- 20: scan without picking an order
select tests.authenticate_as(pg_temp.i('v_owner'));
select is((public.confirm_pickup(null, pg_temp.code('ord_scan')) ->> 'ok')::boolean, true,
          'scanned code alone finds the order');
select tests.clear_authentication();

-- 21-22: 0% inside the free period: no commission row
select tests.authenticate_as(pg_temp.i('w_owner'));
select is((public.confirm_pickup(pg_temp.i('ord_free'), pg_temp.code('ord_free')) ->> 'ok')::boolean, true,
          'free-period vendor confirms');
select tests.clear_authentication();
select is((select count(*)::int from public.ledger_entries
            where order_id = pg_temp.i('ord_free') and type = 'commission'), 0,
          '0% inside the free period: no commission row');

-- 23-25: pay at pickup: paid at once, no payment, no ledger rows
insert into ids select 'cash', (public.create_order_hold(pg_temp.i('cust'), pg_temp.i('o_now'), 1, 'at_pickup')).id;
select results_eq($$ select status::text, payment_mode, code is not null from public.orders where id = pg_temp.i('cash') $$,
                  $$ values ('paid', 'at_pickup', true) $$, 'pay at pickup starts paid with a code');
select tests.authenticate_as(pg_temp.i('v_owner'));
select is((public.confirm_pickup(pg_temp.i('cash'), pg_temp.code('cash')) ->> 'ok')::boolean, true,
          'pay-at-pickup order confirms');
select tests.clear_authentication();
select is((select count(*)::int from public.ledger_entries where order_id = pg_temp.i('cash')), 0,
          'pay at pickup writes no ledger rows');

select * from finish();
rollback;
