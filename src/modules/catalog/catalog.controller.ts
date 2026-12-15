/**
 * @module CatalogController
 * @description CRUD controller for the Retail Master Catalog: brands (with non-blocking Finance
 * OEM party sync), categories, lost-opportunity reason taxonomies, products/SKUs (with Redis
 * EventBus `catalog.sku.upserted` / `catalog.sku.deleted` SSOT publishing and stock-threshold
 * invariants), add-on warranty plans, hardware faults, OEM showroom bays, and master seed reset.
 *
 * Key Exports:
 * - Brand CRUD: `getBrands`, `getBrandById`, `createBrand`, `updateBrand`, `deleteBrand`
 * - Category CRUD: `getCategories`, `createCategory`, `updateCategory`, `deleteCategory`
 * - Taxonomy CRUD: `getTaxonomies`, `createTaxonomy`, `updateTaxonomy`, `deleteTaxonomy`
 * - Product CRUD: `getProducts`, `getProductById`, `createProduct`, `updateProduct`, `deleteProduct`
 * - Admin Seed Reset: `resetMasterCatalog`
 * - Add-on CRUD: `getAddons`, `getAddonById`, `createAddon`, `updateAddon`, `toggleAddonStatus`, `deleteAddon`
 * - Hardware Fault CRUD: `getHardwareFaults`, `getHardwareFaultById`, `createHardwareFault`, `updateHardwareFault`, `deleteHardwareFault`
 * - OEM Bay CRUD: `getOemBays`, `createOemBay`, `updateOemBay`, `deleteOemBay`
 *
 * DB Tables / Schemas Touched:
 * - `retail_brand_master`, `retail_category_master`, `retail_reason_taxonomies`,
 *   `retail_product_master`, `retail_lost_opportunities`, `retail_addon_services`,
 *   `retail_hardware_faults`, `retail_oem_showroom_bays`, `ho_brand_oem_contracts`
 *
 * Service Dependencies:
 * - `imago-finance-service` (`/api/finance/internal/parties/upsert-oem`)
 * - `@image-mobiles-and-computers/event-bus` (`catalog.sku.upserted`)
 * - `seedFootfallData`, `fetchOrgBranches`, `findBranchInList`, `emitDomainEvent`
 */
import { Request, Response } from 'express';
import { pool } from '../../config/db';
import { v4 as uuidv4 } from 'uuid';
import { seedFootfallData } from '../../database/seeds/seed-footfall-taxonomies';
import {
  extractAuthHeader,
  fetchOrgBranches,
  findBranchInList,
  emitDomainEvent
} from '../../utils/serviceClients';

/**
 * Fires a non-blocking internal webhook to `imago-finance-service` to upsert the retail brand
 * as an OEM party in the finance ledger. Skips in production if `INTERNAL_SERVICE_SECRET` is unset.
 *
 * @param brand - Brand identifier, uppercase code, and display name
 */
const syncRetailBrandToFinance = (brand: { id: string; code: string; name: string }) => {
  const financeUrl = process.env.FINANCE_SERVICE_URL || 'http://127.0.0.1:4009';
  const secret = process.env.INTERNAL_SERVICE_SECRET || (process.env.NODE_ENV === 'production' ? '' : 'imago_internal_mesh_secret_2026');
  if (!secret) {
    console.error('[Catalog -> Finance OEM Sync] INTERNAL_SERVICE_SECRET is required in production.');
    return;
  }
  fetch(`${financeUrl}/api/finance/internal/parties/upsert-oem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-internal-secret': secret },
    body: JSON.stringify({
      source_module: 'RETAIL_CATALOG_BRAND',
      external_entity_id: brand.id,
      external_code: brand.code,
      external_name: brand.name
    })
  }).catch((err: any) => {
    console.warn('[Catalog -> Finance OEM Sync] Non-fatal webhook error:', err?.message || err);
  });
};

// ==============================================================================
// 1. BRAND MASTER CONTROLLER
// ==============================================================================

/**
 * Lists retail brands, filtering to active brands by default unless `include_inactive=true`.
 *
 * @param req - Express request with optional `include_inactive` and `tier` query params
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` ordered by `display_order`, `name`
 * @throws {500} On database query failure
 */
export const getBrands = async (req: Request, res: Response) => {
  try {
    const { include_inactive, tier } = req.query;
    let query = 'SELECT * FROM retail_brand_master';
    const conditions: string[] = [];
    const params: any[] = [];

    if (!include_inactive || include_inactive !== 'true') {
      conditions.push('is_active = TRUE');
    }
    if (tier) {
      conditions.push('tier = ?');
      params.push(tier);
    }
    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }
    query += ' ORDER BY display_order ASC, name ASC';

    const [rows] = await pool.query(query, params);
    res.json({ success: true, data: rows });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch brands', error: error.message });
  }
};

/**
 * Fetches a single retail brand by ID along with its count of active products.
 *
 * @param req - Express request with `params.id`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {404} When brand is not found
 * @throws {500} On database query failure
 */
export const getBrandById = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const [rows]: any = await pool.query('SELECT * FROM retail_brand_master WHERE id = ?', [id]);
    if (!rows[0]) {
      return res.status(404).json({ success: false, message: 'Brand not found' });
    }
    const [prodCount]: any = await pool.query('SELECT COUNT(*) as count FROM retail_product_master WHERE brand_id = ? AND is_active = TRUE', [id]);
    res.json({ success: true, data: { ...rows[0], active_products_count: prodCount[0]?.count || 0 } });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch brand', error: error.message });
  }
};

/**
 * Creates a new retail brand (normalizing `code` to uppercase) and syncs it to Finance OEM parties.
 *
 * @param req - Express request with `body.code`, `body.name`, and optional `tier`, `category_focus`, `logo_url`, `display_order`
 * @param res - Express response object
 * @returns HTTP 201 with created brand record
 * @throws {400} When `code` or `name` is missing
 * @throws {409} On duplicate brand code or name (`ER_DUP_ENTRY`)
 * @throws {500} On database failure
 */
export const createBrand = async (req: Request, res: Response) => {
  try {
    const { code, name, tier, category_focus, logo_url, display_order } = req.body;
    if (!code || !name) {
      return res.status(400).json({ success: false, message: 'Brand code and name are required' });
    }

    const id = uuidv4();
    await pool.query(
      `INSERT INTO retail_brand_master (id, code, name, tier, category_focus, logo_url, display_order, is_active)
       VALUES (?, UPPER(?), ?, ?, ?, ?, ?, TRUE)`,
      [id, code.trim(), name.trim(), tier || 'PREMIUM', category_focus || null, logo_url || null, display_order || 0]
    );

    const [created]: any = await pool.query('SELECT * FROM retail_brand_master WHERE id = ?', [id]);
    if (created[0]) {
      syncRetailBrandToFinance(created[0]);
    }
    res.status(201).json({ success: true, message: 'Brand created successfully', data: created[0] });
  } catch (error: any) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'Brand code or name already exists' });
    }
    res.status(500).json({ success: false, message: 'Failed to create brand', error: error.message });
  }
};

/**
 * Updates a retail brand, cascades `brand_name` changes to `retail_product_master`, and syncs
 * the updated brand to Finance OEM parties.
 *
 * @param req - Express request with `params.id` and updatable brand fields
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` with updated brand
 * @throws {404} When brand is not found
 * @throws {500} On database failure
 */
