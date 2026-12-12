-- PayOnDrop Pay-on-Delivery Escrow + Virtual Wallet Ledger Schema (Kopo Kopo K2 Connect V2)
-- Run this in your Supabase SQL Editor

create extension if not exists pgcrypto;

-- 1. User Profiles (sellers, buyers, admins)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text,
  shop_name text,
  business_name text,
  business_category text,
  business_description text,
  business_gallery jsonb not null default '[]'::jsonb,
  mpesa_phone text check (mpesa_phone is null or mpesa_phone ~ '^254[71][0-9]{8}$'),
  wallet_balance numeric(12, 2) not null default 0 check (wallet_balance >= 0),
  role text not null default 'user' check (role in ('user', 'admin')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 2. Platform Ledger (single row tracking 0.8% platform revenue)
create table if not exists public.platform_ledger (
  id integer primary key default 1 check (id = 1),
  platform_revenue_balance numeric(12, 2) not null default 0 check (platform_revenue_balance >= 0),
  updated_at timestamptz not null default now()
);

insert into public.platform_ledger (id, platform_revenue_balance)
values (1, 0)
on conflict (id) do nothing;

-- 3. Escrow Orders
create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  short_code text not null unique,
  seller_id uuid not null references auth.users(id) on delete cascade,
  buyer_id uuid references auth.users(id) on delete set null,
  buyer_phone text,
  buyer_email text,
  rider_phone text,
  item_name text not null,
  item_description text,
  item_images text[] not null default '{}',
  order_items jsonb not null default '[]'::jsonb,
  item_price numeric(12, 2) not null check (item_price > 0),
  delivery_fee numeric(12, 2) not null default 0 check (delivery_fee >= 0),
  platform_fee numeric(12, 2) not null default 0 check (platform_fee >= 0),
  gateway_fee numeric(12, 2) not null default 0 check (gateway_fee >= 0),
  fee_payer text not null default 'buyer' check (fee_payer in ('buyer', 'seller', 'split')),
  pin_hash text,
  pin_attempts integer not null default 0 check (pin_attempts >= 0),
  status text not null default 'link_sent' check (
    status in (
      'requested',
      'link_sent',
      'paid_held',
      'dispatched',
      'completed',
      'rejected',
      'replacement_pending',
      'not_received',
      'refunded',
      'expired'
    )
  ),
  kopo_kopo_ref text,
  payment_method text not null default 'mpesa' check (payment_method in ('mpesa', 'airtel_money', 'card')),
  payment_reference text,
  payment_currency text not null default 'KES',
  payment_amount numeric(12, 2),
  fx_rate numeric(12, 6),
  rejection_reason text,
  delivery_window_hours integer not null default 48 check (delivery_window_hours between 2 and 336),
  grace_period_hours integer not null default 12 check (grace_period_hours between 1 and 24),
  delivery_deadline_at timestamptz,
  grace_expires_at timestamptz,
  dispatched_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists orders_seller_id_idx on public.orders (seller_id, created_at desc);
create index if not exists orders_short_code_idx on public.orders (short_code);
create index if not exists orders_status_idx on public.orders (status);
create index if not exists idx_orders_dispatched_deadline on public.orders (delivery_deadline_at) where status = 'dispatched';
create index if not exists idx_orders_not_received_grace on public.orders (grace_expires_at) where status = 'not_received';
create index if not exists idx_orders_seller_status on public.orders (seller_id, status, created_at desc);

-- 4. Virtual Wallet Transactions Ledger
create table if not exists public.wallet_transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  order_id uuid references public.orders(id) on delete set null,
  type text not null check (
    type in (
      'escrow_release',
      'delivery_compensation',
      'refund',
      'refund_to_original_method',
      'withdrawal',
      'platform_fee',
      'admin_sweep'
    )
  ),
  amount numeric(12, 2) not null check (amount >= 0),
  status text not null default 'completed' check (status in ('completed', 'pending')),
  payout_channel text check (
    payout_channel is null or payout_channel in ('mpesa', 'airtel_money', 'card_bank')
  ),
  payout_destination text,
  idempotency_key text unique,
  created_at timestamptz not null default now()
);

