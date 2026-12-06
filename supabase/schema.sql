-- PayOnDrop Pay-on-Delivery Escrow Schema
-- Run this in your Supabase SQL Editor

create extension if not exists pgcrypto;

-- Seller profiles (auto-created on first login / dashboard visit)
create table if not exists public.sellers (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  phone text,
  created_at timestamptz not null default now()
);

alter table public.sellers enable row level security;

drop policy if exists "Sellers can view own profile" on public.sellers;
create policy "Sellers can view own profile"
  on public.sellers for select to authenticated
  using (auth.uid() = id);

drop policy if exists "Sellers can create own profile" on public.sellers;
create policy "Sellers can create own profile"
  on public.sellers for insert to authenticated
  with check (auth.uid() = id);

drop policy if exists "Sellers can update own profile" on public.sellers;
create policy "Sellers can update own profile"
  on public.sellers for update to authenticated
  using (auth.uid() = id) with check (auth.uid() = id);

create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  short_code text not null unique,
  seller_id uuid not null references auth.users(id) on delete cascade,
  item_name text not null,
  price_kes integer not null check (price_kes > 0),
  delivery_fee_kes integer not null default 0 check (delivery_fee_kes >= 0),
  fee_payer text not null check (fee_payer in ('buyer', 'seller', 'split')),
  payondrop_fee_kes integer not null check (payondrop_fee_kes >= 0),
  buyer_total_kes integer not null check (buyer_total_kes > 0),
  seller_payout_kes integer not null check (seller_payout_kes >= 0),
  status text not null default 'created' check (status in ('created', 'paid_held', 'dispatched', 'completed', 'rejected', 'disputed', 'refunded')),
  buyer_phone text,
  rider_phone text,
  release_pin text,
  pin_hash text,
  pin_attempts integer not null default 0 check (pin_attempts >= 0),
  dispute_photo_url text,
  dispute_reason text,
  dispatched_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists orders_seller_id_idx on public.orders (seller_id, created_at desc);
create index if not exists orders_short_code_idx on public.orders (short_code);

-- Automatically keep updated_at fresh and stamp dispatched_at on dispatch
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  if new.status = 'dispatched' and (old is null or old.status is distinct from 'dispatched') then
    new.dispatched_at = coalesce(new.dispatched_at, now());
  end if;
  if new.status = 'completed' and (old is null or old.status is distinct from 'completed') then
    new.completed_at = coalesce(new.completed_at, now());
  end if;
  return new;
end;
$$;

drop trigger if exists trg_orders_updated_at on public.orders;
create trigger trg_orders_updated_at
before update on public.orders
for each row
execute function public.set_updated_at();

-- Enable Row Level Security
alter table public.orders enable row level security;

-- Public read access for escrow checkout links (/p/[short_code]) and realtime
drop policy if exists "Orders are viewable for checkout and dashboard" on public.orders;
create policy "Orders are viewable for checkout and dashboard"
  on public.orders
  for select
  to anon, authenticated
  using (true);

-- Authenticated sellers can create their own orders
drop policy if exists "Sellers can create their own orders" on public.orders;
create policy "Sellers can create their own orders"
  on public.orders
  for insert
  to authenticated
  with check (auth.uid() = seller_id);

-- Authenticated sellers can update their own orders (e.g., dispatch rider)
drop policy if exists "Sellers can update their own orders" on public.orders;
create policy "Sellers can update their own orders"
  on public.orders
  for update
  to authenticated
  using (auth.uid() = seller_id)
  with check (auth.uid() = seller_id);

