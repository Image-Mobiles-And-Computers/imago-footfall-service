import { Router } from 'express';
import {
  getBrands, getBrandById, createBrand, updateBrand, deleteBrand,
  getCategories, createCategory, updateCategory, deleteCategory,
  getTaxonomies, createTaxonomy, updateTaxonomy, deleteTaxonomy,
  getProducts, getProductById, createProduct, updateProduct, deleteProduct,
  resetMasterCatalog,
  getAddons, getAddonById, createAddon, updateAddon, toggleAddonStatus, deleteAddon,
  getHardwareFaults, getHardwareFaultById, createHardwareFault, updateHardwareFault, deleteHardwareFault,
  getOemBays, createOemBay, updateOemBay, deleteOemBay
} from './catalog.controller';
import { authenticateJwt, requirePermission, requireAnyPermission } from '../../middleware/auth';

const router = Router();

// Public / Read routes
router.get('/brands', getBrands);
router.get('/brands/:id', getBrandById);
router.get('/categories', getCategories);
router.get('/taxonomies', getTaxonomies);
router.get('/products', getProducts);
router.get('/products/:id', getProductById);
router.get('/addons', getAddons);
router.get('/addons/:id', getAddonById);
router.get('/hardware-faults', getHardwareFaults);
router.get('/hardware-faults/:id', getHardwareFaultById);
router.get('/oem-bays', getOemBays);

// Protected Brand Master CRUD
router.post('/brands', authenticateJwt, requirePermission('catalog:manage'), createBrand);
router.put('/brands/:id', authenticateJwt, requirePermission('catalog:manage'), updateBrand);
router.delete('/brands/:id', authenticateJwt, requirePermission('catalog:manage'), deleteBrand);

// Protected Category Master CRUD
router.post('/categories', authenticateJwt, requirePermission('catalog:manage'), createCategory);
router.put('/categories/:id', authenticateJwt, requirePermission('catalog:manage'), updateCategory);
router.delete('/categories/:id', authenticateJwt, requirePermission('catalog:manage'), deleteCategory);

// Protected Reason Taxonomies CRUD
router.post('/taxonomies', authenticateJwt, requirePermission('catalog:manage'), createTaxonomy);
router.put('/taxonomies/:id', authenticateJwt, requirePermission('catalog:manage'), updateTaxonomy);
router.delete('/taxonomies/:id', authenticateJwt, requirePermission('catalog:manage'), deleteTaxonomy);

// Protected Product Master CRUD
router.post('/products', authenticateJwt, requirePermission('catalog:manage'), createProduct);
router.put('/products/:id', authenticateJwt, requirePermission('catalog:manage'), updateProduct);
router.delete('/products/:id', authenticateJwt, requirePermission('catalog:manage'), deleteProduct);

// Protected Add-On Master CRUD
router.post('/addons', authenticateJwt, requirePermission('catalog:manage'), createAddon);
router.put('/addons/:id', authenticateJwt, requirePermission('catalog:manage'), updateAddon);
router.patch('/addons/:id/toggle', authenticateJwt, requirePermission('catalog:manage'), toggleAddonStatus);
router.delete('/addons/:id', authenticateJwt, requirePermission('catalog:manage'), deleteAddon);

// Protected Hardware Faults & Symptoms CRUD (Track 32)
router.post('/hardware-faults', authenticateJwt, requirePermission('catalog:manage'), createHardwareFault);
router.put('/hardware-faults/:id', authenticateJwt, requirePermission('catalog:manage'), updateHardwareFault);
router.delete('/hardware-faults/:id', authenticateJwt, requirePermission('catalog:manage'), deleteHardwareFault);

// Protected Showroom OEM Bays & Planogram Standards Master CRUD
router.post('/oem-bays', authenticateJwt, requireAnyPermission(['catalog:manage', 'audit:asset:verify', 'audit:session:manage']), createOemBay);
router.put('/oem-bays/:id', authenticateJwt, requireAnyPermission(['catalog:manage', 'audit:asset:verify', 'audit:session:manage']), updateOemBay);
router.delete('/oem-bays/:id', authenticateJwt, requireAnyPermission(['catalog:manage', 'audit:session:manage']), deleteOemBay);

