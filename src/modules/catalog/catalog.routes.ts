/**
 * @module CatalogRoutes
 * @description Express router for Retail Master Catalog CRUD (brands, categories, reason taxonomies,
 * products/SKUs, add-on services, hardware faults, OEM showroom bays) plus internal service-to-service
 * SSOT catalog snapshot endpoints.
 *
 * Key Exports:
 * - Default Express `Router` mounted under `/api/footfall`
 *
 * DB Tables / Schemas Touched:
 * - `retail_product_master`, `retail_category_master` (via internal SSOT snapshot endpoints)
 * - Delegates all public/admin CRUD to `catalog.controller.ts`
 *
 * Service Dependencies:
 * - `authenticateJwt`, `requirePermission`, `requireAnyPermission` middleware
 * - `catalog.controller.ts` handlers
 * - `pool` MySQL connection pool
 */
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
/** GET /brands - List retail brands (active by default). */
router.get('/brands', getBrands);
/** GET /brands/:id - Fetch a single brand with active product count. */
router.get('/brands/:id', getBrandById);
/** GET /categories - List retail categories with optional kiosk/catalog filters. */
router.get('/categories', getCategories);
/** GET /taxonomies - List lost-opportunity reason taxonomies. */
router.get('/taxonomies', getTaxonomies);
/** GET /products - List products/SKUs with brand, category, and search filters. */
router.get('/products', getProducts);
/** GET /products/:id - Fetch a single product/SKU by ID. */
router.get('/products/:id', getProductById);
/** GET /addons - List warranty/protection add-on services. */
router.get('/addons', getAddons);
/** GET /addons/:id - Fetch a single add-on service by ID. */
router.get('/addons/:id', getAddonById);
/** GET /hardware-faults - List hardware fault & symptom definitions. */
router.get('/hardware-faults', getHardwareFaults);
/** GET /hardware-faults/:id - Fetch a single hardware fault by ID. */
router.get('/hardware-faults/:id', getHardwareFaultById);
/** GET /oem-bays - List showroom OEM bays and planogram standards. */
router.get('/oem-bays', getOemBays);

// Protected Brand Master CRUD
/** POST /brands - Create a new brand (requires `catalog:manage`). */
router.post('/brands', authenticateJwt, requirePermission('catalog:manage'), createBrand);
/** PUT /brands/:id - Update a brand and cascade name changes (requires `catalog:manage`). */
router.put('/brands/:id', authenticateJwt, requirePermission('catalog:manage'), updateBrand);
/** DELETE /brands/:id - Soft-delete or permanently delete a brand (requires `catalog:manage`). */
router.delete('/brands/:id', authenticateJwt, requirePermission('catalog:manage'), deleteBrand);

// Protected Category Master CRUD
/** POST /categories - Create a new category (requires `catalog:manage`). */
router.post('/categories', authenticateJwt, requirePermission('catalog:manage'), createCategory);
/** PUT /categories/:id - Update a category and cascade name changes (requires `catalog:manage`). */
router.put('/categories/:id', authenticateJwt, requirePermission('catalog:manage'), updateCategory);
/** DELETE /categories/:id - Soft-delete or permanently delete a category (requires `catalog:manage`). */
router.delete('/categories/:id', authenticateJwt, requirePermission('catalog:manage'), deleteCategory);

// Protected Reason Taxonomies CRUD
/** POST /taxonomies - Create a lost-opportunity reason taxonomy (requires `catalog:manage`). */
router.post('/taxonomies', authenticateJwt, requirePermission('catalog:manage'), createTaxonomy);
/** PUT /taxonomies/:id - Update a reason taxonomy (requires `catalog:manage`). */
router.put('/taxonomies/:id', authenticateJwt, requirePermission('catalog:manage'), updateTaxonomy);
/** DELETE /taxonomies/:id - Deactivate a reason taxonomy (requires `catalog:manage`). */
router.delete('/taxonomies/:id', authenticateJwt, requirePermission('catalog:manage'), deleteTaxonomy);