create index if not exists wallet_transactions_user_idx on public.wallet_transactions (user_id, created_at desc);
create index if not exists wallet_transactions_order_idx on public.wallet_transactions (order_id);

-- 5. Order Events Audit Trail
create table if not exists public.order_events (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  event_type text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists order_events_order_id_idx on public.order_events (order_id, created_at desc);

-- 5b. Payment Webhooks Idempotency Log (prevents duplicate webhook retries)
create table if not exists public.payment_webhooks (
  id uuid primary key default gen_random_uuid(),
  idempotency_key text unique not null,
  provider text not null default 'kopokopo',
  event_type text not null,
  order_id uuid references public.orders(id) on delete set null,
  payload jsonb not null default '{}'::jsonb,
  processed_at timestamptz not null default now()
);

alter table public.payment_webhooks enable row level security;

-- Automatically keep updated_at fresh and stamp order lifecycle timestamps
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  if tg_table_name = 'orders' then
    if new.status = 'dispatched' and (old is null or old.status is distinct from 'dispatched') then
      new.dispatched_at = coalesce(new.dispatched_at, now());
      new.delivery_deadline_at = coalesce(
        new.delivery_deadline_at,
        new.dispatched_at + make_interval(hours => greatest(2, coalesce(new.delivery_window_hours, 48)))
      );
    end if;
    if new.status = 'completed' and (old is null or old.status is distinct from 'completed') then
      new.completed_at = coalesce(new.completed_at, now());
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_profiles_updated_at on public.profiles;
create trigger trg_profiles_updated_at
before update on public.profiles
for each row execute function public.set_updated_at();

drop trigger if exists trg_platform_ledger_updated_at on public.platform_ledger;
create trigger trg_platform_ledger_updated_at
before update on public.platform_ledger
for each row execute function public.set_updated_at();

drop trigger if exists trg_orders_updated_at on public.orders;
create trigger trg_orders_updated_at
before update on public.orders
for each row execute function public.set_updated_at();

-- Auto-create profile row when a new auth.users record is created
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, full_name, mpesa_phone)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name'),
    case
      when (new.raw_user_meta_data->>'phone') ~ '^254[71][0-9]{8}$'
        then new.raw_user_meta_data->>'phone'
      else null
    end
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
after insert on auth.users
for each row execute function public.handle_new_user();

-- Row Level Security
alter table public.profiles enable row level security;
alter table public.platform_ledger enable row level security;
alter table public.orders enable row level security;
alter table public.wallet_transactions enable row level security;
alter table public.order_events enable row level security;

-- Helper to check admin role
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'admin'
  );
$$;

-- Profiles RLS
drop policy if exists "Users can view own profile or admin" on public.profiles;
create policy "Users can view own profile or admin"
  on public.profiles for select to authenticated
  using (auth.uid() = id or public.is_admin());

drop policy if exists "Users can insert own profile" on public.profiles;
create policy "Users can insert own profile"
  on public.profiles for insert to authenticated
  with check (auth.uid() = id);

drop policy if exists "Users can update own profile" on public.profiles;
create policy "Users can update own profile"
  on public.profiles for update to authenticated
  using (auth.uid() = id)
  with check (auth.uid() = id);

-- Platform Ledger RLS (admins only)
drop policy if exists "Admins can view platform ledger" on public.platform_ledger;
create policy "Admins can view platform ledger"
  on public.platform_ledger for select to authenticated
  using (public.is_admin());

-- Orders RLS
drop policy if exists "Orders are viewable for checkout and dashboard" on public.orders;
create policy "Orders are viewable for checkout and dashboard"
  on public.orders for select to anon, authenticated
  using (true);

drop policy if exists "Sellers can create their own orders" on public.orders;
create policy "Sellers can create their own orders"
  on public.orders for insert to authenticated
  with check (auth.uid() = seller_id);

drop policy if exists "Sellers can update their own orders" on public.orders;
create policy "Sellers can update their own orders"
  on public.orders for update to authenticated
  using (auth.uid() = seller_id or public.is_admin())
  with check (auth.uid() = seller_id or public.is_admin());