export const updateBrand = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, tier, category_focus, logo_url, display_order, is_active } = req.body;

    const [existing]: any = await pool.query('SELECT * FROM retail_brand_master WHERE id = ?', [id]);
    if (!existing[0]) {
      return res.status(404).json({ success: false, message: 'Brand not found' });
    }

    await pool.query(
      `UPDATE retail_brand_master 
       SET name = COALESCE(?, name),
           tier = COALESCE(?, tier),
           category_focus = COALESCE(?, category_focus),
           logo_url = COALESCE(?, logo_url),
           display_order = COALESCE(?, display_order),
           is_active = COALESCE(?, is_active)
       WHERE id = ?`,
      [name, tier, category_focus, logo_url, display_order, is_active, id]
    );

    // If brand name changed, cascade update denormalized brand_name in retail_product_master
    if (name && name !== existing[0].name) {
      await pool.query('UPDATE retail_product_master SET brand_name = ? WHERE brand_id = ?', [name, id]);
    }

    const [updated]: any = await pool.query('SELECT * FROM retail_brand_master WHERE id = ?', [id]);
    if (updated[0]) {
      syncRetailBrandToFinance(updated[0]);
    }
    res.json({ success: true, message: 'Brand updated successfully', data: updated[0] });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to update brand', error: error.message });
  }
};

/**
 * Deletes a retail brand permanently, or soft-deactivates it (`is_active = FALSE`) if any
 * products in `retail_product_master` reference it.
 *
 * @param req - Express request with `params.id`
 * @param res - Express response object
 * @returns JSON confirmation message
 * @throws {500} On database failure
 */
export const deleteBrand = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const [prods]: any = await pool.query('SELECT COUNT(*) as count FROM retail_product_master WHERE brand_id = ?', [id]);
    if (prods[0]?.count > 0) {
      // Soft-delete if products exist
      await pool.query('UPDATE retail_brand_master SET is_active = FALSE WHERE id = ?', [id]);
      return res.json({ success: true, message: 'Brand deactivated because it contains associated products' });
    }
    await pool.query('DELETE FROM retail_brand_master WHERE id = ?', [id]);
    res.json({ success: true, message: 'Brand deleted permanently' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to delete brand', error: error.message });
  }
};

// ==============================================================================
// 2. CATEGORY MASTER CONTROLLER
// ==============================================================================

/**
 * Lists retail categories with optional `include_inactive`, `kiosk_only`, and `catalog_only` filters.
 *
 * @param req - Express request with optional boolean query flags
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` ordered by `display_order`, `name`
 * @throws {500} On database failure
 */
export const getCategories = async (req: Request, res: Response) => {
  try {
    const { include_inactive, kiosk_only, catalog_only } = req.query;
    let query = 'SELECT * FROM retail_category_master WHERE 1=1';
    if (!include_inactive || include_inactive !== 'true') {
      query += ' AND is_active = TRUE';
    }
    if (kiosk_only === 'true') {
      query += ' AND is_allowed_in_kiosk = TRUE';
    }
    if (catalog_only === 'true') {
      query += ' AND is_allowed_in_catalog = TRUE';
    }
    query += ' ORDER BY display_order ASC, name ASC';

    const [rows] = await pool.query(query);
    res.json({ success: true, data: rows });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch categories', error: error.message });
  }
};

/**
 * Creates a new retail category with kiosk and catalog visibility flags.
 *
 * @param req - Express request with `body.code`, `body.name`, and optional display/visibility flags
 * @param res - Express response object
 * @returns HTTP 201 with created category record
 * @throws {400} When `code` or `name` is missing
 * @throws {409} On duplicate category code or name
 * @throws {500} On database failure
 */
export const createCategory = async (req: Request, res: Response) => {
  try {
    const { code, name, icon, display_order, is_allowed_in_kiosk, is_allowed_in_catalog } = req.body;
    if (!code || !name) {
      return res.status(400).json({ success: false, message: 'Category code and name are required' });
    }

    const id = uuidv4();
    await pool.query(
      `INSERT INTO retail_category_master (id, code, name, icon, display_order, is_active, is_allowed_in_kiosk, is_allowed_in_catalog)
       VALUES (?, UPPER(?), ?, ?, ?, TRUE, ?, ?)`,
      [
        id,
        code.trim(),
        name.trim(),
        icon || 'Tag',
        display_order || 0,
        is_allowed_in_kiosk !== undefined ? Boolean(is_allowed_in_kiosk) : false,
        is_allowed_in_catalog !== undefined ? Boolean(is_allowed_in_catalog) : true
      ]
    );

    const [created]: any = await pool.query('SELECT * FROM retail_category_master WHERE id = ?', [id]);
    res.status(201).json({ success: true, message: 'Category created successfully', data: created[0] });
  } catch (error: any) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'Category code or name already exists' });
    }
    res.status(500).json({ success: false, message: 'Failed to create category', error: error.message });
  }
};

/**
 * Updates a retail category and cascades `category_name` changes to `retail_product_master`.
 *
 * @param req - Express request with `params.id` and updatable category fields
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` with updated category
 * @throws {404} When category is not found
 * @throws {500} On database failure
 */
export const updateCategory = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, icon, display_order, is_active, is_allowed_in_kiosk, is_allowed_in_catalog } = req.body;

    const [existing]: any = await pool.query('SELECT * FROM retail_category_master WHERE id = ?', [id]);
    if (!existing[0]) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    await pool.query(
      `UPDATE retail_category_master
       SET name = COALESCE(?, name),
           icon = COALESCE(?, icon),
           display_order = COALESCE(?, display_order),
           is_active = COALESCE(?, is_active),
           is_allowed_in_kiosk = COALESCE(?, is_allowed_in_kiosk),
           is_allowed_in_catalog = COALESCE(?, is_allowed_in_catalog)
       WHERE id = ?`,
      [
        name,
        icon,
        display_order,
        is_active,
        is_allowed_in_kiosk !== undefined ? Boolean(is_allowed_in_kiosk) : null,
        is_allowed_in_catalog !== undefined ? Boolean(is_allowed_in_catalog) : null,
        id
      ]
    );

    if (name && name !== existing[0].name) {
      await pool.query('UPDATE retail_product_master SET category_name = ? WHERE category_id = ?', [name, id]);
    }

    const [updated]: any = await pool.query('SELECT * FROM retail_category_master WHERE id = ?', [id]);
    res.json({ success: true, message: 'Category updated successfully', data: updated[0] });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to update category', error: error.message });
  }
};

/**
 * Deletes a category permanently, or soft-deactivates it if associated products exist.
 *
 * @param req - Express request with `params.id`
 * @param res - Express response object
 * @returns JSON confirmation message
 * @throws {500} On database failure
 */
export const deleteCategory = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const [prods]: any = await pool.query('SELECT COUNT(*) as count FROM retail_product_master WHERE category_id = ?', [id]);
    if (prods[0]?.count > 0) {
      await pool.query('UPDATE retail_category_master SET is_active = FALSE WHERE id = ?', [id]);
      return res.json({ success: true, message: 'Category deactivated because it contains associated products' });
    }
    await pool.query('DELETE FROM retail_category_master WHERE id = ?', [id]);
    res.json({ success: true, message: 'Category deleted permanently' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to delete category', error: error.message });
  }
};

// ==============================================================================
// 3. REASON TAXONOMIES CONTROLLER
// ==============================================================================

/**
 * Lists lost-opportunity reason taxonomies, optionally filtered by `category` and `include_inactive`.
 *
 * @param req - Express request with optional `category` and `include_inactive` query params
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {500} On database failure
 */
export const getTaxonomies = async (req: Request, res: Response) => {
  try {
    const { category, include_inactive } = req.query;
    let query = 'SELECT * FROM retail_reason_taxonomies';
    const conditions: string[] = [];
    const params: any[] = [];

    if (!include_inactive || include_inactive !== 'true') {
      conditions.push('is_active = TRUE');
    }
    if (category) {
      conditions.push('category = ?');
      params.push(category);
    }
    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }
    query += ' ORDER BY category ASC, display_order ASC';

    const [rows] = await pool.query(query, params);
    res.json({ success: true, data: rows });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch taxonomies', error: error.message });
  }
};

