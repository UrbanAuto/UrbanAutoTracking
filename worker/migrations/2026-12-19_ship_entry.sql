-- Дата прибуття судна в порт призначення (судозахід) — з повідомлень CargoPlus; за 7 днів до неї бот шле нагадування
ALTER TABLE cars ADD COLUMN ship_entry INTEGER;