-- Wallet Transactions RLS
drop policy if exists "Users can view own wallet transactions or admin" on public.wallet_transactions;
create policy "Users can view own wallet transactions or admin"
  on public.wallet_transactions for select to authenticated
  using (auth.uid() = user_id or public.is_admin());

-- Order Events RLS
drop policy if exists "Order events are viewable for orders" on public.order_events;
create policy "Order events are viewable for orders"
  on public.order_events for select to anon, authenticated
  using (true);

-- Controlled RPC: Buyer Kopo Kopo STK Push payment (requested/link_sent -> paid_held)
create or replace function public.pay_order(
  p_short_code text,
  p_buyer_phone text,
  p_pin_hash text,
  p_kopo_kopo_ref text default null,
  p_gateway_fee numeric default 0,
  p_payment_method text default 'mpesa',
  p_payment_reference text default null,
  p_payment_currency text default 'KES',
  p_payment_amount numeric default null,
  p_fx_rate numeric default 1
)
returns public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders;
  v_method text := case
    when p_payment_method in ('mpesa', 'airtel_money', 'card') then p_payment_method
    else 'mpesa'
  end;
  v_currency text := upper(coalesce(nullif(trim(p_payment_currency), ''), 'KES'));
begin
  if p_buyer_phone !~ '^254[71][0-9]{8}$' then
    raise exception 'Invalid Kenyan phone number. Expected format 2547XXXXXXXX or 2541XXXXXXXX.';
  end if;

  update public.orders
  set
    status = 'paid_held',
    buyer_phone = p_buyer_phone,
    pin_hash = p_pin_hash,
    pin_attempts = 0,
    kopo_kopo_ref = coalesce(p_kopo_kopo_ref, kopo_kopo_ref),
    payment_method = v_method,
    payment_reference = coalesce(p_payment_reference, p_kopo_kopo_ref, payment_reference),
    payment_currency = v_currency,
    payment_amount = coalesce(p_payment_amount, payment_amount),
    fx_rate = coalesce(p_fx_rate, fx_rate, 1),
    gateway_fee = greatest(0, coalesce(p_gateway_fee, 0))
  where short_code = p_short_code
    and status in ('requested', 'link_sent')
  returning * into v_order;

  if not found then
    raise exception 'Order not found or already paid.';
  end if;

  insert into public.order_events (order_id, event_type, metadata)
  values (
    v_order.id,
    'stk_paid',
    jsonb_build_object(
      'short_code', p_short_code,
      'buyer_phone', p_buyer_phone,
      'kopo_kopo_ref', v_order.kopo_kopo_ref
    )
  );

  return v_order;
end;
$$;

-- Controlled RPC: Record failed rider PIN attempt (max 3)
create or replace function public.record_failed_pin_attempt(p_short_code text, p_rider_phone text)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders;
begin
  update public.orders
  set pin_attempts = pin_attempts + 1
  where short_code = p_short_code
    and status in ('dispatched', 'not_received')
  returning * into v_order;

  if not found then
    raise exception 'Order not found or not in dispatched state.';
  end if;

  insert into public.order_events (order_id, event_type, metadata)
  values (
    v_order.id,
    'pin_verification_failed',
    jsonb_build_object('rider_phone', p_rider_phone, 'attempts', v_order.pin_attempts)
  );

  return v_order.pin_attempts;
end;
$$;

-- Controlled RPC: Complete order with rider PIN & credit virtual wallet + platform ledger
create or replace function public.complete_order_with_pin(p_short_code text, p_rider_phone text)
returns public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders;
  v_seller_credit numeric(12, 2);
  v_seller_fee numeric(12, 2);
