-- Migration 017: Link retail_conversions 1-to-1 with POS transactions and serialized IMEI/Serial inventory (MySQL 8 compatible)
SET @c1 = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'imago_footfall_db' AND TABLE_NAME = 'retail_conversions' AND COLUMN_NAME = 'pos_transaction_id');
SET @sqlc1 = IF(@c1 = 0, 'ALTER TABLE imago_footfall_db.retail_conversions ADD COLUMN pos_transaction_id VARCHAR(64) NULL AFTER invoice_number', 'SELECT 1');
PREPARE sc1 FROM @sqlc1;
EXECUTE sc1;
DEALLOCATE PREPARE sc1;

SET @c2 = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'imago_footfall_db' AND TABLE_NAME = 'retail_conversions' AND COLUMN_NAME = 'serial_number');
SET @sqlc2 = IF(@c2 = 0, 'ALTER TABLE imago_footfall_db.retail_conversions ADD COLUMN serial_number VARCHAR(64) NULL AFTER product_sku', 'SELECT 1');
PREPARE sc2 FROM @sqlc2;
EXECUTE sc2;
DEALLOCATE PREPARE sc2;

SET @idx1 = (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = 'imago_footfall_db' AND TABLE_NAME = 'retail_conversions' AND INDEX_NAME = 'idx_rc_invoice_number');
SET @sql1 = IF(@idx1 = 0, 'CREATE INDEX idx_rc_invoice_number ON imago_footfall_db.retail_conversions (invoice_number)', 'SELECT 1');
PREPARE s1 FROM @sql1;
EXECUTE s1;
DEALLOCATE PREPARE s1;

SET @idx2 = (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = 'imago_footfall_db' AND TABLE_NAME = 'retail_conversions' AND INDEX_NAME = 'idx_rc_pos_txn_id');
SET @sql2 = IF(@idx2 = 0, 'CREATE INDEX idx_rc_pos_txn_id ON imago_footfall_db.retail_conversions (pos_transaction_id)', 'SELECT 1');
PREPARE s2 FROM @sql2;
EXECUTE s2;
DEALLOCATE PREPARE s2;

SET @idx3 = (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = 'imago_footfall_db' AND TABLE_NAME = 'retail_conversions' AND INDEX_NAME = 'idx_rc_serial_number');
SET @sql3 = IF(@idx3 = 0, 'CREATE INDEX idx_rc_serial_number ON imago_footfall_db.retail_conversions (serial_number)', 'SELECT 1');
PREPARE s3 FROM @sql3;
EXECUTE s3;
DEALLOCATE PREPARE s3;
