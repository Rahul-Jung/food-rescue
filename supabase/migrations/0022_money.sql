-- 0022_money (T7.1). Plan section 12 calls this 0020_money.
--   payments, refunds, ledger_entries, withdrawals (plan section 5), RLS
--   (section 8), vendor_balances view. Money is integer paisa.
--   UPDATE / DELETE are revoked on all four money tables for every role.
--   ledger_entries is insert-only, even for the table owner (trigger).
--   payments / refunds / withdrawals change status only inside the money
--   functions (payment-verify, issue-refund, payout RPCs), which set the
--   app.money_write flag; any other update or any delete is refused.

-- payments ---------------------------------------------------------------------------
create table public.payments (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete restrict,
  provider public.pay_provider not null,
  -- The gateway's own id: eSewa transaction_code / ref_id, Khalti transaction_id.
  provider_txn_id text check (char_length(provider_txn_id) <= 100),
  -- Our id sent to the gateway: eSewa transaction_uuid; Khalti purchase_order_id.
  transaction_uuid text not null check (transaction_uuid ~ '^[A-Za-z0-9-]{1,64}$'),
  -- Khalti's payment id, returned by initiate.
  pidx text check (char_length(pidx) <= 100),
  amount bigint not null check (amount > 0),
  status public.payment_status not null default 'initiated',
  raw_response jsonb,
  verified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index payments_provider_txn_key on public.payments (provider, provider_txn_id)
  where provider_txn_id is not null;
create unique index payments_transaction_uuid_key on public.payments (transaction_uuid);
create unique index payments_pidx_key on public.payments (pidx) where pidx is not null;
create index payments_order_idx on public.payments (order_id, created_at desc);
create index payments_initiated_idx on public.payments (created_at) where status = 'initiated';

-- refunds ----------------------------------------------------------------------------
create table public.refunds (
  id uuid primary key default gen_random_uuid(),
  payment_id uuid not null references public.payments (id) on delete restrict,
  order_id uuid not null references public.orders (id) on delete restrict,
  amount bigint not null check (amount > 0),
  reason text not null check (char_length(reason) between 1 and 500),
  status public.refund_status not null default 'requested',
  provider_ref text check (char_length(provider_ref) <= 100),
  requested_by uuid references public.profiles (id),
  done_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index refunds_payment_idx on public.refunds (payment_id);
create index refunds_order_idx on public.refunds (order_id);
create index refunds_open_idx on public.refunds (created_at) where status = 'requested';

-- ledger_entries ---------------------------------------------------------------------
create table public.ledger_entries (
  id bigserial primary key,
  vendor_id uuid not null references public.vendors (id) on delete restrict,
  order_id uuid references public.orders (id) on delete restrict,
  withdrawal_id uuid,
  type public.ledger_type not null,
  bucket public.ledger_bucket not null,
  amount bigint not null check (amount <> 0), -- signed
  memo text check (char_length(memo) <= 500),
  created_by uuid references public.profiles (id),
  created_at timestamptz not null default now()
);
create index ledger_entries_vendor_created_idx on public.ledger_entries (vendor_id, created_at);
create index ledger_entries_order_idx on public.ledger_entries (order_id) where order_id is not null;

-- withdrawals ------------------------------------------------------------------------
create table public.withdrawals (
  id uuid primary key default gen_random_uuid(),
  vendor_id uuid not null references public.vendors (id) on delete restrict,
  amount bigint not null check (amount > 0),
  method public.payout_method not null,
  account_snapshot jsonb not null, -- name, number, bank
  status public.withdrawal_status not null default 'requested',
  transfer_ref text check (char_length(transfer_ref) <= 100),
  reject_reason text check (char_length(reject_reason) <= 500),
  decided_by uuid references public.profiles (id),
  decided_at timestamptz,
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index withdrawals_one_open_key on public.withdrawals (vendor_id)
  where status in ('requested', 'approved');
create index withdrawals_vendor_idx on public.withdrawals (vendor_id, created_at desc);

alter table public.ledger_entries
  add constraint ledger_entries_withdrawal_fk
  foreign key (withdrawal_id) references public.withdrawals (id) on delete restrict;

-- Guards -----------------------------------------------------------------------------
-- ledger_entries: insert-only for everyone, the table owner included (BR12).
create function public.ledger_block_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'ledger_entries is insert-only' using errcode = '42501';
end;
$$;
create trigger ledger_no_update_delete
  before update or delete on public.ledger_entries
  for each row execute function public.ledger_block_change();
create trigger ledger_no_truncate
  before truncate on public.ledger_entries
  for each statement execute function public.ledger_block_change();
revoke execute on function public.ledger_block_change() from public, anon, authenticated;

-- payments, refunds, withdrawals: never deleted; updated only inside the money
-- functions (they set app.money_write for their transaction).
create function public.money_guard_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' or tg_op = 'TRUNCATE' then
    raise exception '% rows are never deleted', tg_table_name using errcode = '42501';
  end if;
  if coalesce(current_setting('app.money_write', true), '') <> 'on' then
    raise exception '% changes only through the money functions', tg_table_name
      using errcode = '42501';
  end if;
  new.updated_at := now();
  return new;
end;
$$;
revoke execute on function public.money_guard_change() from public, anon, authenticated;

create trigger payments_guard before update or delete on public.payments
  for each row execute function public.money_guard_change();
create trigger payments_no_truncate before truncate on public.payments
  for each statement execute function public.money_guard_change();
create trigger refunds_guard before update or delete on public.refunds
  for each row execute function public.money_guard_change();
create trigger refunds_no_truncate before truncate on public.refunds
  for each statement execute function public.money_guard_change();
create trigger withdrawals_guard before update or delete on public.withdrawals
  for each row execute function public.money_guard_change();
create trigger withdrawals_no_truncate before truncate on public.withdrawals
  for each statement execute function public.money_guard_change();

-- payments: the order, provider, our id and the amount never change.
create function public.payments_guard_fixed()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.order_id <> old.order_id or new.provider <> old.provider
     or new.transaction_uuid <> old.transaction_uuid or new.amount <> old.amount then
    raise exception 'payment order, provider, id and amount are fixed' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke execute on function public.payments_guard_fixed() from public, anon, authenticated;
create trigger payments_guard_fixed before update on public.payments
  for each row execute function public.payments_guard_fixed();

-- refunds: amount <= payment amount - earlier refunds (not failed ones).
create function public.refunds_check_amount()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_paid bigint;
  v_refunded bigint;
begin
  select amount into v_paid from public.payments where id = new.payment_id for update;
  select coalesce(sum(amount), 0) into v_refunded from public.refunds
   where payment_id = new.payment_id and status <> 'failed';
  if new.amount > v_paid - v_refunded then
    raise exception 'VALIDATION_FAILED' using errcode = '22023', detail = 'refund_amount';
  end if;
  return new;
end;
$$;
revoke execute on function public.refunds_check_amount() from public, anon, authenticated;
create trigger refunds_check_amount before insert on public.refunds
  for each row execute function public.refunds_check_amount();

-- withdrawals: amount >= min_withdrawal (BR10).
create function public.withdrawals_check_min()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.amount < (public.app_setting('min_withdrawal_paisa') #>> '{}')::bigint then
    raise exception 'BELOW_MIN_WITHDRAWAL' using errcode = '22023';
  end if;
  return new;
end;
$$;
revoke execute on function public.withdrawals_check_min() from public, anon, authenticated;
create trigger withdrawals_check_min before insert on public.withdrawals
  for each row execute function public.withdrawals_check_min();

-- Grants: no role may UPDATE or DELETE money rows; inserts come only from
-- the security definer money functions.
revoke all on public.payments, public.refunds, public.ledger_entries, public.withdrawals
  from anon, authenticated;
revoke update, delete, truncate
  on public.payments, public.refunds, public.ledger_entries, public.withdrawals
  from service_role;
grant select on public.payments, public.refunds, public.ledger_entries, public.withdrawals
  to authenticated;

-- RLS (section 8) ----------------------------------------------------------------------
alter table public.payments enable row level security;
alter table public.refunds enable row level security;
alter table public.ledger_entries enable row level security;
alter table public.withdrawals enable row level security;

-- Is this order the caller's own (customer)?
create function public.order_is_mine(p_order_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.jwt_is_active() and exists (
    select 1 from public.orders where id = p_order_id and customer_id = auth.uid()
  );
$$;
revoke execute on function public.order_is_mine(uuid) from public, anon;
grant execute on function public.order_is_mine(uuid) to authenticated, service_role;

create policy "payments: customer reads own"
  on public.payments for select to authenticated
  using (public.order_is_mine(order_id));
create policy "payments: admin reads all"
  on public.payments for select to authenticated
  using ((select public.jwt_is_admin()));

create policy "refunds: customer reads own"
  on public.refunds for select to authenticated
  using (public.order_is_mine(order_id));
create policy "refunds: admin reads all"
  on public.refunds for select to authenticated
  using ((select public.jwt_is_admin()));

create policy "ledger: vendor reads own"
  on public.ledger_entries for select to authenticated
  using (public.jwt_owns_vendor(vendor_id));
create policy "ledger: admin reads all"
  on public.ledger_entries for select to authenticated
  using ((select public.jwt_is_admin()));

create policy "withdrawals: vendor reads own"
  on public.withdrawals for select to authenticated
  using (public.jwt_owns_vendor(vendor_id));
create policy "withdrawals: admin reads all"
  on public.withdrawals for select to authenticated
  using ((select public.jwt_is_admin()));

-- vendor_balances (W1, admin): sum(amount) by vendor and bucket, one row per
-- vendor. Runs as the view owner, filtered to the caller's vendor or admin.
create view public.vendor_balances
with (security_barrier = true)
as
select l.vendor_id,
       coalesce(sum(l.amount) filter (where l.bucket = 'pending'), 0)::bigint as pending,
       coalesce(sum(l.amount) filter (where l.bucket = 'available'), 0)::bigint as available,
       coalesce(sum(l.amount) filter (where l.bucket = 'paid_out'), 0)::bigint as paid_out
from public.ledger_entries l
where public.jwt_owns_vendor(l.vendor_id) or public.jwt_is_admin()
group by l.vendor_id;

revoke all on public.vendor_balances from anon, authenticated;
grant select on public.vendor_balances to authenticated;
