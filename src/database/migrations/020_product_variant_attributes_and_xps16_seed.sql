-- Migration: 020_product_variant_attributes_and_xps16_seed.sql
-- Purpose:
--   1. Persist OEM color & variant attributes (`variant_attributes_json`) in `retail_product_master` (SSOT).
--   2. Seed canonical Dell XPS 16 (9640) SKUs into `retail_product_master` and link them to `asset-3d-xps16`.

ALTER TABLE `retail_product_master`
  ADD COLUMN `variant_attributes_json` JSON NULL AFTER `default_variant`;

INSERT IGNORE INTO `retail_product_master` (
  `id`, `brand_id`, `brand_name`, `category_id`, `category_name`,
  `model_name`, `sku_code`, `default_variant`, `variant_attributes_json`,
  `tracking_type`, `hsn_code`, `gst_rate_pct`, `msrp`, `cost_price`,
  `default_min_stock`, `default_reorder_point`, `default_target_max`,
  `is_active`, `is_buyback_allowed`
)
SELECT
  UUID(),
  b.id,
  b.name,
  c.id,
  c.name,
  'XPS 16 9640 Core Ultra 9 1TB Platinum Silver',
  'SKU-DELL-XPS16-9640-PLAT',
  '1TB Platinum Silver',
  JSON_OBJECT('color', 'Platinum Silver', 'color_hex', '#d1d5db', 'storage', '1TB'),
  'SERIALIZED_SN',
  '84713010',
  18.00,
  299990.00,
  245990.00,
  2,
  3,
  8,
  TRUE,
  TRUE
FROM `retail_brand_master` b
JOIN `retail_category_master` c ON c.code = 'LAPTOPS'
WHERE LOWER(b.name) = 'dell'
LIMIT 1;

INSERT IGNORE INTO `retail_product_master` (
  `id`, `brand_id`, `brand_name`, `category_id`, `category_name`,
  `model_name`, `sku_code`, `default_variant`, `variant_attributes_json`,
  `tracking_type`, `hsn_code`, `gst_rate_pct`, `msrp`, `cost_price`,
  `default_min_stock`, `default_reorder_point`, `default_target_max`,
  `is_active`, `is_buyback_allowed`
)
SELECT
  UUID(),
  b.id,
  b.name,
  c.id,
  c.name,
  'XPS 16 9640 Core Ultra 9 1TB Graphite',
  'SKU-DELL-XPS16-9640-GRPH',
  '1TB Graphite',
  JSON_OBJECT('color', 'Graphite', 'color_hex', '#374151', 'storage', '1TB'),
  'SERIALIZED_SN',
  '84713010',
  18.00,
  299990.00,
  245990.00,
  2,
  3,
  8,
  TRUE,
  TRUE
FROM `retail_brand_master` b
JOIN `retail_category_master` c ON c.code = 'LAPTOPS'
WHERE LOWER(b.name) = 'dell'
LIMIT 1;

INSERT IGNORE INTO `retail_kiosk_asset_sku_links` (`id`, `kiosk_asset_id`, `sku_code`, `storage_label`, `color_name`, `is_primary`)
VALUES
  (UUID(), 'asset-3d-xps16', 'SKU-DELL-XPS16-9640-PLAT', '1TB', 'Platinum Silver', TRUE),
  (UUID(), 'asset-3d-xps16', 'SKU-DELL-XPS16-9640-GRPH', '1TB', 'Graphite', FALSE);

UPDATE `retail_kiosk_3d_assets`
SET `sku` = 'SKU-DELL-XPS16-9640-PLAT',
    `product_family_key` = COALESCE(`product_family_key`, 'DELL_XPS_16')
WHERE `id` = 'asset-3d-xps16' AND `sku` = 'DELL-XPS16-9640';
