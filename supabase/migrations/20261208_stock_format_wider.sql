-- Old Pinnacle stock #s (e.g. A20552) are real yard cars: allow a letter + 5–7 digits.
alter table public.pinnacle_vehicles drop constraint if exists pinnacle_vehicles_stock_check;
alter table public.pinnacle_vehicles add constraint pinnacle_vehicles_stock_check check (stock ~ '^[A-Z][0-9]{5,7}$');
alter table public.inventory_batches drop constraint if exists inventory_batches_stock_check;
alter table public.inventory_batches add constraint inventory_batches_stock_check check (stock ~ '^[A-Z][0-9]{5,7}$' or stock ~ '^[A-Z0-9]{2}-[A-Z0-9]{4,6}$');
