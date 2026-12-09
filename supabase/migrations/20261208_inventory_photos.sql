-- Inventory tab: yard staff upload part photos per Pinnacle stock #; the Pinnacle chat reads them via progi-sync (agent key).
create or replace function public.is_staff() returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and active)
$$;

create table if not exists public.inventory_batches (
  stock text primary key check (stock ~ '^[A-L][0-9]{6}$' or stock ~ '^[A-Z0-9]{2}-[A-Z0-9]{4,6}$'),
  progi_lot text,
  status text not null default 'uploading' check (status in ('uploading','ready','in_progress','done')),
  photo_count integer not null default 0,
  note text,
  created_at timestamptz not null default now(),
  ready_at timestamptz,
  updated_at timestamptz not null default now()
);
create table if not exists public.inventory_photos (
  id uuid primary key default gen_random_uuid(),
  stock text not null references public.inventory_batches(stock) on update cascade,
  progi_lot text,
  kind text not null default 'part' check (kind in ('part','form')),
  path text not null unique,
  note text,
  taken_at timestamptz,
  uploaded_at timestamptz not null default now(),
  uploaded_by uuid default auth.uid(),
  status text not null default 'new' check (status in ('new','used')),
  pinnacle_part text
);
create index if not exists inventory_photos_stock on public.inventory_photos (stock, uploaded_at);

alter table public.inventory_batches enable row level security;
alter table public.inventory_photos enable row level security;
drop policy if exists inv_batches_staff on public.inventory_batches;
create policy inv_batches_staff on public.inventory_batches for all to authenticated using (public.is_staff()) with check (public.is_staff());
drop policy if exists inv_photos_staff_read on public.inventory_photos;
create policy inv_photos_staff_read on public.inventory_photos for select to authenticated using (public.is_staff());
drop policy if exists inv_photos_staff_insert on public.inventory_photos;
create policy inv_photos_staff_insert on public.inventory_photos for insert to authenticated with check (public.is_staff());
drop policy if exists inv_photos_staff_update on public.inventory_photos;
create policy inv_photos_staff_update on public.inventory_photos for update to authenticated using (public.is_staff()) with check (public.is_staff());
revoke all on public.inventory_batches, public.inventory_photos from anon;

-- keep photo_count / updated_at in step
create or replace function public.inventory_count() returns trigger language plpgsql security definer set search_path = public as $$
begin
  update public.inventory_batches b set photo_count = (select count(*) from public.inventory_photos p where p.stock = b.stock), updated_at = now()
   where b.stock = coalesce(new.stock, old.stock);
  return null;
end $$;
drop trigger if exists inventory_photos_count on public.inventory_photos;
create trigger inventory_photos_count after insert or delete on public.inventory_photos for each row execute function public.inventory_count();

-- private bucket inventory/<stock>/<yyyymmdd-hhmmss>-<n>.jpg
insert into storage.buckets (id, name, public) values ('inventory', 'inventory', false) on conflict (id) do nothing;
drop policy if exists inv_obj_insert on storage.objects;
create policy inv_obj_insert on storage.objects for insert to authenticated with check (bucket_id = 'inventory' and public.is_staff());
drop policy if exists inv_obj_select on storage.objects;
create policy inv_obj_select on storage.objects for select to authenticated using (bucket_id = 'inventory' and public.is_staff());

-- car lookup for the tab: Pinnacle stock # (website_cars.matthews_stock) or Progi lot; VIN last 4 only
create or replace function public.inventory_car(q text) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare c record; v text; lot text;
begin
  if not public.is_staff() then return null; end if;
  q := upper(trim(q));
  select * into c from public.website_cars where upper(matthews_stock) = q limit 1;
  if not found then select * into c from public.website_cars where upper(stock) = q or replace(upper(stock),'-','') = replace(q,'-','') limit 1; end if;
  if found then
    select right(vin, 4) into v from public.website_car_vins where stock = c.stock;
    return jsonb_build_object('found', true, 'progi_lot', c.stock, 'matthews_stock', c.matthews_stock, 'year', c.year, 'make', c.make, 'model', c.model,
      'trim', c.trim, 'colour', c.colour, 'photo', c.photos[1], 'vin4', v);
  end if;
  select w.file_number into lot from public.won_cars w where upper(w.file_number) = q or upper(w.pix_number) = replace(q,'-','') limit 1;
  if lot is not null then
    select right(vin, 4) into v from public.website_car_vins where stock = lot;
    return (select jsonb_build_object('found', true, 'progi_lot', w.file_number, 'year', w.year, 'make', w.make, 'model', w.model, 'photo', w.raw->'photos'->>0, 'vin4', v)
              from public.won_cars w where w.file_number = lot);
  end if;
  return jsonb_build_object('found', false);
end $$;
revoke all on function public.inventory_car(text) from anon, public;
grant execute on function public.inventory_car(text) to authenticated;
