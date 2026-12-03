-- Random, non-sequential order-group identifiers for signed QR receipts.
-- Existing signed snapshots must be re-issued after backfilling group_code.
ALTER TABLE order_groups
  MODIFY group_code VARCHAR(64) NOT NULL;

UPDATE order_groups
SET group_code = CONCAT('LCC-ORDER-', LOWER(UUID()))
WHERE group_code IS NULL
   OR group_code NOT LIKE 'LCC-ORDER-________-____-____-____-____________';

ALTER TABLE order_groups
  ADD COLUMN IF NOT EXISTS digital_signature TEXT NULL,
  ADD COLUMN IF NOT EXISTS payload_snapshot LONGTEXT NULL;

ALTER TABLE order_groups
  MODIFY digital_signature TEXT NULL,
  MODIFY payload_snapshot LONGTEXT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uk_order_groups_group_code
  ON order_groups (group_code);