/**
 * Creates a new lost-opportunity reason taxonomy with UI prompt flags (`requires_competitor_info`,
 * `requires_sku_info`, `requires_price_diff`).
 *
 * @param req - Express request with `category`, `code`, `label`, and prompt flags
 * @param res - Express response object
 * @returns HTTP 201 with created taxonomy record
 * @throws {400} When `category`, `code`, or `label` is missing
 * @throws {409} On duplicate taxonomy code
 * @throws {500} On database failure
 */
export const createTaxonomy = async (req: Request, res: Response) => {
  try {
    const { category, code, label, requires_competitor_info, requires_sku_info, requires_price_diff, display_order } = req.body;
    if (!category || !code || !label) {
      return res.status(400).json({ success: false, message: 'Category, code, and label are required' });
    }

    const id = uuidv4();
    await pool.query(
      `INSERT INTO retail_reason_taxonomies (id, category, code, label, requires_competitor_info, requires_sku_info, requires_price_diff, display_order, is_active)
       VALUES (?, ?, UPPER(?), ?, ?, ?, ?, ?, TRUE)`,
      [
        id,
        category,
        code.trim(),
        label.trim(),
        Boolean(requires_competitor_info),
        Boolean(requires_sku_info),
        Boolean(requires_price_diff),
        display_order || 0
      ]
    );

    const [created]: any = await pool.query('SELECT * FROM retail_reason_taxonomies WHERE id = ?', [id]);
    res.status(201).json({ success: true, message: 'Reason taxonomy created', data: created[0] });
  } catch (error: any) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'Taxonomy code already exists' });
    }
    res.status(500).json({ success: false, message: 'Failed to create taxonomy', error: error.message });
  }
};

/**
 * Updates an existing lost-opportunity reason taxonomy.
 *
 * @param req - Express request with `params.id` and updatable taxonomy fields
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {500} On database failure
 */
export const updateTaxonomy = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { label, category, requires_competitor_info, requires_sku_info, requires_price_diff, display_order, is_active } = req.body;

    await pool.query(
      `UPDATE retail_reason_taxonomies
       SET label = COALESCE(?, label),
           category = COALESCE(?, category),
           requires_competitor_info = COALESCE(?, requires_competitor_info),
           requires_sku_info = COALESCE(?, requires_sku_info),
           requires_price_diff = COALESCE(?, requires_price_diff),
           display_order = COALESCE(?, display_order),
           is_active = COALESCE(?, is_active)
       WHERE id = ?`,
      [label, category, requires_competitor_info, requires_sku_info, requires_price_diff, display_order, is_active, id]
    );

    const [updated]: any = await pool.query('SELECT * FROM retail_reason_taxonomies WHERE id = ?', [id]);
    res.json({ success: true, message: 'Taxonomy updated successfully', data: updated[0] });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to update taxonomy', error: error.message });
  }
};

/**
 * Soft-deactivates a lost-opportunity reason taxonomy (`is_active = FALSE`).
 *
 * @param req - Express request with `params.id`
 * @param res - Express response object
 * @returns JSON confirmation message
 * @throws {500} On database failure
 */
export const deleteTaxonomy = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await pool.query('UPDATE retail_reason_taxonomies SET is_active = FALSE WHERE id = ?', [id]);
    res.json({ success: true, message: 'Reason taxonomy deactivated' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to delete taxonomy', error: error.message });
  }
};

// ==============================================================================
// 4. PRODUCT MASTER CONTROLLER
// ==============================================================================

/**
 * Lists products from `retail_product_master` joined with brand logo and category icon,
 * supporting `brand_id`, `category_id`, `search`, `include_inactive`, `limit`, and `offset`.
 *
 * @param req - Express request with filter and pagination query params
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {500} On database failure
 */
export const getProducts = async (req: Request, res: Response) => {
  try {
    const { brand_id, category_id, search, include_inactive, limit = '100', offset = '0' } = req.query;
    let query = `
      SELECT p.*, b.logo_url as brand_logo, c.icon as category_icon
      FROM retail_product_master p
      JOIN retail_brand_master b ON p.brand_id = b.id
      JOIN retail_category_master c ON p.category_id = c.id
    `;
    const conditions: string[] = [];
    const params: any[] = [];

    if (!include_inactive || include_inactive !== 'true') {
      conditions.push('p.is_active = TRUE');
    }
    if (brand_id) {
      conditions.push('p.brand_id = ?');
      params.push(brand_id);
    }
    if (category_id) {
      conditions.push('p.category_id = ?');
      params.push(category_id);
    }
    if (search) {
      conditions.push('(p.model_name LIKE ? OR p.brand_name LIKE ? OR p.default_variant LIKE ? OR p.sku_code LIKE ?)');
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }

    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }
    query += ' ORDER BY p.brand_name ASC, p.model_name ASC LIMIT ? OFFSET ?';
    params.push(parseInt(limit as string, 10), parseInt(offset as string, 10));

    const [rows] = await pool.query(query, params);
    res.json({ success: true, data: rows });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch products', error: error.message });
  }
};

/**
 * Fetches a single product by ID with joined brand and category metadata.
 *
 * @param req - Express request with `params.id`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {404} When product is not found
 * @throws {500} On database failure
 */
export const getProductById = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const [rows]: any = await pool.query(
      `SELECT p.*, b.name as brand_name, b.logo_url as brand_logo, c.name as category_name, c.icon as category_icon
       FROM retail_product_master p
       JOIN retail_brand_master b ON p.brand_id = b.id
       JOIN retail_category_master c ON p.category_id = c.id
       WHERE p.id = ?`,
      [id]
    );
    if (!rows[0]) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    res.json({ success: true, data: rows[0] });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch product', error: error.message });
  }
};

/**
 * Creates a new product/SKU in `retail_product_master`, auto-generating a canonical `SKU-...`
 * code if omitted, enforcing stock-threshold ordering (`min <= reorder <= max`), defaulting
 * `cost_price` to 82% of MSRP when omitted, and publishing `catalog.sku.upserted` to the EventBus.
 *
 * @param req - Express request with `brand_id`, `category_id`, `model_name`, pricing, stock, and buyback fields
 * @param res - Express response object
 * @returns HTTP 201 with created product record
 * @throws {400} When required fields or foreign keys (`brand_id`, `category_id`) are invalid
 * @throws {409} On duplicate SKU or model name
 * @throws {500} On database failure
 */