begin
  select *
  into v_order
  from public.orders
  where short_code = p_short_code
  for update;

  if not found
     or v_order.status not in ('dispatched', 'not_received')
     or (v_order.status = 'not_received' and v_order.grace_expires_at is not null and v_order.grace_expires_at <= now())
     or v_order.pin_attempts >= 3 then
    raise exception 'Order not found, not dispatched, or max PIN attempts exceeded.';
  end if;

  update public.orders
  set
    status = 'completed',
    completed_at = now(),
    pin_hash = null,
    rider_phone = coalesce(rider_phone, p_rider_phone),
    pin_attempts = pin_attempts + 1
  where id = v_order.id
  returning * into v_order;

  v_seller_credit := greatest(0, v_order.item_price + v_order.delivery_fee);

  update public.profiles
  set wallet_balance = wallet_balance + v_seller_credit
  where id = v_order.seller_id;

  insert into public.wallet_transactions (user_id, order_id, type, amount, status, idempotency_key)
  values (v_order.seller_id, v_order.id, 'escrow_release', v_seller_credit, 'completed', 'escrow_release:' || v_order.id::text)
  on conflict (idempotency_key) do nothing;

  if v_order.platform_fee > 0 then
    update public.platform_ledger
    set platform_revenue_balance = platform_revenue_balance + v_order.platform_fee
    where id = 1;

    insert into public.wallet_transactions (user_id, order_id, type, amount, status, idempotency_key)
    values (null, v_order.id, 'platform_fee', v_order.platform_fee, 'completed', 'platform_fee:' || v_order.id::text)
    on conflict (idempotency_key) do nothing;
  end if;

  insert into public.order_events (order_id, event_type, metadata)
  values (
    v_order.id,
    'pin_verified',
    jsonb_build_object(
      'short_code', p_short_code,
      'rider_phone', p_rider_phone,
      'seller_credit', v_seller_credit
    )
  );

  return v_order;
end;
$$;

create or replace function public.complete_order_escrow(p_short_code text, p_rider_phone text default null)
returns public.orders
language sql
security definer
set search_path = public
as $$
  select public.complete_order_with_pin(p_short_code, p_rider_phone);
$$;

-- Controlled RPC: Buyer rejects item at gate (dispatched -> rejected, buyer gets item_price, seller gets delivery_fee, platform_fee = 0)
create or replace function public.reject_order_at_gate(
  p_short_code text,
  p_buyer_user_id uuid default null,
  p_rejection_reason text default null
)
returns public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders;
  v_buyer_id uuid;
  v_reason text;
begin
  v_reason := trim(coalesce(p_rejection_reason, ''));
  if length(v_reason) < 3 then
    raise exception 'A reason for rejection (at least 3 characters) is required before refunding.';
  end if;

  select *
  into v_order
  from public.orders
  where short_code = p_short_code
  for update;

  if not found or v_order.status not in ('paid_held', 'dispatched') then
    raise exception 'Order not found or cannot be rejected in its current state.';
  end if;

  update public.orders
  set
    status = 'rejected',
    pin_hash = null,
    rejection_reason = v_reason
  where id = v_order.id
  returning * into v_order;

  if v_order.platform_fee > 0 then
    update public.platform_ledger
    set platform_revenue_balance = platform_revenue_balance + v_order.platform_fee
    where id = 1;

    insert into public.wallet_transactions (user_id, order_id, type, amount, status, idempotency_key)
    values (null, v_order.id, 'platform_fee', v_order.platform_fee, 'completed', 'platform_fee:' || v_order.id::text)
    on conflict (idempotency_key) do nothing;
  end if;

  if v_order.delivery_fee > 0 then
    update public.profiles
    set wallet_balance = wallet_balance + v_order.delivery_fee
    where id = v_order.seller_id;

    insert into public.wallet_transactions (user_id, order_id, type, amount, status, idempotency_key)
    values (v_order.seller_id, v_order.id, 'delivery_compensation', v_order.delivery_fee, 'completed', 'delivery_compensation:' || v_order.id::text)
    on conflict (idempotency_key) do nothing;
  end if;

  v_buyer_id := coalesce(
    p_buyer_user_id,
    v_order.buyer_id,
    (select id from public.profiles where mpesa_phone = v_order.buyer_phone limit 1)
  );

  if v_order.item_price > 0 then
    insert into public.wallet_transactions (
      user_id,
      order_id,
      type,
      amount,
      status,
      payout_channel,
      payout_destination,
      idempotency_key
    )
    values (
      v_buyer_id,
      v_order.id,
      'refund_to_original_method',
      v_order.item_price,
      'completed',
      case
        when v_order.payment_method = 'card' then 'card_bank'
        when v_order.payment_method = 'airtel_money' then 'airtel_money'
        else 'mpesa'
      end,
      coalesce(v_order.payment_reference, v_order.buyer_phone),
      'refund_to_original_method:' || v_order.id::text
    )
    on conflict (idempotency_key) do nothing;
  end if;

  insert into public.order_events (order_id, event_type, metadata)
  values (
    v_order.id,
    'rejected_at_gate',
    jsonb_build_object(
      'short_code', p_short_code,
      'buyer_id', v_buyer_id,
      'rejection_reason', v_reason,
      'delivery_compensation', v_order.delivery_fee,
      'refund_amount', v_order.item_price,
      'payment_method', v_order.payment_method,
      'payment_reference', v_order.payment_reference
    )
  );

  return v_order;
