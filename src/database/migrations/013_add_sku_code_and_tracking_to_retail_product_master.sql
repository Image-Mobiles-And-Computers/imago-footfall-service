-- Migration: 013_add_sku_code_and_tracking_to_retail_product_master.sql
-- Rewritten without DELIMITER $$ for compatibility with standard MySQL 8 & migrate.ts

ALTER TABLE `retail_product_master`
  ADD COLUMN `sku_code` VARCHAR(100) NULL AFTER `model_name`,
  ADD COLUMN `tracking_type` ENUM('SERIALIZED_IMEI', 'SERIALIZED_SN', 'BATCH_QUANTITY') NOT NULL DEFAULT 'SERIALIZED_IMEI' AFTER `default_variant`,
  ADD COLUMN `hsn_code` VARCHAR(20) NOT NULL DEFAULT '85171300' AFTER `tracking_type`,
  ADD COLUMN `gst_rate_pct` DECIMAL(5,2) NOT NULL DEFAULT 18.00 AFTER `hsn_code`,
  ADD COLUMN `cost_price` DECIMAL(12,2) NOT NULL DEFAULT 0.00 AFTER `msrp`,
  ADD UNIQUE INDEX `uq_retail_product_sku` (`sku_code`);