export const createProduct = async (req: Request, res: Response) => {
  try {
    const {
      brand_id,
      category_id,
      model_name,
      sku_code,
      default_variant,
      variant_attributes_json,
      tracking_type = 'SERIALIZED_IMEI',
      hsn_code = '85171300',
      gst_rate_pct = 18.00,
      msrp,
      cost_price,
      default_min_stock,
      default_reorder_point,
      default_target_max,
      grade_a_price,
      grade_b_price,
      grade_c_price,
      grade_d_price,
      grade_a_resale_price,
      grade_b_resale_price,
      grade_c_resale_price,
      grade_d_resale_price,
      is_active,
      is_buyback_allowed
    } = req.body;

    if (!brand_id || !category_id || !model_name) {
      return res.status(400).json({ success: false, message: 'brand_id, category_id, and model_name are required' });
    }

    const [brandRows]: any = await pool.query('SELECT name FROM retail_brand_master WHERE id = ?', [brand_id]);
    if (!brandRows[0]) {
      return res.status(400).json({ success: false, message: 'Invalid brand_id' });
    }

    const [catRows]: any = await pool.query('SELECT code, name FROM retail_category_master WHERE id = ?', [category_id]);
    if (!catRows[0]) {
      return res.status(400).json({ success: false, message: 'Invalid category_id' });
    }

    const brandName = brandRows[0].name;
    const catCode = catRows[0].code;
    const catName = catRows[0].name;

    // Generate or clean SKU code
    let finalSku = (sku_code || '').trim().toUpperCase();
    if (!finalSku) {
      const bCode = brandName.substring(0, 4).toUpperCase().replace(/[^A-Z0-9]/g, '');
      const mCode = model_name.toUpperCase().replace(/[^A-Z0-9]/g, '').substring(0, 10);
      const vCode = (default_variant || '').toUpperCase().replace(/[^A-Z0-9]/g, '').substring(0, 4);
      finalSku = `SKU-${bCode}-${mCode}${vCode ? '-' + vCode : ''}`;
    }

    const targetCost = cost_price !== undefined ? parseFloat(cost_price) : Math.round(parseFloat(msrp || 0) * 0.82);
    const targetMsrp = parseFloat(msrp || 0);
    const targetGst = parseFloat(gst_rate_pct || 18.00);
    const targetMinStock = Math.max(0, parseInt(default_min_stock ?? 0, 10) || 0);
    const targetReorderPoint = Math.max(targetMinStock, parseInt(default_reorder_point ?? targetMinStock, 10) || 0);
    const targetMaxQty = Math.max(targetReorderPoint, parseInt(default_target_max ?? 0, 10) || 0);
    const targetActive = is_active !== undefined ? (is_active === true || is_active === 1 || is_active === 'true') : true;

    const gaBuy = grade_a_price !== undefined ? parseFloat(grade_a_price) : 0;
    const gbBuy = grade_b_price !== undefined ? parseFloat(grade_b_price) : 0;
    const gcBuy = grade_c_price !== undefined ? parseFloat(grade_c_price) : 0;
    const gdBuy = grade_d_price !== undefined ? parseFloat(grade_d_price) : 0;
    const gaResale = grade_a_resale_price !== undefined ? parseFloat(grade_a_resale_price) : 0;
    const gbResale = grade_b_resale_price !== undefined ? parseFloat(grade_b_resale_price) : 0;
    const gcResale = grade_c_resale_price !== undefined ? parseFloat(grade_c_resale_price) : 0;
    const gdResale = grade_d_resale_price !== undefined ? parseFloat(grade_d_resale_price) : 0;

    const targetBuyback = is_buyback_allowed !== undefined ? (is_buyback_allowed === true || is_buyback_allowed === 1 || is_buyback_allowed === 'true') : true;
    let parsedVariantAttrs: any = null;
    if (variant_attributes_json && typeof variant_attributes_json === 'object') {
      parsedVariantAttrs = Object.keys(variant_attributes_json).length > 0 ? variant_attributes_json : null;
    } else if (typeof variant_attributes_json === 'string' && variant_attributes_json.trim()) {
      try { parsedVariantAttrs = JSON.parse(variant_attributes_json); } catch { parsedVariantAttrs = null; }
    }

    const id = uuidv4();
    await pool.query(
      `INSERT INTO retail_product_master (id, brand_id, brand_name, category_id, category_name, model_name, sku_code, default_variant, variant_attributes_json, tracking_type, hsn_code, gst_rate_pct, msrp, cost_price, default_min_stock, default_reorder_point, default_target_max, grade_a_price, grade_b_price, grade_c_price, grade_d_price, grade_a_resale_price, grade_b_resale_price, grade_c_resale_price, grade_d_resale_price, is_active, is_buyback_allowed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        brand_id,
        brandName,
        category_id,
        catName,
        model_name.trim(),
        finalSku,
        default_variant || null,
        parsedVariantAttrs ? JSON.stringify(parsedVariantAttrs) : null,
        tracking_type,
        hsn_code,
        targetGst,
        targetMsrp,
        targetCost,
        targetMinStock,
        targetReorderPoint,
        targetMaxQty,
        gaBuy,
        gbBuy,
        gcBuy,
        gdBuy,
        gaResale,
        gbResale,
        gcResale,
        gdResale,
        targetActive,
        targetBuyback
      ]
    );

    // Emit catalog.sku.upserted onto distributed Redis Stream EventBus (Phase 2 Zero-Breakage SSOT)
    try {
      const { getEventBus } = require('@image-mobiles-and-computers/event-bus');
      void getEventBus().publish('catalog.sku.upserted', {
        skuCode: finalSku,
        productId: id,
        brandId: brand_id,
        categoryId: category_id,
        brandName,
        categoryCode: catCode,
        modelName: model_name + (default_variant ? ' ' + default_variant : ''),
        variantAttributesJson: parsedVariantAttrs,
        trackingType: tracking_type,
        hsnCode: hsn_code,
        gstRatePct: targetGst,
        mrp: targetMsrp,
        costPriceTarget: targetCost,
        defaultMinStock: targetMinStock,
        defaultReorderPoint: targetReorderPoint,
        defaultTargetMax: targetMaxQty
      });
    } catch {
      // Non-blocking
    }

    const [created]: any = await pool.query('SELECT * FROM retail_product_master WHERE id = ?', [id]);
    res.status(201).json({ success: true, message: 'Product created and synced to inventory catalog successfully', data: created[0] });
  } catch (error: any) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'A product with this SKU or Model Name already exists' });
    }
    res.status(500).json({ success: false, message: 'Failed to create product', error: error.message });
  }
};

/**
 * Updates an existing product/SKU in `retail_product_master`, maintaining denormalized
 * `brand_name` / `category_name` consistency and stock-threshold invariants
 * (`min <= reorder <= max`), and publishes `catalog.sku.upserted` to the EventBus.
 *
 * @param req - Express request with `params.id` and updatable product fields
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` with updated product
 * @throws {404} When product is not found
 * @throws {500} On database failure
 */
export const updateProduct = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      brand_id,
      category_id,
      model_name,
      sku_code,
      default_variant,
      variant_attributes_json,
      tracking_type,
      hsn_code,
      gst_rate_pct,
      msrp,
      cost_price,
      default_min_stock,
      default_reorder_point,
      default_target_max,
      grade_a_price,
      grade_b_price,
      grade_c_price,
      grade_d_price,
      grade_a_resale_price,
      grade_b_resale_price,
      grade_c_resale_price,
      grade_d_resale_price,
      is_active,
      is_buyback_allowed
    } = req.body;

    const [existing]: any = await pool.query('SELECT * FROM retail_product_master WHERE id = ?', [id]);
    if (!existing[0]) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    let brandName = existing[0].brand_name;
    if (brand_id && brand_id !== existing[0].brand_id) {
      const [brandRows]: any = await pool.query('SELECT name FROM retail_brand_master WHERE id = ?', [brand_id]);
      if (brandRows[0]) brandName = brandRows[0].name;
    }

    let categoryName = existing[0].category_name;
    let categoryCode = 'SMARTPHONES';
    const targetCatId = category_id || existing[0].category_id;
    const [catRows]: any = await pool.query('SELECT code, name FROM retail_category_master WHERE id = ?', [targetCatId]);
    if (catRows[0]) {
      categoryCode = catRows[0].code;
      categoryName = catRows[0].name;
    }

    const finalSku = (sku_code !== undefined ? sku_code.trim().toUpperCase() : existing[0].sku_code);
    const finalTracking = tracking_type || existing[0].tracking_type || 'SERIALIZED_IMEI';
    const finalHsn = hsn_code || existing[0].hsn_code || '85171300';
    const finalGst = gst_rate_pct !== undefined ? parseFloat(gst_rate_pct) : existing[0].gst_rate_pct;
    const finalMsrp = msrp !== undefined ? parseFloat(msrp) : existing[0].msrp;
    const finalCost = cost_price !== undefined ? parseFloat(cost_price) : existing[0].cost_price;
    const finalMinStock = default_min_stock !== undefined ? Math.max(0, parseInt(default_min_stock, 10) || 0) : Number(existing[0].default_min_stock || 0);
    const finalReorderPoint = default_reorder_point !== undefined ? Math.max(finalMinStock, parseInt(default_reorder_point, 10) || 0) : Number(existing[0].default_reorder_point || 0);
    const finalTargetMax = default_target_max !== undefined ? Math.max(finalReorderPoint, parseInt(default_target_max, 10) || 0) : Number(existing[0].default_target_max || 0);
    const finalModel = model_name !== undefined ? model_name : existing[0].model_name;
    const finalVariant = default_variant !== undefined ? default_variant : existing[0].default_variant;
    let finalVariantAttrs: any = existing[0].variant_attributes_json ?? null;
    if (typeof finalVariantAttrs === 'string') {
      try { finalVariantAttrs = JSON.parse(finalVariantAttrs); } catch { finalVariantAttrs = null; }
    }
    if (variant_attributes_json !== undefined) {
      if (variant_attributes_json && typeof variant_attributes_json === 'object') {
        finalVariantAttrs = Object.keys(variant_attributes_json).length > 0 ? variant_attributes_json : null;
      } else if (typeof variant_attributes_json === 'string' && variant_attributes_json.trim()) {
        try { finalVariantAttrs = JSON.parse(variant_attributes_json); } catch {}
      } else {
        finalVariantAttrs = null;
      }
    }

    const finalGaBuy = grade_a_price !== undefined ? parseFloat(grade_a_price) : existing[0].grade_a_price;
    const finalGbBuy = grade_b_price !== undefined ? parseFloat(grade_b_price) : existing[0].grade_b_price;
    const finalGcBuy = grade_c_price !== undefined ? parseFloat(grade_c_price) : existing[0].grade_c_price;
    const finalGdBuy = grade_d_price !== undefined ? parseFloat(grade_d_price) : existing[0].grade_d_price;
    const finalGaResale = grade_a_resale_price !== undefined ? parseFloat(grade_a_resale_price) : existing[0].grade_a_resale_price;
    const finalGbResale = grade_b_resale_price !== undefined ? parseFloat(grade_b_resale_price) : existing[0].grade_b_resale_price;
    const finalGcResale = grade_c_resale_price !== undefined ? parseFloat(grade_c_resale_price) : existing[0].grade_c_resale_price;
    const finalGdResale = grade_d_resale_price !== undefined ? parseFloat(grade_d_resale_price) : existing[0].grade_d_resale_price;

    await pool.query(
      `UPDATE retail_product_master
       SET brand_id = COALESCE(?, brand_id),
           brand_name = ?,
           category_id = COALESCE(?, category_id),
           category_name = ?,
           model_name = COALESCE(?, model_name),
           sku_code = COALESCE(?, sku_code),
           default_variant = COALESCE(?, default_variant),
           variant_attributes_json = ?,
           tracking_type = COALESCE(?, tracking_type),
           hsn_code = COALESCE(?, hsn_code),
           gst_rate_pct = COALESCE(?, gst_rate_pct),
           msrp = COALESCE(?, msrp),
           cost_price = COALESCE(?, cost_price),
           default_min_stock = ?,
           default_reorder_point = ?,
           default_target_max = ?,
           grade_a_price = COALESCE(?, grade_a_price),
           grade_b_price = COALESCE(?, grade_b_price),
           grade_c_price = COALESCE(?, grade_c_price),
           grade_d_price = COALESCE(?, grade_d_price),
           grade_a_resale_price = COALESCE(?, grade_a_resale_price),
           grade_b_resale_price = COALESCE(?, grade_b_resale_price),
           grade_c_resale_price = COALESCE(?, grade_c_resale_price),
           grade_d_resale_price = COALESCE(?, grade_d_resale_price),
           is_active = COALESCE(?, is_active),
           is_buyback_allowed = COALESCE(?, is_buyback_allowed)
       WHERE id = ?`,
      [
        brand_id,
        brandName,
        category_id,
        categoryName,
        finalModel,
        finalSku,
        finalVariant,
        finalVariantAttrs ? JSON.stringify(finalVariantAttrs) : null,
        finalTracking,
        finalHsn,
        finalGst,
        finalMsrp,
        finalCost,
        finalMinStock,
        finalReorderPoint,
        finalTargetMax,
        finalGaBuy,
        finalGbBuy,
        finalGcBuy,
        finalGdBuy,
        finalGaResale,
        finalGbResale,
        finalGcResale,
        finalGdResale,
        is_active,
        is_buyback_allowed,
        id
      ]
    );

    // Emit catalog.sku.upserted onto distributed Redis Stream EventBus (Phase 2 Zero-Breakage SSOT)
    try {
      const { getEventBus } = require('@image-mobiles-and-computers/event-bus');
      void getEventBus().publish('catalog.sku.upserted', {
        skuCode: finalSku,
        productId: id,
        brandId: brand_id || existing[0].brand_id,
        categoryId: category_id || existing[0].category_id,
        brandName,
        categoryCode,
        modelName: finalModel + (finalVariant ? ' ' + finalVariant : ''),
        variantAttributesJson: finalVariantAttrs,
        trackingType: finalTracking,
        hsnCode: finalHsn,
        gstRatePct: finalGst,
        mrp: finalMsrp,
        costPriceTarget: finalCost,
        defaultMinStock: finalMinStock,
        defaultReorderPoint: finalReorderPoint,
        defaultTargetMax: finalTargetMax
      });
    } catch {
      // Non-blocking
    }

    const [updated]: any = await pool.query('SELECT * FROM retail_product_master WHERE id = ?', [id]);
    res.json({ success: true, message: 'Product updated and synced to inventory catalog successfully', data: updated[0] });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to update product', error: error.message });
  }
};

