-- Migration: 021_reconcile_legacy_kiosk_skus_and_colors.sql
-- Purpose: Idempotently reconcile legacy 3D Kiosk assets & SKU links across machines.

UPDATE `retail_kiosk_3d_assets`
SET `product_family_key` = CASE `id`
  WHEN 'asset-3d-ip16pm' THEN 'APPLE_IPHONE_16_PRO_MAX'
  WHEN 'asset-3d-mbp16-m4' THEN 'APPLE_MACBOOK_PRO_16'
  WHEN 'asset-3d-s26u' THEN 'SAMSUNG_GALAXY_S26_ULTRA'
  WHEN 'asset-3d-xps16' THEN 'DELL_XPS_16'
  ELSE `product_family_key`
END
WHERE `id` IN ('asset-3d-ip16pm', 'asset-3d-mbp16-m4', 'asset-3d-s26u', 'asset-3d-xps16')
  AND (`product_family_key` IS NULL OR `product_family_key` = '');

INSERT IGNORE INTO `retail_kiosk_asset_sku_links` (`id`, `kiosk_asset_id`, `sku_code`, `storage_label`, `color_name`, `is_primary`)
VALUES
  (UUID(), 'asset-3d-ip16pm', 'SKU-AAPL-IP16PM-256-BLK', '256GB', 'Black Titanium', TRUE),
  (UUID(), 'asset-3d-ip16pm', 'SKU-AAPL-IP16PM-512-NAT', '512GB', 'Natural Titanium', FALSE),
  (UUID(), 'asset-3d-ip16pm', 'SKU-AAPL-IP16PM-256-DES', '256GB', 'Desert Titanium', FALSE),
  (UUID(), 'asset-3d-ip16pm', 'SKU-APPL-IPH16PROMA-DESE', '256GB', 'Desert Titanium', FALSE),
  (UUID(), 'asset-3d-mbp16-m4', 'SKU-APL-MBP16-M3M', '36GB', 'Space Black', TRUE),
  (UUID(), 'asset-3d-mbp16-m4', 'SKU-AAPL-MBP16-M4M-BLK', '36GB', 'Space Black', FALSE),
  (UUID(), 'asset-3d-s26u', 'SKU-SAMS-SGS26U512', '512GB', 'Standard Finish', FALSE),
  (UUID(), 'asset-3d-s26u', 'SKU-SAM-GEN-00002', '512GB', 'Standard Finish', TRUE),
  (UUID(), 'asset-3d-xps16', 'SKU-DELL-XPS16-9640-PLAT', '1TB', 'Platinum Silver', TRUE),
  (UUID(), 'asset-3d-xps16', 'SKU-DELL-XPS16-9640-GRPH', '1TB', 'Graphite', FALSE);
