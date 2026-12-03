-- ==============================================================================
-- IMAGO Head Office Sales Operations & Commercial Command Engine
-- Migration: 016_reconcile_brand_specialists_with_hr.sql
-- Reconcile imago_footfall_db.retail_brand_specialist_assignments 1:1 with
-- authoritative imago_hr_db.hr_employees + imago_hr_db.hr_brand_partners.
-- Fixes IMG-201 (Sneha Pillai) stale Sony assignment -> Samsung Mobile,
-- aligns specialist_type, and deactivates any stale/unlinked rows.
-- ==============================================================================

USE `imago_footfall_db`;

-- 1. Align existing retail_brand_specialist_assignments rows with authoritative HR records
UPDATE `retail_brand_specialist_assignments` sa
INNER JOIN `imago_hr_db`.`hr_employees` he
  ON (sa.employee_id = he.user_id OR sa.employee_id = he.id OR sa.employee_code = he.employee_code)
INNER JOIN `imago_hr_db`.`hr_brand_partners` bp
  ON he.brand_partner_id = bp.id AND bp.is_active = 1 AND bp.retail_brand_id IS NOT NULL
LEFT JOIN `retail_brand_master` rbm
  ON rbm.id = bp.retail_brand_id
LEFT JOIN `imago_iam_db`.`users` u
  ON u.id = he.user_id
LEFT JOIN `imago_org_db`.`branches` b
  ON b.id = he.branch_id
SET
  sa.employee_id = COALESCE(he.user_id, he.id),
  sa.employee_code = he.employee_code,
  sa.employee_name = COALESCE(u.full_name, sa.employee_name),
  sa.branch_id = he.branch_id,
  sa.branch_name = COALESCE(b.name, sa.branch_name),
  sa.brand_id = bp.retail_brand_id,
  sa.brand_name = COALESCE(rbm.name, bp.brand_name),
  sa.specialist_type = 'BRAND_PROMOTER',
  sa.monthly_target_units = COALESCE(NULLIF(bp.min_units_threshold, 0), sa.monthly_target_units, 25),
  sa.monthly_subsidy_amount = COALESCE(NULLIF(bp.monthly_base_subsidy, 0), sa.monthly_subsidy_amount, 28000.00),
  sa.is_active = CASE WHEN he.status = 'ACTIVE' AND he.employment_type = 'BRAND_PROMOTER' THEN 1 ELSE 0 END,
  sa.updated_at = CURRENT_TIMESTAMP;

-- 2. Deactivate any stale specialist rows that no longer map to an active HR brand promoter
UPDATE `retail_brand_specialist_assignments` sa
LEFT JOIN `imago_hr_db`.`hr_employees` he
  ON (sa.employee_id = he.user_id OR sa.employee_id = he.id)
  AND he.status = 'ACTIVE'
  AND he.employment_type = 'BRAND_PROMOTER'
  AND he.brand_partner_id IS NOT NULL
LEFT JOIN `imago_hr_db`.`hr_brand_partners` bp
  ON he.brand_partner_id = bp.id AND bp.is_active = 1 AND bp.retail_brand_id IS NOT NULL
SET sa.is_active = 0,
    sa.updated_at = CURRENT_TIMESTAMP
WHERE he.id IS NULL OR bp.id IS NULL;

-- 3. Insert missing active showroom HR brand promoters that do not yet exist in retail_brand_specialist_assignments
INSERT INTO `retail_brand_specialist_assignments` (
  `id`, `employee_id`, `employee_code`, `employee_name`,
  `branch_id`, `branch_name`, `brand_id`, `brand_name`,
  `specialist_type`, `monthly_target_units`, `monthly_subsidy_amount`,
  `is_paging_enabled`, `is_active`
)
SELECT
  UUID(),
  COALESCE(he.user_id, he.id),
  he.employee_code,
  COALESCE(u.full_name, he.employee_code),
  he.branch_id,
  COALESCE(b.name, 'Retail Showroom'),
  bp.retail_brand_id,
  COALESCE(rbm.name, bp.brand_name),
  'BRAND_PROMOTER',
  COALESCE(NULLIF(bp.min_units_threshold, 0), 25),
  COALESCE(NULLIF(bp.monthly_base_subsidy, 0), 28000.00),
  1,
  1
FROM `imago_hr_db`.`hr_employees` he
INNER JOIN `imago_hr_db`.`hr_brand_partners` bp
  ON he.brand_partner_id = bp.id AND bp.is_active = 1 AND bp.retail_brand_id IS NOT NULL
INNER JOIN `imago_org_db`.`branches` b
  ON b.id = he.branch_id AND b.type = 'SHOWROOM'
LEFT JOIN `retail_brand_master` rbm
  ON rbm.id = bp.retail_brand_id
LEFT JOIN `imago_iam_db`.`users` u
  ON u.id = he.user_id
LEFT JOIN `retail_brand_specialist_assignments` sa
  ON sa.employee_id = COALESCE(he.user_id, he.id)
WHERE he.status = 'ACTIVE'
  AND he.employment_type = 'BRAND_PROMOTER'
  AND sa.id IS NULL;