// Protected Product Master CRUD
/** POST /products - Create a product/SKU and publish `catalog.sku.upserted` (requires `catalog:manage`). */
router.post('/products', authenticateJwt, requirePermission('catalog:manage'), createProduct);
/** PUT /products/:id - Update a product/SKU and publish `catalog.sku.upserted` (requires `catalog:manage`). */
router.put('/products/:id', authenticateJwt, requirePermission('catalog:manage'), updateProduct);
/** DELETE /products/:id - Soft-delete or delete a product and emit `catalog.sku.deleted` (requires `catalog:manage`). */
router.delete('/products/:id', authenticateJwt, requirePermission('catalog:manage'), deleteProduct);

// Protected Add-On Master CRUD
/** POST /addons - Create an add-on warranty/service plan (requires `catalog:manage`). */
router.post('/addons', authenticateJwt, requirePermission('catalog:manage'), createAddon);
/** PUT /addons/:id - Update an add-on plan (requires `catalog:manage`). */
router.put('/addons/:id', authenticateJwt, requirePermission('catalog:manage'), updateAddon);
/** PATCH /addons/:id/toggle - Toggle active status of an add-on plan (requires `catalog:manage`). */
router.patch('/addons/:id/toggle', authenticateJwt, requirePermission('catalog:manage'), toggleAddonStatus);
/** DELETE /addons/:id - Permanently delete an add-on plan (requires `catalog:manage`). */
router.delete('/addons/:id', authenticateJwt, requirePermission('catalog:manage'), deleteAddon);

// Protected Hardware Faults & Symptoms CRUD (Track 32)
/** POST /hardware-faults - Create a hardware fault definition (requires `catalog:manage`). */
router.post('/hardware-faults', authenticateJwt, requirePermission('catalog:manage'), createHardwareFault);
/** PUT /hardware-faults/:id - Update a hardware fault definition (requires `catalog:manage`). */
router.put('/hardware-faults/:id', authenticateJwt, requirePermission('catalog:manage'), updateHardwareFault);
/** DELETE /hardware-faults/:id - Delete a hardware fault definition (requires `catalog:manage`). */
router.delete('/hardware-faults/:id', authenticateJwt, requirePermission('catalog:manage'), deleteHardwareFault);

// Protected Showroom OEM Bays & Planogram Standards Master CRUD
/** POST /oem-bays - Register an OEM showroom bay (requires catalog or audit permission). */
router.post('/oem-bays', authenticateJwt, requireAnyPermission(['catalog:manage', 'audit:asset:verify', 'audit:session:manage']), createOemBay);
/** PUT /oem-bays/:id - Update an OEM showroom bay (requires catalog or audit permission). */
router.put('/oem-bays/:id', authenticateJwt, requireAnyPermission(['catalog:manage', 'audit:asset:verify', 'audit:session:manage']), updateOemBay);
/** DELETE /oem-bays/:id - Deactivate an OEM showroom bay (requires catalog or audit session permission). */
router.delete('/oem-bays/:id', authenticateJwt, requireAnyPermission(['catalog:manage', 'audit:session:manage']), deleteOemBay);

import { pool } from '../../config/db';

/**
 * GET /internal/catalog-snapshot
 * Internal service-to-service endpoint returning the full SKU catalog snapshot for SSOT sync.
 * Authenticated via `x-imago-service-key` header.
 *
 * @param req - Express request object
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` or 401/500 error
 */
// Internal Service-to-Service Catalog Snapshot & Read-Through Lookup (Phase 2 SSOT)
router.get('/internal/catalog-snapshot', async (req, res) => {
  // Verify shared internal service key before exposing catalog snapshot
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

/**
 * GET /internal/skus/:skuCode
 * Internal read-through lookup for a single SKU by `skuCode` (case-insensitive).
 * Authenticated via `x-imago-service-key` header.
 *
 * @param req - Express request with `params.skuCode`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` or 401/404/500 error
 */
router.get('/internal/skus/:skuCode', async (req, res) => {
  // Verify shared internal service key before performing SKU lookup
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

/** POST /admin/reset-taxonomies - Re-sync master catalog from seed JSON definitions (requires `catalog:manage`). */
// Super Admin Reset / Seed Re-sync
router.post('/admin/reset-taxonomies', authenticateJwt, requirePermission('catalog:manage'), resetMasterCatalog);

export default router;

