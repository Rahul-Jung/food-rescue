-- T7.5 check-pending-payments: the cron job exists (every 2 minutes) and
-- calls payment-verify for payments still initiated 5+ minutes after they
-- started (and under a day old), nothing else.
begin;
create extension if not exists pgtap with schema extensions;
select plan(6);

select is((select schedule from cron.job where jobname = 'check-pending-payments'), '*/2 * * * *',
          'check-pending-payments runs every 2 minutes');
select ok(not has_function_privilege('authenticated', 'public.check_pending_payments()', 'execute'),
          'apps cannot trigger it');

create temp table ids (name text primary key, id uuid) on commit drop;
insert into ids values
  ('v_owner', tests.create_user('cp-v@example.test', 'vendor')),
  ('cust', tests.create_user('cp-c@example.test', 'customer'));
with x as (
  insert into public.vendors (owner_id, name, type, status, location, approved_at)
  values ((select id from ids where name = 'v_owner'), 'Cron Cafe', 'cafe', 'approved',
          extensions.st_setsrid(extensions.st_makepoint(85.31, 27.68), 4326)::extensions.geography, now())
  returning id)
insert into ids select 'v', id from x;
with x as (
  insert into public.offers (vendor_id, offer_kind, title, food_type, original_price, price,
    quantity_total, pickup_start, pickup_end, expires_at, status)
  values ((select id from ids where name = 'v'), 'surplus', 'Cake', 'veg', 40000, 25000, 5,
    now(), now() + interval '3 hours', now() + interval '3 hours', 'live')
  returning id)
insert into ids select 'o', id from x;
insert into ids select 'ord', (public.create_order_hold((select id from ids where name = 'cust'),
                                                        (select id from ids where name = 'o'), 1)).id;

-- Three payments: 6 minutes old (due), 2 minutes old (too new), 2 days old (given up).
insert into public.payments (order_id, provider, transaction_uuid, amount, created_at) values
  ((select id from ids where name = 'ord'), 'esewa', 'cp-due', 25000, now() - interval '6 minutes'),
  ((select id from ids where name = 'ord'), 'esewa', 'cp-new', 25000, now() - interval '2 minutes'),
  ((select id from ids where name = 'ord'), 'khalti', 'cp-old', 25000, now() - interval '2 days');

-- Count the pg_net requests the job queues.
create temp table before_q as select count(*)::int n from net.http_request_queue;
select is(public.check_pending_payments(), 1, 'only the payment initiated 5+ minutes ago (under a day) is sent');
select is((select count(*)::int from net.http_request_queue) - (select n from before_q), 1, 'one pg_net request queued');
select ok((select convert_from(body, 'UTF8') from net.http_request_queue order by id desc limit 1)
            like '%' || (select id::text from public.payments where transaction_uuid = 'cp-due') || '%',
          'the request carries that payment id');

-- No Vault URL / secret: nothing is sent.
delete from vault.secrets where name = 'payment_verify_url';
select is(public.check_pending_payments(), 0, 'without the Vault URL nothing is sent');

select * from finish();
rollback;
