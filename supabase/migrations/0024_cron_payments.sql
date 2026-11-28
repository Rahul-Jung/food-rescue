-- 0024_cron_payments (T7.5). Plan section 12 calls this 0021_cron_payments.
--   check-pending-payments, every 2 minutes: for each payment still
--   "initiated" more than 5 minutes after it started (and less than a day
--   old), POST { payment_id } to payment-verify (pg_net). So a payment whose
--   redirect never came back (app killed, browser closed) still ends Paid
--   within 2 to 7 minutes.
--   The late-money rule lives in settle_payment (0023): money confirmed after
--   the hold expired is honoured if the units are still free, otherwise the
--   payment gets a full refund request.
-- The URL and shared secret live in Supabase Vault (payment_verify_url,
-- payment_verify_secret), set per environment, like send-push (0011).
-- Without them nothing is sent.

create function public.check_pending_payments()
returns int
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_url text;
  v_secret text;
  r record;
  n int := 0;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'payment_verify_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'payment_verify_secret';
  if coalesce(v_url, '') = '' or coalesce(v_secret, '') = '' then
    return 0;
  end if;
  for r in
    select id from public.payments
     where status = 'initiated'
       and created_at <= now() - interval '5 minutes'
       and created_at > now() - interval '1 day'
     order by created_at
     limit 200
  loop
    perform net.http_post(
      url := v_url,
      body := jsonb_build_object('payment_id', r.id),
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-webhook-secret', v_secret
      ),
      timeout_milliseconds := 15000
    );
    n := n + 1;
  end loop;
  return n;
end;
$$;
revoke execute on function public.check_pending_payments() from public, anon, authenticated;
grant execute on function public.check_pending_payments() to service_role;

select cron.schedule('check-pending-payments', '*/2 * * * *', $$select public.check_pending_payments()$$);
