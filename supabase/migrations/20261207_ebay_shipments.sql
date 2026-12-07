-- eBay labels booked through the app (ebay-ship edge function).
-- The function writes with the service role; only the owner can read.
create table if not exists public.ebay_shipments (
  order_id text primary key,
  title text,
  sku text,
  buyer text,
  country text,
  carrier text,
  service text,
  total_cents integer,
  tracking text,
  label_url text,
  customs_invoice_url text,
  freightcom_id text,
  transaction_number text,
  pickup_date date,
  pickup_confirmation text,
  hts text,
  origin_country text,
  box jsonb,
  ebay_tracking_ok boolean default false,
  ebay_error text,
  created_at timestamptz default now()
);
create index if not exists ebay_shipments_pickup on public.ebay_shipments (pickup_date, carrier);

alter table public.ebay_shipments enable row level security;
drop policy if exists "owner reads ebay_shipments" on public.ebay_shipments;
create policy "owner reads ebay_shipments" on public.ebay_shipments
  for select using (exists (select 1 from public.profiles p where p.id = auth.uid() and p.role = 'owner'));

-- Private bucket for the signed HS-7 blanket declaration (uploaded once by Ali or the Pickups chat).
insert into storage.buckets (id, name, public) values ('private-docs', 'private-docs', false)
on conflict (id) do nothing;