end;
$$;

create or replace function public.reject_order_escrow(
  p_short_code text,
  p_buyer_user_id uuid default null,
  p_rejection_reason text default null
)
returns public.orders
language sql
security definer
set search_path = public
as $$
  select public.reject_order_at_gate(p_short_code, p_buyer_user_id, p_rejection_reason);
$$;

-- Controlled RPC: On-demand wallet withdrawal request (min KES 100) with FOR UPDATE row lock
create or replace function public.withdraw_seller_wallet(
  p_amount numeric,
  p_idempotency_key text default null
)
returns public.wallet_transactions
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_balance numeric(12, 2);
  v_tx public.wallet_transactions;
begin
  if v_user_id is null then
    raise exception 'Authentication required.';
  end if;

  if p_amount < 100 then
    raise exception 'Minimum withdrawal amount is KES 100.';
  end if;

  if p_idempotency_key is not null then
    select * into v_tx
    from public.wallet_transactions
    where idempotency_key = p_idempotency_key
      and user_id = v_user_id;
    if found then
      return v_tx;
    end if;
  end if;

  select wallet_balance
  into v_balance
  from public.profiles
  where id = v_user_id
  for update;

  if not found or v_balance < p_amount then
    raise exception 'Insufficient wallet balance.';
  end if;

  update public.profiles
  set wallet_balance = wallet_balance - p_amount
  where id = v_user_id;

  insert into public.wallet_transactions (user_id, order_id, type, amount, status, idempotency_key)
  values (v_user_id, null, 'withdrawal', p_amount, 'completed', p_idempotency_key)
  returning * into v_tx;

  return v_tx;
end;
$$;

create or replace function public.request_wallet_withdrawal(p_amount numeric)
returns public.wallet_transactions
language sql
security definer
set search_path = public
as $$
  select public.withdraw_seller_wallet(p_amount, null);
$$;

-- Controlled RPC: Admin sweeps platform_revenue_balance with KES 0 transfer fee
create or replace function public.admin_sweep_platform_revenue(p_amount numeric default null)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_balance numeric(12, 2);
  v_sweep numeric(12, 2);
begin
  if v_user_id is null or not public.is_admin() then
    raise exception 'Admin access required.';
  end if;

  select platform_revenue_balance into v_balance
  from public.platform_ledger
  where id = 1
  for update;

  v_sweep := coalesce(p_amount, v_balance);
  if v_sweep <= 0 or v_sweep > v_balance then
    raise exception 'Invalid sweep amount or insufficient platform revenue balance.';
  end if;

  update public.platform_ledger
  set platform_revenue_balance = platform_revenue_balance - v_sweep
  where id = 1;

  insert into public.wallet_transactions (user_id, order_id, type, amount, status)
  values (v_user_id, null, 'admin_sweep', v_sweep, 'completed');

  return v_sweep;
end;
$$;

