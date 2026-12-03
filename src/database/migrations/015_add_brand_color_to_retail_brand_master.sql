-- =====================================================================
-- IMAGO Footfall Retail Brand Master: Data-Driven Brand Accent Color
-- File: 015_add_brand_color_to_retail_brand_master.sql
-- Eliminates hardcoded brand-name CSS color branching across ERP modules
-- =====================================================================

ALTER TABLE `retail_brand_master`
  ADD COLUMN `brand_color` VARCHAR(16) NULL AFTER `logo_url`;

UPDATE `retail_brand_master` SET `brand_color` = '#2563eb' WHERE UPPER(`code`) = 'APPLE';
UPDATE `retail_brand_master` SET `brand_color` = '#1d4ed8' WHERE UPPER(`code`) = 'SAMSUNG';
UPDATE `retail_brand_master` SET `brand_color` = '#dc2626' WHERE UPPER(`code`) = 'ONEPLUS';
UPDATE `retail_brand_master` SET `brand_color` = '#ea580c' WHERE UPPER(`code`) = 'XIAOMI';
UPDATE `retail_brand_master` SET `brand_color` = '#0284c7' WHERE UPPER(`code`) = 'VIVO';
UPDATE `retail_brand_master` SET `brand_color` = '#16a34a' WHERE UPPER(`code`) = 'OPPO';
UPDATE `retail_brand_master` SET `brand_color` = '#ca8a04' WHERE UPPER(`code`) = 'REALME';
UPDATE `retail_brand_master` SET `brand_color` = '#0f766e' WHERE UPPER(`code`) = 'GOOGLE';
UPDATE `retail_brand_master` SET `brand_color` = '#0369a1' WHERE UPPER(`code`) = 'DELL';
UPDATE `retail_brand_master` SET `brand_color` = '#0891b2' WHERE UPPER(`code`) = 'HP';
UPDATE `retail_brand_master` SET `brand_color` = '#e11d48' WHERE UPPER(`code`) = 'LENOVO';
UPDATE `retail_brand_master` SET `brand_color` = '#4f46e5' WHERE UPPER(`code`) = 'ASUS';
UPDATE `retail_brand_master` SET `brand_color` = '#6366f1' WHERE UPPER(`code`) = 'SONY';
UPDATE `retail_brand_master` SET `brand_color` = '#b91c1c' WHERE UPPER(`code`) = 'BOAT';
UPDATE `retail_brand_master` SET `brand_color` = '#d97706' WHERE UPPER(`code`) = 'THERMAL_GRIZZLY';
UPDATE `retail_brand_master` SET `brand_color` = '#7c3aed' WHERE UPPER(`code`) = 'UNIVERSAL';
