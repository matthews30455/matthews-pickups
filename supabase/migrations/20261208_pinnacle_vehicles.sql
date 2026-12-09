-- Pinnacle vehicle list pushed from the shop PC (Pinnacle chat) so the Inventory tab finds ANY Pinnacle stock #.
-- VINs are never stored here: progi-sync matches the VIN against website_car_vins, keeps only the last 4, and links website_cars.matthews_stock.
create table if not exists public.pinnacle_vehicles (
  stock text primary key check (stock ~ '^[A-L][0-9]{6}$'),
  year integer, make text, model text, trim text, colour text,
  vin4 text check (vin4 is null or vin4 ~ '^[A-Z0-9]{4}$'),
  odometer_km integer, purchased_on date, location text,
  progi_lot text,                       -- set when the VIN matched a Progi car
  photo text,                           -- optional public photo URL
  updated_at timestamptz not null default now()
);
alter table public.pinnacle_vehicles enable row level security;
drop policy if exists pinv_staff_read on public.pinnacle_vehicles;
create policy pinv_staff_read on public.pinnacle_vehicles for select to authenticated using (public.is_staff());
revoke all on public.pinnacle_vehicles from anon;

create or replace function public.inventory_car(q text) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare c record; p record; v text; lot text;
begin
  if not public.is_staff() then return null; end if;
  q := upper(trim(q));
  select * into c from public.website_cars where upper(matthews_stock) = q limit 1;
  if not found then select * into c from public.website_cars where upper(stock) = q or replace(upper(stock),'-','') = replace(q,'-','') limit 1; end if;
  if found then
    select right(vin, 4) into v from public.website_car_vins where stock = c.stock;
    return jsonb_build_object('found', true, 'source', 'progi', 'progi_lot', c.stock, 'matthews_stock', c.matthews_stock, 'year', c.year, 'make', c.make, 'model', c.model,
      'trim', c.trim, 'colour', c.colour, 'photo', c.photos[1], 'vin4', v);
  end if;
  select * into p from public.pinnacle_vehicles where stock = q;
  if found then
    return jsonb_build_object('found', true, 'source', 'pinnacle', 'progi_lot', p.progi_lot, 'matthews_stock', p.stock, 'year', p.year, 'make', p.make, 'model', p.model,
      'trim', p.trim, 'colour', p.colour, 'photo', p.photo, 'vin4', p.vin4);
  end if;
  select w.file_number into lot from public.won_cars w where upper(w.file_number) = q or upper(w.pix_number) = replace(q,'-','') limit 1;
  if lot is not null then
    select right(vin, 4) into v from public.website_car_vins where stock = lot;
    return (select jsonb_build_object('found', true, 'source', 'progi', 'progi_lot', w.file_number, 'year', w.year, 'make', w.make, 'model', w.model, 'photo', w.raw->'photos'->>0, 'vin4', v)
              from public.won_cars w where w.file_number = lot);
  end if;
  return jsonb_build_object('found', false);
end $$;
revoke all on function public.inventory_car(text) from anon, public;
grant execute on function public.inventory_car(text) to authenticated;