/**
 * Deletes a product permanently (and emits `catalog.sku.deleted`), or soft-deactivates it
 * (`is_active = FALSE`) if referenced by `retail_lost_opportunities`.
 *
 * @param req - Express request with `params.id`
 * @param res - Express response object
 * @returns JSON confirmation message
 * @throws {500} On database failure
 */
export const deleteProduct = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    // Check if any loss record references it
    const [losses]: any = await pool.query('SELECT COUNT(*) as count FROM retail_lost_opportunities WHERE product_id = ?', [id]);
    if (losses[0]?.count > 0) {
      await pool.query('UPDATE retail_product_master SET is_active = FALSE WHERE id = ?', [id]);
      return res.json({ success: true, message: 'Product deactivated because it has associated lost-opportunity records' });
    }
    await pool.query('DELETE FROM retail_product_master WHERE id = ?', [id]);
    emitDomainEvent('catalog.sku.deleted', { productId: id });
    res.json({ success: true, message: 'Product deleted permanently' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to delete product', error: error.message });
  }
};

// ==============================================================================
// 5. SUPER ADMIN RESET / RE-SYNC CATALOG FROM JSON MASTER
// ==============================================================================

/**
 * Super Admin endpoint to re-sync master brands, categories, taxonomies, and products from
 * JSON seed definitions (`skipSample: true`).
 *
 * @param req - Express request
 * @param res - Express response object
 * @returns JSON confirmation message
 * @throws {500} On seed execution failure
 */
export const resetMasterCatalog = async (req: Request, res: Response) => {
  try {
    console.log('[Catalog Controller] Super Admin requested master seed reset/sync...');
    await seedFootfallData({ skipSample: true });
    res.json({ success: true, message: 'Master brands, categories, taxonomies, and products re-synced successfully from JSON definitions' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to reset master catalog', error: error.message });
  }
};

// ==============================================================================
// 6. ADD-ON & WARRANTY SERVICES MASTER CRUD
// ==============================================================================

/**
 * Lists warranty and protection add-on plans from `retail_addon_services`, optionally filtered
 * by `include_inactive` and `category_focus` (always including `ALL` focus plans).
 *
 * @param req - Express request with optional `include_inactive` and `category_focus` query params
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {500} On database failure
 */
export const getAddons = async (req: Request, res: Response) => {
  try {
    const includeInactive = req.query.include_inactive === 'true';
    const categoryFocus = req.query.category_focus as string;

    let query = 'SELECT * FROM retail_addon_services';
    const params: any[] = [];
    const conditions: string[] = [];

    if (!includeInactive) {
      conditions.push('is_active = TRUE');
    }

    if (categoryFocus && categoryFocus !== 'ALL') {
      conditions.push('(category_focus = ? OR category_focus = "ALL")');
      params.push(categoryFocus);
    }

    if (conditions.length > 0) {
      query += ` WHERE ${conditions.join(' AND ')}`;
    }

    query += ' ORDER BY display_order ASC, name ASC';

    const [rows]: any = await pool.query(query, params);
    res.json({ success: true, data: rows });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch add-on plans', error: error.message });
  }
};

/**
 * Fetches a single add-on warranty/service plan by ID.
 *
 * @param req - Express request with `params.id`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {404} When add-on plan is not found
 * @throws {500} On database failure
 */
export const getAddonById = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const [rows]: any = await pool.query('SELECT * FROM retail_addon_services WHERE id = ?', [id]);
    if (!rows[0]) {
      return res.status(404).json({ success: false, message: 'Add-on plan not found' });
    }
    res.json({ success: true, data: rows[0] });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch add-on plan', error: error.message });
  }
};

