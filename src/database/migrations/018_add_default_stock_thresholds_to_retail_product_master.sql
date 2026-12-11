ALTER TABLE `retail_product_master`
  ADD COLUMN `default_min_stock` INT NOT NULL DEFAULT 0 AFTER `cost_price`,
  ADD COLUMN `default_reorder_point` INT NOT NULL DEFAULT 0 AFTER `default_min_stock`,
  ADD COLUMN `default_target_max` INT NOT NULL DEFAULT 0 AFTER `default_reorder_point`;
