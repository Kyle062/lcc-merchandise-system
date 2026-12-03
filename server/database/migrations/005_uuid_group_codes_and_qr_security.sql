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

-- MariaDB 10.4 does not support CREATE INDEX IF NOT EXISTS.
SET @has_group_code_unique = (
  SELECT COUNT(*)
  FROM information_schema.statistics
  WHERE table_schema = DATABASE()
    AND table_name = 'order_groups'
    AND index_name = 'uk_order_groups_group_code'
);

SET @add_group_code_unique = IF(
  @has_group_code_unique = 0,
  'CREATE UNIQUE INDEX uk_order_groups_group_code ON order_groups (group_code)',
  'SELECT 1'
);

PREPARE add_group_code_unique_stmt FROM @add_group_code_unique;
EXECUTE add_group_code_unique_stmt;
DEALLOCATE PREPARE add_group_code_unique_stmt;