/**
 * Creates a new add-on warranty/service plan in `retail_addon_services`.
 *
 * @param req - Express request with `code`, `name`, and optional `category_focus`, `description`, `price`, `display_order`, `is_active`
 * @param res - Express response object
 * @returns HTTP 201 with created add-on record
 * @throws {400} When `code` or `name` is missing
 * @throws {409} On duplicate add-on code
 * @throws {500} On database failure
 */
export const createAddon = async (req: Request, res: Response) => {
  try {
    const { code, name, category_focus, description, price, display_order, is_active } = req.body;

    if (!code || !name) {
      return res.status(400).json({ success: false, message: 'Code and Name are required' });
    }

    const id = uuidv4();
    await pool.query(
      `INSERT INTO retail_addon_services (id, code, name, category_focus, description, price, is_active, display_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        code.trim().toUpperCase(),
        name.trim(),
        category_focus || 'ALL',
        description || null,
        price !== undefined ? parseFloat(price) : 0.00,
        is_active !== undefined ? Boolean(is_active) : true,
        display_order !== undefined ? parseInt(display_order, 10) : 0
      ]
    );

    const [created]: any = await pool.query('SELECT * FROM retail_addon_services WHERE id = ?', [id]);
    res.status(201).json({ success: true, message: 'Add-on plan created successfully', data: created[0] });
  } catch (error: any) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'An add-on plan with this code already exists' });
    }
    res.status(500).json({ success: false, message: 'Failed to create add-on plan', error: error.message });
  }
};

/**
 * Updates an existing add-on warranty/service plan.
 *
 * @param req - Express request with `params.id` and updatable add-on fields
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {404} When add-on plan is not found
 * @throws {409} On duplicate add-on code
 * @throws {500} On database failure
 */
export const updateAddon = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { code, name, category_focus, description, price, is_active, display_order } = req.body;

    const [existing]: any = await pool.query('SELECT * FROM retail_addon_services WHERE id = ?', [id]);
    if (!existing[0]) {
      return res.status(404).json({ success: false, message: 'Add-on plan not found' });
    }

    await pool.query(
      `UPDATE retail_addon_services
       SET code = COALESCE(?, code),
           name = COALESCE(?, name),
           category_focus = COALESCE(?, category_focus),
           description = COALESCE(?, description),
           price = COALESCE(?, price),
           is_active = COALESCE(?, is_active),
           display_order = COALESCE(?, display_order)
       WHERE id = ?`,
      [
        code ? code.trim().toUpperCase() : null,
        name ? name.trim() : null,
        category_focus !== undefined ? category_focus : null,
        description !== undefined ? description : null,
        price !== undefined ? parseFloat(price) : null,
        is_active !== undefined ? Boolean(is_active) : null,
        display_order !== undefined ? parseInt(display_order, 10) : null,
        id
      ]
    );

    const [updated]: any = await pool.query('SELECT * FROM retail_addon_services WHERE id = ?', [id]);
    res.json({ success: true, message: 'Add-on plan updated successfully', data: updated[0] });
  } catch (error: any) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'An add-on plan with this code already exists' });
    }
    res.status(500).json({ success: false, message: 'Failed to update add-on plan', error: error.message });
  }
};

/**
 * Toggles the `is_active` boolean flag of an add-on warranty/service plan.
 *
 * @param req - Express request with `params.id`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {404} When add-on plan is not found
 * @throws {500} On database failure
 */
export const toggleAddonStatus = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await pool.query('UPDATE retail_addon_services SET is_active = NOT is_active WHERE id = ?', [id]);
    const [updated]: any = await pool.query('SELECT * FROM retail_addon_services WHERE id = ?', [id]);
    if (!updated[0]) {
      return res.status(404).json({ success: false, message: 'Add-on plan not found' });
    }
    res.json({ success: true, message: 'Status toggled successfully', data: updated[0] });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to toggle status', error: error.message });
  }
};

/**
 * Permanently deletes an add-on warranty/service plan by ID.
 *
 * @param req - Express request with `params.id`
 * @param res - Express response object
 * @returns JSON confirmation message
 * @throws {500} On database failure
 */
export const deleteAddon = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await pool.query('DELETE FROM retail_addon_services WHERE id = ?', [id]);
    res.json({ success: true, message: 'Add-on plan deleted permanently' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to delete add-on plan', error: error.message });
  }
};

/**
 * Lists hardware faults and symptoms from `retail_hardware_faults`, optionally filtered by
 * `categoryId` (UUID or category code) and `search` text.
 *
 * @param req - Express request with optional `categoryId` and `search` query params
 * @param res - Express response object
 * @returns JSON `{ success: true, count, data }`
 * @throws {500} On database failure
 */
// ── Hardware Faults & Symptoms Master (Track 32 Phase 6) ──
export const getHardwareFaults = async (req: Request, res: Response) => {
  try {
    const { categoryId, search } = req.query;
    let sql = `
      SELECT f.*, c.name as category_name, c.code as category_code
      FROM retail_hardware_faults f
      LEFT JOIN retail_category_master c ON f.category_id = c.id
      WHERE 1=1
    `;
    const params: any[] = [];
    if (categoryId && categoryId !== 'ALL') {
      sql += ' AND (f.category_id = ? OR c.code = ?)';
      params.push(categoryId, categoryId);
    }
    if (search) {
      sql += ' AND (f.fault_code LIKE ? OR f.fault_name LIKE ? OR f.typical_symptom LIKE ?)';
      const q = `%${search}%`;
      params.push(q, q, q);
    }
    sql += ' ORDER BY f.created_at ASC';
    const [rows]: any = await pool.query(sql, params);
    res.json({ success: true, count: rows.length, data: rows });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch hardware faults', error: error.message });
  }
};

/**
 * Fetches a single hardware fault definition by ID with joined category metadata.
 *
 * @param req - Express request with `params.id`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {404} When hardware fault is not found
 * @throws {500} On database failure
 */
export const getHardwareFaultById = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const [rows]: any = await pool.query(
      `SELECT f.*, c.name as category_name, c.code as category_code
       FROM retail_hardware_faults f
       LEFT JOIN retail_category_master c ON f.category_id = c.id
       WHERE f.id = ?`,
      [id]
    );
    if (!rows[0]) return res.status(404).json({ success: false, message: 'Hardware fault not found' });
    res.json({ success: true, data: rows[0] });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch fault', error: error.message });
  }
};

/**
 * Creates a new hardware fault definition in `retail_hardware_faults`.
 *
 * @param req - Express request with `fault_code`, `fault_name`, `category_id`, and optional `severity`, `typical_symptom`, `recommended_service_code`
 * @param res - Express response object
 * @returns HTTP 201 with created hardware fault record
 * @throws {400} When `fault_code`, `fault_name`, or `category_id` is missing
 * @throws {409} On duplicate `fault_code`
 * @throws {500} On database failure
 */
export const createHardwareFault = async (req: Request, res: Response) => {
  try {
    const { fault_code, fault_name, category_id, severity = 'MEDIUM', typical_symptom, recommended_service_code } = req.body;
    if (!fault_code || !fault_name || !category_id) {
      return res.status(400).json({ success: false, message: 'fault_code, fault_name, and category_id are mandatory' });
    }
    const id = `flt-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
    await pool.query(
      `INSERT INTO retail_hardware_faults (id, fault_code, fault_name, category_id, severity, typical_symptom, recommended_service_code, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
      [id, fault_code.toUpperCase().trim(), fault_name.trim(), category_id, severity, typical_symptom || null, recommended_service_code || null]
    );
    const [created]: any = await pool.query('SELECT * FROM retail_hardware_faults WHERE id = ?', [id]);
    res.status(201).json({ success: true, message: 'Hardware fault created successfully', data: created[0] });
  } catch (error: any) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'A fault with this code already exists' });
    }
    res.status(500).json({ success: false, message: 'Failed to create hardware fault', error: error.message });
  }
};

/**
 * Updates an existing hardware fault definition.
 *
 * @param req - Express request with `params.id` and updatable fault fields
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {500} On database failure
 */
export const updateHardwareFault = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { fault_code, fault_name, category_id, severity, typical_symptom, recommended_service_code, is_active } = req.body;
    await pool.query(
      `UPDATE retail_hardware_faults
       SET fault_code = COALESCE(?, fault_code),
           fault_name = COALESCE(?, fault_name),
           category_id = COALESCE(?, category_id),
           severity = COALESCE(?, severity),
           typical_symptom = COALESCE(?, typical_symptom),
           recommended_service_code = COALESCE(?, recommended_service_code),
           is_active = COALESCE(?, is_active),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [
        fault_code ? fault_code.toUpperCase().trim() : null,
        fault_name ? fault_name.trim() : null,
        category_id || null,
        severity || null,
        typical_symptom || null,
        recommended_service_code || null,
        is_active !== undefined ? Boolean(is_active) : null,
        id
      ]
    );
    const [updated]: any = await pool.query('SELECT * FROM retail_hardware_faults WHERE id = ?', [id]);
    res.json({ success: true, message: 'Hardware fault updated successfully', data: updated[0] });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to update hardware fault', error: error.message });
  }
};

/**
 * Permanently deletes a hardware fault definition by ID.
 *
 * @param req - Express request with `params.id`
 * @param res - Express response object
 * @returns JSON confirmation message
 * @throws {500} On database failure
 */
export const deleteHardwareFault = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await pool.query('DELETE FROM retail_hardware_faults WHERE id = ?', [id]);
    res.json({ success: true, message: 'Hardware fault deleted successfully' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to delete hardware fault', error: error.message });
  }
};

// ==============================================================================
// 7. SHOWROOM OEM BAYS & PLANOGRAM STANDARDS MASTER
// ==============================================================================

/** Default required audit photo angles when an OEM bay does not specify custom angles. */
const DEFAULT_PHOTO_ANGLES = ['Front View', 'Main OEM Bay', 'Accessory Wall', 'Cash Counter'];

/**
 * Lists showroom OEM bays and planogram standards joined with brand master and active OEM
 * contracts, enriched with resolved `branch_name` and normalized boolean/JSON fields.
 *
 * @param req - Express request with optional `branch_id`, `brand_id`, and `include_inactive`
 * @param res - Express response object
 * @returns JSON `{ success: true, count, data }`
 * @throws {500} On database or org-service failure
 */
export const getOemBays = async (req: Request, res: Response) => {
  try {
    const { branch_id, brand_id, include_inactive } = req.query;
    const conditions: string[] = [];
    const params: any[] = [];

    if (!include_inactive || include_inactive !== 'true') {
      conditions.push('ob.is_active = TRUE');
    }
    if (branch_id && branch_id !== 'ALL') {
      conditions.push('(ob.branch_id = ? OR br.code = ? OR br.id = ?)');
      params.push(branch_id, branch_id, branch_id);
    }
    if (brand_id && brand_id !== 'ALL') {
      conditions.push('(ob.brand_id = ? OR bm.code = ?)');
      params.push(brand_id, brand_id);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const [[rows], branches]: any = await Promise.all([
      pool.query(
        `SELECT
          ob.*,
          bm.code AS brand_code,
          bm.name AS brand_name,
          bm.tier AS brand_tier,
          bm.category_focus AS brand_category_focus,
          c.id AS contract_id,
          c.fiscal_quarter,
          c.rebate_percentage,
          c.care_attach_target_percent,
          c.mdf_per_unit
        FROM retail_oem_showroom_bays ob
        INNER JOIN retail_brand_master bm ON ob.brand_id = bm.id
        LEFT JOIN ho_brand_oem_contracts c ON (bm.id = c.brand_id AND c.is_active = 1)
        ${whereClause}
        ORDER BY ob.branch_id ASC, bm.display_order ASC, ob.bay_code ASC`,
        params
      ),
      fetchOrgBranches(extractAuthHeader(req))
    ]);

    /** OEM showroom bay rows enriched with resolved branch names and normalized boolean/JSON fields. */
    const parsed = (rows || []).map((r: any) => ({
      ...r,
      branch_name: findBranchInList(branches, r.branch_id)?.name || r.branch_id,
      requires_planogram_alignment: Boolean(r.requires_planogram_alignment),
      requires_mrp_price_tags: Boolean(r.requires_mrp_price_tags),
      requires_emi_rate_cards: Boolean(r.requires_emi_rate_cards),
      requires_lighting_signage: Boolean(r.requires_lighting_signage),
      is_active: Boolean(r.is_active),
      required_photo_angles: (() => {
        if (Array.isArray(r.required_photo_angles)) return r.required_photo_angles;
        if (typeof r.required_photo_angles === 'string') {
          try {
            const p = JSON.parse(r.required_photo_angles);
            if (Array.isArray(p) && p.length > 0) return p;
          } catch {
            // fallback
          }
        }
        return DEFAULT_PHOTO_ANGLES;
      })()
    }));

    res.json({ success: true, count: parsed.length, data: parsed });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch OEM showroom bays', error: error.message });
  }
};

/**
 * Registers a new OEM showroom bay and planogram compliance standard, auto-generating a
 * `BAY-<BRANCH>-<BRAND>-<NN>` code if omitted and clamping `min_passing_score` to `[25, 100]`.
 *
 * @param req - Express request with `branch_id`, `brand_id`, `oem_program_name`, `bay_zone_identifier`, and compliance flags
 * @param res - Express response object
 * @returns HTTP 201 with created OEM bay record
 * @throws {400} When required fields are missing or `brand_id` does not exist
 * @throws {409} On duplicate `bay_code`
 * @throws {500} On database failure
 */
export const createOemBay = async (req: Request, res: Response) => {
  try {
    const {
      bay_code,
      branch_id,
      brand_id,
      oem_program_name,
      bay_zone_identifier,
      bay_type = 'SHOP_IN_SHOP',
      floor_location = null,
      hero_sku_count_required = 6,
      planogram_spec_notes = null,
      requires_planogram_alignment = true,
      requires_mrp_price_tags = true,
      requires_emi_rate_cards = true,
      approved_emi_partners = 'Bajaj Finserv, HDFC EasyEMI, Pine Labs',
      requires_lighting_signage = true,
      signage_spec = 'Backlit OEM Fascia + 4000K Overhead Spotlights',
      required_photo_angles = DEFAULT_PHOTO_ANGLES,
      audit_cadence = 'MONTHLY',
      min_passing_score = 100
    } = req.body;

    if (!branch_id || !brand_id || !oem_program_name || !bay_zone_identifier) {
      return res.status(400).json({
        success: false,
        message: 'branch_id, brand_id, oem_program_name, and bay_zone_identifier are required.'
      });
    }

    const [brandRows]: any = await pool.query(
      'SELECT id, code, name FROM retail_brand_master WHERE id = ? LIMIT 1',
      [brand_id]
    );
    if (!brandRows.length) {
      return res.status(400).json({
        success: false,
        message: 'Selected brand does not exist in retail_brand_master.'
      });
    }

    const brandCode = String(brandRows[0].code || 'OEM').slice(0, 4).toUpperCase();
    const branchShort = String(branch_id).replace(/^BR-SH-|^BR-WH-/, '').slice(0, 3).toUpperCase();
    const finalCode = bay_code
      ? String(bay_code).trim().toUpperCase()
      : `BAY-${branchShort}-${brandCode}-${Math.floor(10 + Math.random() * 89)}`;

    const id = uuidv4();
    const anglesJson = JSON.stringify(
      Array.isArray(required_photo_angles) && required_photo_angles.length > 0
        ? required_photo_angles
        : DEFAULT_PHOTO_ANGLES
    );

    await pool.query(
      `INSERT INTO retail_oem_showroom_bays (
        id, bay_code, branch_id, brand_id, oem_program_name, bay_zone_identifier,
        bay_type, floor_location, hero_sku_count_required, planogram_spec_notes,
        requires_planogram_alignment, requires_mrp_price_tags, requires_emi_rate_cards,
        approved_emi_partners, requires_lighting_signage, signage_spec,
        required_photo_angles, audit_cadence, min_passing_score, is_active
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE)`,
      [
        id,
        finalCode,
        String(branch_id).trim(),
        brand_id,
        String(oem_program_name).trim(),
        String(bay_zone_identifier).trim(),
        bay_type,
        floor_location ? String(floor_location).trim() : null,
        Math.max(1, Number(hero_sku_count_required || 6)),
        planogram_spec_notes ? String(planogram_spec_notes).trim() : null,
        Boolean(requires_planogram_alignment),
        Boolean(requires_mrp_price_tags),
        Boolean(requires_emi_rate_cards),
        approved_emi_partners ? String(approved_emi_partners).trim() : null,
        Boolean(requires_lighting_signage),
        signage_spec ? String(signage_spec).trim() : null,
        anglesJson,
        audit_cadence,
        Math.min(100, Math.max(25, Number(min_passing_score || 100)))
      ]
    );

    const [[created], branches]: any = await Promise.all([
      pool.query(
        `SELECT ob.*, bm.code AS brand_code, bm.name AS brand_name, bm.tier AS brand_tier
         FROM retail_oem_showroom_bays ob
         INNER JOIN retail_brand_master bm ON ob.brand_id = bm.id
         WHERE ob.id = ?`,
        [id]
      ),
      fetchOrgBranches(extractAuthHeader(req))
    ]);
    if (created[0]) {
      created[0].branch_name = findBranchInList(branches, created[0].branch_id)?.name || created[0].branch_id;
    }

    res.status(201).json({
      success: true,
      message: `OEM Showroom Bay ${finalCode} registered successfully.`,
      data: created[0]
    });
  } catch (error: any) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'Bay code already exists. Please choose a unique code.' });
    }
    res.status(500).json({ success: false, message: 'Failed to create OEM showroom bay', error: error.message });
  }
};

