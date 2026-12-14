ALTER TABLE `retail_kiosk_3d_assets`
  ADD COLUMN `product_family_key` VARCHAR(120) NULL AFTER `sku`,
  ADD COLUMN `linked_sku_codes` JSON NULL AFTER `product_family_key`,
  MODIFY COLUMN `mrp_price` DECIMAL(12,2) NULL DEFAULT NULL,
  MODIFY COLUMN `discount_amount` DECIMAL(12,2) NULL DEFAULT NULL,
  MODIFY COLUMN `bank_cashback_amount` DECIMAL(12,2) NULL DEFAULT NULL,
  MODIFY COLUMN `tradein_bonus_amount` DECIMAL(12,2) NULL DEFAULT NULL;

CREATE TABLE IF NOT EXISTS `retail_kiosk_asset_sku_links` (
  `id` VARCHAR(36) PRIMARY KEY,
  `kiosk_asset_id` VARCHAR(36) NOT NULL,
  `sku_code` VARCHAR(100) NOT NULL,
  `storage_label` VARCHAR(40) NULL,
  `color_name` VARCHAR(80) NULL,
  `is_primary` BOOLEAN NOT NULL DEFAULT FALSE,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uk_kiosk_asset_sku` (`kiosk_asset_id`, `sku_code`),
  INDEX `idx_kiosk_link_sku` (`sku_code`),
  CONSTRAINT `fk_kiosk_link_asset` FOREIGN KEY (`kiosk_asset_id`)
    REFERENCES `retail_kiosk_3d_assets`(`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