-- Controlled RPC: Log order event
create or replace function public.log_order_event(
  p_order_id uuid,
  p_event_type text,
  p_metadata jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.order_events (order_id, event_type, metadata)
  values (p_order_id, p_event_type, coalesce(p_metadata, '{}'::jsonb));
end;
$$;

-- Controlled RPC: Buyer reports item not received (dispatched -> not_received with 12h grace window)
create or replace function public.report_order_not_received(p_short_code text)
returns public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders;
begin
  update public.orders
  set
    status = 'not_received',
    grace_expires_at = now() + make_interval(hours => greatest(1, coalesce(grace_period_hours, 12)))
  where short_code = p_short_code
    and status in ('paid_held', 'dispatched')
  returning * into v_order;

  if not found then
    raise exception 'Order not found or cannot report non-delivery in its current state.';
  end if;

  insert into public.order_events (order_id, event_type, metadata)
  values (
    v_order.id,
    'not_received_reported',
    jsonb_build_object(
      'short_code', p_short_code,
      'grace_expires_at', v_order.grace_expires_at
    )
  );

  return v_order;
end;
$$;

-- Controlled RPC: Hourly auto-release for stale dispatched orders (24-48h with no rejection)
create or replace function public.auto_release_stale_orders(p_hours integer default 24)
returns setof public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders;
  v_seller_credit numeric(12, 2);
begin
  for v_order in
    select o.*
    from public.orders o
    where o.status = 'dispatched'
      and coalesce(
        o.delivery_deadline_at,
        coalesce(o.dispatched_at, o.updated_at) + make_interval(hours => greatest(2, coalesce(o.delivery_window_hours, p_hours, 48)))
      ) <= now()
      and not exists (
        select 1
        from public.order_events e
        where e.order_id = o.id
          and e.event_type in ('dispute_opened', 'item_disputed', 'rejected_at_gate')
      )
    for update of o skip locked
  loop
    update public.orders
    set
      status = 'completed',
      completed_at = now(),
      pin_hash = null
    where id = v_order.id
    returning * into v_order;

    v_seller_credit := greatest(0, v_order.item_price + v_order.delivery_fee);

    update public.profiles
    set wallet_balance = wallet_balance + v_seller_credit
    where id = v_order.seller_id;

    insert into public.wallet_transactions (user_id, order_id, type, amount, status, idempotency_key)
    values (v_order.seller_id, v_order.id, 'escrow_release', v_seller_credit, 'completed', 'escrow_release:' || v_order.id::text)
    on conflict (idempotency_key) do nothing;

    if v_order.platform_fee > 0 then
      update public.platform_ledger
      set platform_revenue_balance = platform_revenue_balance + v_order.platform_fee
      where id = 1;

      insert into public.wallet_transactions (user_id, order_id, type, amount, status, idempotency_key)
      values (null, v_order.id, 'platform_fee', v_order.platform_fee, 'completed', 'platform_fee:' || v_order.id::text)
      on conflict (idempotency_key) do nothing;
    end if;

    insert into public.order_events (order_id, event_type, metadata)
    values (
      v_order.id,
      'auto_released',
      jsonb_build_object(
        'hours_threshold', p_hours,
        'short_code', v_order.short_code,
        'seller_credit', v_seller_credit
      )
    );

    return next v_order;
  end loop;

  return;
end;
$$;

-- Controlled RPC: Buyer rejects delivery and requests a replacement item (keeps item_price in escrow on same order)
create or replace function public.request_replacement_on_delivery(
  p_short_code text,
  p_rejection_reason text default null
)
returns public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders;
  v_reason text;
begin
  v_reason := trim(coalesce(p_rejection_reason, ''));
  if length(v_reason) < 3 then
    raise exception 'A reason for rejection (at least 3 characters) is required.';
  end if;

  update public.orders
  set
    status = 'replacement_pending',
    pin_hash = null,
    rejection_reason = v_reason
  where short_code = p_short_code
    and status in ('paid_held', 'dispatched')
  returning * into v_order;

  if not found then
    raise exception 'Order not found or cannot request replacement in its current state.';
  end if;

  if v_order.delivery_fee > 0 then
    update public.profiles
    set wallet_balance = wallet_balance + v_order.delivery_fee
    where id = v_order.seller_id;

    insert into public.wallet_transactions (user_id, order_id, type, amount, status)
    values (v_order.seller_id, v_order.id, 'delivery_compensation', v_order.delivery_fee, 'completed');
  end if;

  insert into public.order_events (order_id, event_type, metadata)
  values (
    v_order.id,
    'replacement_requested',
    jsonb_build_object(
      'short_code', p_short_code,
      'rejection_reason', v_reason,
      'delivery_compensation', v_order.delivery_fee,
      'held_item_price', v_order.item_price
    )
  );

  return v_order;
end;
$$;

-- Controlled RPC: Buyer pays replacement delivery fee to reactivate the same order
create or replace function public.pay_replacement_delivery(
  p_short_code text,
  p_buyer_phone text,
  p_pin_hash text,
  p_payment_method text default 'mpesa',
  p_payment_reference text default null,
  p_gateway_fee numeric default 0,
  p_payment_currency text default 'KES',
  p_payment_amount numeric default null,
  p_fx_rate numeric default 1
)
returns public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders;
  v_method text := case
    when p_payment_method in ('mpesa', 'airtel_money', 'card') then p_payment_method
    else 'mpesa'
  end;
  v_currency text := upper(coalesce(nullif(trim(p_payment_currency), ''), 'KES'));
begin
  if p_buyer_phone !~ '^254[71][0-9]{8}$' then
    raise exception 'Invalid Kenyan phone number. Expected format 2547XXXXXXXX or 2541XXXXXXXX.';
  end if;

  update public.orders
  set
    status = 'paid_held',
    buyer_phone = p_buyer_phone,
    pin_hash = p_pin_hash,
    pin_attempts = 0,
    dispatched_at = null,
    kopo_kopo_ref = coalesce(p_payment_reference, kopo_kopo_ref),
    payment_method = v_method,
    payment_reference = coalesce(p_payment_reference, payment_reference),
    payment_currency = v_currency,
    payment_amount = coalesce(p_payment_amount, payment_amount),
    fx_rate = coalesce(p_fx_rate, fx_rate, 1),
    gateway_fee = gateway_fee + greatest(0, coalesce(p_gateway_fee, 0))
  where short_code = p_short_code
    and status = 'replacement_pending'
  returning * into v_order;

  if not found then
    raise exception 'Order not found or not awaiting replacement delivery fee.';
  end if;

  insert into public.order_events (order_id, event_type, metadata)
  values (
    v_order.id,
    'replacement_delivery_paid',
    jsonb_build_object(
      'short_code', p_short_code,
      'buyer_phone', p_buyer_phone,
      'payment_method', v_order.payment_method,
      'payment_reference', v_order.payment_reference,
      'delivery_fee', v_order.delivery_fee
    )
  );

  return v_order;
end;
$$;

grant execute on function public.pay_order(text, text, text, text, numeric, text, text, text, numeric, numeric) to anon, authenticated;
grant execute on function public.record_failed_pin_attempt(text, text) to anon, authenticated;
grant execute on function public.complete_order_with_pin(text, text) to anon, authenticated;
grant execute on function public.reject_order_at_gate(text, uuid, text) to anon, authenticated;
grant execute on function public.request_replacement_on_delivery(text, text) to anon, authenticated;
grant execute on function public.pay_replacement_delivery(text, text, text, text, text, numeric, text, numeric, numeric) to anon, authenticated;
grant execute on function public.request_wallet_withdrawal(numeric) to authenticated;
grant execute on function public.admin_sweep_platform_revenue(numeric) to authenticated;
grant execute on function public.auto_release_stale_orders(integer) to anon, authenticated;
grant execute on function public.report_order_not_received(text) to anon, authenticated;
grant execute on function public.log_order_event(uuid, text, jsonb) to anon, authenticated;

-- Supabase Storage bucket for item-images
insert into storage.buckets (id, name, public)
values ('item-images', 'item-images', true)
on conflict (id) do nothing;

drop policy if exists "Public can view item images" on storage.objects;
create policy "Public can view item images"
  on storage.objects for select to anon, authenticated
  using (bucket_id = 'item-images');

drop policy if exists "Authenticated users can upload item images" on storage.objects;
create policy "Authenticated users can upload item images"
  on storage.objects for insert to authenticated
  with check (bucket_id = 'item-images');

-- Enable Supabase Realtime for orders and profiles
alter publication supabase_realtime add table public.orders;2
alter publication supabase_realtime add table public.profiles;
