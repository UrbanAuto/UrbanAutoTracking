-- Дати з повідомлень CargoPlus: «Вихід судна» і «Формування контейнера» (мс, UTC ≈ 09:00).
-- Виконати ОДИН раз на робочій базі ДО розгортання нової версії воркера:
--   npx wrangler d1 execute urban-auto-tracking --remote --file=migrations/2026-11-29_cargoplus_dates.sql
ALTER TABLE cars ADD COLUMN ship_exit INTEGER;
ALTER TABLE cars ADD COLUMN formation INTEGER;
