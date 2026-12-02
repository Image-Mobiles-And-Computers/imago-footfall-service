-- Migration 013: Master Showroom OEM Bays & Planogram Standards Registry
-- Linked directly to retail_brand_master (Brand Master SSOT) and branches

CREATE TABLE IF NOT EXISTS `retail_oem_showroom_bays` (
  `id` VARCHAR(64) PRIMARY KEY,
  `bay_code` VARCHAR(40) NOT NULL UNIQUE,
  `branch_id` VARCHAR(50) NOT NULL,
  `brand_id` VARCHAR(64) NOT NULL,
  `oem_program_name` VARCHAR(140) NOT NULL,
  `bay_zone_identifier` VARCHAR(160) NOT NULL,
  `bay_type` ENUM('SHOP_IN_SHOP', 'EXPERIENCE_TABLE', 'PRIORITY_WALL', 'ACCESSORY_WALL', 'CASH_COUNTER_POSM') NOT NULL DEFAULT 'SHOP_IN_SHOP',
  `floor_location` VARCHAR(120) NULL,
  `hero_sku_count_required` INT NOT NULL DEFAULT 6,
  `planogram_spec_notes` TEXT NULL,
  `requires_planogram_alignment` BOOLEAN NOT NULL DEFAULT TRUE,
  `requires_mrp_price_tags` BOOLEAN NOT NULL DEFAULT TRUE,
  `requires_emi_rate_cards` BOOLEAN NOT NULL DEFAULT TRUE,
  `approved_emi_partners` VARCHAR(220) NULL DEFAULT 'Bajaj Finserv, HDFC EasyEMI, Pine Labs',
  `requires_lighting_signage` BOOLEAN NOT NULL DEFAULT TRUE,
  `signage_spec` VARCHAR(220) NULL DEFAULT 'Backlit OEM Fascia + 4000K Overhead Spotlights',
  `required_photo_angles` JSON NULL,
  `audit_cadence` ENUM('WEEKLY', 'BIWEEKLY', 'MONTHLY', 'QUARTERLY') NOT NULL DEFAULT 'MONTHLY',
  `min_passing_score` INT NOT NULL DEFAULT 100,
  `is_active` BOOLEAN NOT NULL DEFAULT TRUE,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (`brand_id`) REFERENCES `retail_brand_master`(`id`) ON DELETE RESTRICT,
  INDEX `idx_oem_bay_branch` (`branch_id`),
  INDEX `idx_oem_bay_brand` (`brand_id`),
  INDEX `idx_oem_bay_active` (`is_active`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