-- Order audit trail for PIN verification attempts and payout events
create table if not exists public.order_events (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  event_type text not null,
  actor_role text not null,
  actor_phone text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists order_events_order_id_idx on public.order_events (order_id, created_at desc);

alter table public.order_events enable row level security;

drop policy if exists "Order events are viewable for orders" on public.order_events;
create policy "Order events are viewable for orders"
  on public.order_events
  for select
  to anon, authenticated
  using (true);

-- Failed/queued IntaSend webhooks and payout attempts for /admin Platform Ledger
create table if not exists public.payout_logs (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  kind text not null check (kind in ('payout', 'webhook', 'refund')),
  status text not null check (status in ('queued', 'succeeded', 'failed')),
  amount_kes integer not null default 0,
  provider_ref text,
  error_message text,
  attempts integer not null default 1 check (attempts >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists payout_logs_status_idx on public.payout_logs (status, created_at desc);

drop trigger if exists trg_payout_logs_updated_at on public.payout_logs;
create trigger trg_payout_logs_updated_at
before update on public.payout_logs
for each row
execute function public.set_updated_at();

alter table public.payout_logs enable row level security;

drop policy if exists "Payout logs are viewable by authenticated users" on public.payout_logs;
create policy "Payout logs are viewable by authenticated users"
  on public.payout_logs
  for select
  to authenticated
  using (true);

-- Controlled RPC for buyer payment (created -> paid_held)
create or replace function public.pay_order(
  p_short_code text,
  p_buyer_phone text,
  p_pin_hash text default null
)
returns public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders;
  v_pin text;
  v_hash text;
begin
  if p_buyer_phone !~ '^254[71][0-9]{8}$' then
    raise exception 'Invalid Kenyan phone number. Expected format 2547XXXXXXXX or 2541XXXXXXXX.';
  end if;

  if p_pin_hash is not null and length(trim(p_pin_hash)) = 64 then
    v_pin := null;
    v_hash := trim(p_pin_hash);
  else
    v_pin := lpad((floor(random() * 9000 + 1000))::int::text, 4, '0');
    v_hash := encode(digest(v_pin, 'sha256'), 'hex');
  end if;

  update public.orders
  set
    status = 'paid_held',
    buyer_phone = p_buyer_phone,
    release_pin = coalesce(v_pin, release_pin),
    pin_hash = v_hash,
    pin_attempts = 0
  where short_code = p_short_code
    and status = 'created'
  returning * into v_order;

  if not found then
    raise exception 'Order not found or already paid.';
  end if;

  insert into public.order_events (order_id, event_type, actor_role, actor_phone, metadata)
  values (v_order.id, 'stk_paid', 'buyer', p_buyer_phone, jsonb_build_object('short_code', p_short_code));

  return v_order;
end;
$$;

-- Controlled RPC for buyer delivery confirmation (dispatched -> completed)
create or replace function public.confirm_order_delivery(p_short_code text)
returns public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders;
begin
  update public.orders
  set status = 'completed'
  where short_code = p_short_code
    and status = 'dispatched'
  returning * into v_order;

  if not found then
    raise exception 'Order not found or not yet dispatched.';
  end if;

  return v_order;
end;
$$;

-- Controlled RPC for buyer rejecting item at gate (paid_held/dispatched -> rejected)
create or replace function public.reject_order_at_gate(p_short_code text)
returns public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders;
begin
  update public.orders
  set status = 'rejected'
  where short_code = p_short_code
    and status in ('paid_held', 'dispatched')
  returning * into v_order;

  if not found then
    raise exception 'Order not found or cannot be rejected in its current state.';
  end if;

  insert into public.order_events (order_id, event_type, actor_role, actor_phone, metadata)
  values (
    v_order.id,
    'rejected_at_gate',
    'buyer',
    v_order.buyer_phone,
    jsonb_build_object('short_code', p_short_code)
  );

  return v_order;
end;
$$;

-- Controlled RPC to record a failed rider PIN verification attempt (max 3)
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
    and status = 'dispatched'
  returning * into v_order;

  if not found then
    raise exception 'Order not found or not in dispatched state.';
  end if;

  insert into public.order_events (order_id, event_type, actor_role, actor_phone, metadata)
  values (
    v_order.id,
    'pin_verification_failed',
    'rider',
    p_rider_phone,
    jsonb_build_object('attempts', v_order.pin_attempts)
  );

  return v_order.pin_attempts;
end;
$$;

-- Controlled RPC to complete an order after rider PIN verification
create or replace function public.complete_order_with_pin(p_short_code text, p_rider_phone text)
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
    status = 'completed',
    completed_at = now(),
    rider_phone = coalesce(rider_phone, p_rider_phone),
    pin_attempts = pin_attempts + 1
  where short_code = p_short_code
    and status = 'dispatched'
    and pin_attempts < 3
  returning * into v_order;

  if not found then
    raise exception 'Order not found, not dispatched, or max PIN attempts exceeded.';
  end if;

  insert into public.order_events (order_id, event_type, actor_role, actor_phone, metadata)
  values (
    v_order.id,
    'pin_verified',
    'rider',
    p_rider_phone,
    jsonb_build_object('short_code', p_short_code)
  );

  return v_order;
end;
$$;

-- Controlled RPC to append an order event (e.g. split payout placeholder trigger)
create or replace function public.log_order_event(
  p_order_id uuid,
  p_event_type text,
  p_actor_role text,
  p_actor_phone text,
  p_metadata jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.order_events (order_id, event_type, actor_role, actor_phone, metadata)
  values (p_order_id, p_event_type, p_actor_role, p_actor_phone, coalesce(p_metadata, '{}'::jsonb));
end;
$$;

-- Controlled RPC for admin dispute resolution (disputed/rejected -> completed or refunded)
create or replace function public.admin_resolve_dispute(p_order_id uuid, p_resolution text)
returns public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders;
  v_next_status text;
  v_event_type text;
begin
  if p_resolution = 'release_seller' then
    v_next_status := 'completed';
    v_event_type := 'admin_released_to_seller';
  elsif p_resolution = 'refund_buyer' then
    v_next_status := 'refunded';
    v_event_type := 'admin_refunded_buyer';
  else
    raise exception 'Invalid resolution. Expected release_seller or refund_buyer.';
  end if;

  update public.orders
  set status = v_next_status
  where id = p_order_id
    and status in ('disputed', 'rejected')
  returning * into v_order;

  if not found then
    raise exception 'Order not found or not in disputed/rejected state.';
  end if;

  insert into public.order_events (order_id, event_type, actor_role, metadata)
  values (
    v_order.id,
    v_event_type,
    'admin',
    jsonb_build_object('resolution', p_resolution)
  );

  return v_order;
end;
$$;

-- Controlled RPC for manual retry of a failed IntaSend webhook or payout
create or replace function public.admin_retry_payout(p_payout_id uuid)
returns public.payout_logs
language plpgsql
security definer
set search_path = public
as $$
declare
  v_log public.payout_logs;
begin
  update public.payout_logs
  set
    status = 'succeeded',
    attempts = attempts + 1,
    error_message = null,
    provider_ref = coalesce(provider_ref, 'RETRY-' || upper(substr(replace(p_payout_id::text, '-', ''), 1, 8)))
  where id = p_payout_id
    and status = 'failed'
  returning * into v_log;

  if not found then
    raise exception 'Failed payout/webhook log not found.';
  end if;

  insert into public.order_events (order_id, event_type, actor_role, metadata)
  values (
    v_log.order_id,
    'admin_retried_payout',
    'admin',
    jsonb_build_object('payout_id', v_log.id, 'kind', v_log.kind, 'attempts', v_log.attempts)
  );

  return v_log;
end;
$$;

-- Controlled RPC for hourly auto-release cron (dispatched > p_hours with no dispute -> completed)
create or replace function public.auto_release_stale_orders(p_hours integer default 24)
returns setof public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders;
begin
  for v_order in
    select o.*
    from public.orders o
    where o.status = 'dispatched'
      and coalesce(o.dispatched_at, o.updated_at) <= now() - make_interval(hours => greatest(1, p_hours))
      and not exists (
        select 1
        from public.order_events e
        where e.order_id = o.id
          and e.event_type in ('dispute_opened', 'item_disputed', 'item_rejected')
      )
    for update of o skip locked
  loop
    update public.orders
    set status = 'completed'
    where id = v_order.id
    returning * into v_order;

    insert into public.order_events (order_id, event_type, actor_role, actor_phone, metadata)
    values (
      v_order.id,
      'auto_released',
      'system',
      v_order.rider_phone,
      jsonb_build_object('hours_threshold', p_hours, 'short_code', v_order.short_code)
    );

    return next v_order;
  end loop;

  return;
end;
$$;

grant execute on function public.pay_order(text, text, text) to anon, authenticated;
grant execute on function public.confirm_order_delivery(text) to anon, authenticated;
grant execute on function public.reject_order_at_gate(text) to anon, authenticated;
grant execute on function public.record_failed_pin_attempt(text, text) to anon, authenticated;
grant execute on function public.complete_order_with_pin(text, text) to anon, authenticated;
grant execute on function public.log_order_event(uuid, text, text, text, jsonb) to anon, authenticated;
grant execute on function public.admin_resolve_dispute(uuid, text) to authenticated;
grant execute on function public.admin_retry_payout(uuid) to authenticated;
grant execute on function public.auto_release_stale_orders(integer) to anon, authenticated;

-- Enable Supabase Realtime for public.orders
alter publication supabase_realtime add table public.orders;