/**
 * Updates an existing OEM showroom bay and its planogram/audit compliance requirements.
 *
 * @param req - Express request with `params.id` and updatable bay fields
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` with resolved `branch_name`
 * @throws {404} When OEM bay is not found
 * @throws {500} On database failure
 */
export const updateOemBay = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      bay_code,
      branch_id,
      brand_id,
      oem_program_name,
      bay_zone_identifier,
      bay_type,
      floor_location,
      hero_sku_count_required,
      planogram_spec_notes,
      requires_planogram_alignment,
      requires_mrp_price_tags,
      requires_emi_rate_cards,
      approved_emi_partners,
      requires_lighting_signage,
      signage_spec,
      required_photo_angles,
      audit_cadence,
      min_passing_score,
      is_active
    } = req.body;

    const [existing]: any = await pool.query('SELECT * FROM retail_oem_showroom_bays WHERE id = ?', [id]);
    if (!existing.length) {
      return res.status(404).json({ success: false, message: 'OEM showroom bay not found.' });
    }

    await pool.query(
      `UPDATE retail_oem_showroom_bays
       SET bay_code = COALESCE(?, bay_code),
           branch_id = COALESCE(?, branch_id),
           brand_id = COALESCE(?, brand_id),
           oem_program_name = COALESCE(?, oem_program_name),
           bay_zone_identifier = COALESCE(?, bay_zone_identifier),
           bay_type = COALESCE(?, bay_type),
           floor_location = COALESCE(?, floor_location),
           hero_sku_count_required = COALESCE(?, hero_sku_count_required),
           planogram_spec_notes = COALESCE(?, planogram_spec_notes),
           requires_planogram_alignment = COALESCE(?, requires_planogram_alignment),
           requires_mrp_price_tags = COALESCE(?, requires_mrp_price_tags),
           requires_emi_rate_cards = COALESCE(?, requires_emi_rate_cards),
           approved_emi_partners = COALESCE(?, approved_emi_partners),
           requires_lighting_signage = COALESCE(?, requires_lighting_signage),
           signage_spec = COALESCE(?, signage_spec),
           required_photo_angles = COALESCE(?, required_photo_angles),
           audit_cadence = COALESCE(?, audit_cadence),
           min_passing_score = COALESCE(?, min_passing_score),
           is_active = COALESCE(?, is_active),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [
        bay_code ? String(bay_code).trim().toUpperCase() : null,
        branch_id ? String(branch_id).trim() : null,
        brand_id || null,
        oem_program_name ? String(oem_program_name).trim() : null,
        bay_zone_identifier ? String(bay_zone_identifier).trim() : null,
        bay_type || null,
        floor_location !== undefined ? floor_location : null,
        hero_sku_count_required !== undefined ? Number(hero_sku_count_required) : null,
        planogram_spec_notes !== undefined ? planogram_spec_notes : null,
        requires_planogram_alignment !== undefined ? Boolean(requires_planogram_alignment) : null,
        requires_mrp_price_tags !== undefined ? Boolean(requires_mrp_price_tags) : null,
        requires_emi_rate_cards !== undefined ? Boolean(requires_emi_rate_cards) : null,
        approved_emi_partners !== undefined ? approved_emi_partners : null,
        requires_lighting_signage !== undefined ? Boolean(requires_lighting_signage) : null,
        signage_spec !== undefined ? signage_spec : null,
        Array.isArray(required_photo_angles) ? JSON.stringify(required_photo_angles) : null,
        audit_cadence || null,
        min_passing_score !== undefined ? Number(min_passing_score) : null,
        is_active !== undefined ? Boolean(is_active) : null,
        id
      ]
    );

    const [[updated], branches]: any = await Promise.all([
      pool.query(
        `SELECT ob.*, bm.code AS brand_code, bm.name AS brand_name, bm.tier AS brand_tier
         FROM retail_oem_showroom_bays ob
         INNER JOIN retail_brand_master bm ON ob.brand_id = bm.id
         WHERE ob.id = ?`,
        [id]
      ),
      fetchOrgBranches(extractAuthHeader(req))
    ]);
    if (updated[0]) {
      updated[0].branch_name = findBranchInList(branches, updated[0].branch_id)?.name || updated[0].branch_id;
    }
    res.json({ success: true, message: 'OEM showroom bay updated successfully.', data: updated[0] });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to update OEM showroom bay', error: error.message });
  }
};

/**
 * Soft-deactivates an OEM showroom bay (`is_active = FALSE`).
 *
 * @param req - Express request with `params.id`
 * @param res - Express response object
 * @returns JSON confirmation message
 * @throws {500} On database failure
 */
export const deleteOemBay = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await pool.query('UPDATE retail_oem_showroom_bays SET is_active = FALSE WHERE id = ?', [id]);
    res.json({ success: true, message: 'OEM showroom bay deactivated.' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to deactivate OEM showroom bay', error: error.message });
  }
};


