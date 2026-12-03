-- Opaque encrypted QR envelopes and durable profile image storage.
-- Run after 005_uuid_group_codes_and_qr_security.sql.

ALTER TABLE order_groups
  ADD COLUMN IF NOT EXISTS qr_payload LONGTEXT NULL;

ALTER TABLE order_groups
  MODIFY qr_payload LONGTEXT NULL;

-- The app compresses uploads before sending them. Keep this as LONGTEXT so an
-- existing TEXT column cannot truncate a stored image.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS profile_picture LONGTEXT NULL AFTER course;

ALTER TABLE users
  MODIFY profile_picture LONGTEXT NULL;
