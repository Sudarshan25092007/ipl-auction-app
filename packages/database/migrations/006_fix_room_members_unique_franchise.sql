-- ============================================================
-- migrations/006_fix_room_members_unique_franchise.sql
-- Ensures room_members_unique_franchise_per_room uses standard UNIQUE
-- (multiple NULL franchises allowed while users have not claimed yet).
-- ============================================================

ALTER TABLE room_members DROP CONSTRAINT IF EXISTS room_members_unique_franchise_per_room;
ALTER TABLE room_members ADD CONSTRAINT room_members_unique_franchise_per_room UNIQUE (room_id, franchise);