import { pool } from '../../config/db';

// Internal Service-to-Service Catalog Snapshot & Read-Through Lookup (Phase 2 SSOT)
router.get('/internal/catalog-snapshot', async (req, res) => {
  const expectedKey = process.env.IMAGO_INTERNAL_SERVICE_KEY || 'imago_internal_service_key_2026';
  if (req.headers['x-imago-service-key'] !== expectedKey) {
    return res.status(401).json({ success: false, message: 'Invalid internal service key' });
  }
  try {
    const [rows]: any = await pool.query(
      `SELECT p.sku_code AS skuCode, p.id AS productId, p.brand_id AS brandId, p.category_id AS categoryId,
              p.brand_name AS brandName, COALESCE(c.code, 'SMARTPHONES') AS categoryCode,
              TRIM(CONCAT(p.model_name, ' ', COALESCE(p.default_variant, ''))) AS modelName,
              COALESCE(p.tracking_type, 'SERIALIZED_IMEI') AS trackingType,
              COALESCE(p.hsn_code, '85171300') AS hsnCode,
              COALESCE(p.gst_rate_pct, 18) AS gstRatePct,
              COALESCE(p.msrp, 0) AS mrp,
              COALESCE(p.cost_price, 0) AS costPriceTarget,
              COALESCE(p.default_min_stock, 0) AS defaultMinStock,
              COALESCE(p.default_reorder_point, 0) AS defaultReorderPoint,
              COALESCE(p.default_target_max, 0) AS defaultTargetMax,
              p.variant_attributes_json AS variantAttributesJson
       FROM retail_product_master p
       LEFT JOIN retail_category_master c ON c.id = p.category_id
       WHERE p.sku_code IS NOT NULL AND p.sku_code <> ''`
    );
    return res.json({ success: true, data: rows });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/internal/skus/:skuCode', async (req, res) => {
  const expectedKey = process.env.IMAGO_INTERNAL_SERVICE_KEY || 'imago_internal_service_key_2026';
  if (req.headers['x-imago-service-key'] !== expectedKey) {
    return res.status(401).json({ success: false, message: 'Invalid internal service key' });
  }
  try {
    const [rows]: any = await pool.query(
      `SELECT p.sku_code AS skuCode, p.id AS productId, p.brand_id AS brandId, p.category_id AS categoryId,
              p.brand_name AS brandName, COALESCE(c.code, 'SMARTPHONES') AS categoryCode,
              TRIM(CONCAT(p.model_name, ' ', COALESCE(p.default_variant, ''))) AS modelName,
              COALESCE(p.tracking_type, 'SERIALIZED_IMEI') AS trackingType,
              COALESCE(p.hsn_code, '85171300') AS hsnCode,
              COALESCE(p.gst_rate_pct, 18) AS gstRatePct,
              COALESCE(p.msrp, 0) AS mrp,
              COALESCE(p.cost_price, 0) AS costPriceTarget,
              COALESCE(p.default_min_stock, 0) AS defaultMinStock,
              COALESCE(p.default_reorder_point, 0) AS defaultReorderPoint,
              COALESCE(p.default_target_max, 0) AS defaultTargetMax,
              p.variant_attributes_json AS variantAttributesJson
       FROM retail_product_master p
       LEFT JOIN retail_category_master c ON c.id = p.category_id
       WHERE UPPER(p.sku_code) = UPPER(?) LIMIT 1`,
      [req.params.skuCode]
    );
    if (!rows[0]) return res.status(404).json({ success: false, message: 'SKU not found' });
    return res.json({ success: true, data: rows[0] });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Super Admin Reset / Seed Re-sync
router.post('/admin/reset-taxonomies', authenticateJwt, requirePermission('catalog:manage'), resetMasterCatalog);

export default router;

