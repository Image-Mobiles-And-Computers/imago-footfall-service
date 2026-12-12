import { Request, Response } from 'express';
import { pool } from '../../config/db';
import { v4 as uuidv4 } from 'uuid';
import { seedFootfallData } from '../../database/seeds/seed-footfall-taxonomies';

const syncRetailBrandToFinance = (brand: { id: string; code: string; name: string }) => {
  const financeUrl = process.env.FINANCE_SERVICE_URL || 'http://127.0.0.1:4009';
  const secret = process.env.INTERNAL_SERVICE_SECRET || 'imago_internal_mesh_secret_2026';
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

export const createProduct = async (req: Request, res: Response) => {
  try {
    const {
      brand_id,
      category_id,
      model_name,
      sku_code,
      default_variant,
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

    const id = uuidv4();
    await pool.query(
      `INSERT INTO retail_product_master (id, brand_id, brand_name, category_id, category_name, model_name, sku_code, default_variant, tracking_type, hsn_code, gst_rate_pct, msrp, cost_price, default_min_stock, default_reorder_point, default_target_max, grade_a_price, grade_b_price, grade_c_price, grade_d_price, grade_a_resale_price, grade_b_resale_price, grade_c_resale_price, grade_d_resale_price, is_active, is_buyback_allowed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        brand_id,
        brandName,
        category_id,
        catName,
        model_name.trim(),
        finalSku,
        default_variant || null,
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

    // Sync to Universal Inventory (:4013) & WMS (:4012)
    try {
      await pool.query(
        `INSERT INTO imago_inventory_db.inv_catalog_skus
         (sku_id, sku_code, product_id, brand_id, category_id, brand_name, category_code, model_name, tracking_type, hsn_code, gst_rate_pct, mrp, cost_price_target, default_min_stock, default_reorder_point, default_target_max)
         VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           product_id = VALUES(product_id),
           brand_name = VALUES(brand_name),
           category_code = VALUES(category_code),
           model_name = VALUES(model_name),
           tracking_type = VALUES(tracking_type),
           hsn_code = VALUES(hsn_code),
           gst_rate_pct = VALUES(gst_rate_pct),
           mrp = VALUES(mrp),
           cost_price_target = VALUES(cost_price_target),
           default_min_stock = VALUES(default_min_stock),
           default_reorder_point = VALUES(default_reorder_point),
           default_target_max = VALUES(default_target_max)`,
        [
          finalSku,
          id,
          brand_id,
          category_id,
          brandName,
          catCode,
          model_name + (default_variant ? ' ' + default_variant : ''),
          tracking_type,
          hsn_code,
          targetGst,
          targetMsrp,
          targetCost,
          targetMinStock,
          targetReorderPoint,
          targetMaxQty
        ]
      );
    } catch (syncErr) {
      console.warn('[Catalog Sync] Could not sync SKU to inv_catalog_skus:', syncErr);
    }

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

export const updateProduct = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      brand_id,
      category_id,
      model_name,
      sku_code,
      default_variant,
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

    // Sync updates to imago_inventory_db.inv_catalog_skus
    try {
      await pool.query(
        `INSERT INTO imago_inventory_db.inv_catalog_skus
         (sku_id, sku_code, product_id, brand_id, category_id, brand_name, category_code, model_name, tracking_type, hsn_code, gst_rate_pct, mrp, cost_price_target, default_min_stock, default_reorder_point, default_target_max)
         VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           brand_name = VALUES(brand_name),
           category_code = VALUES(category_code),
           model_name = VALUES(model_name),
           tracking_type = VALUES(tracking_type),
           hsn_code = VALUES(hsn_code),
           gst_rate_pct = VALUES(gst_rate_pct),
           mrp = VALUES(mrp),
           cost_price_target = VALUES(cost_price_target),
           default_min_stock = VALUES(default_min_stock),
           default_reorder_point = VALUES(default_reorder_point),
           default_target_max = VALUES(default_target_max)`,
        [
          finalSku,
          id,
          brand_id || existing[0].brand_id,
          category_id || existing[0].category_id,
          brandName,
          categoryCode,
          finalModel + (finalVariant ? ' ' + finalVariant : ''),
          finalTracking,
          finalHsn,
          finalGst,
          finalMsrp,
          finalCost,
          finalMinStock,
          finalReorderPoint,
          finalTargetMax
        ]
      );
    } catch (syncErr) {
      console.warn('[Catalog Sync] Could not sync updated SKU to inv_catalog_skus:', syncErr);
    }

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
    try {
      await pool.query('DELETE FROM imago_inventory_db.inv_catalog_skus WHERE product_id = ?', [id]);
    } catch (syncErr) {
      // Non-fatal
    }
    res.json({ success: true, message: 'Product deleted permanently' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to delete product', error: error.message });
  }
};

// ==============================================================================
// 5. SUPER ADMIN RESET / RE-SYNC CATALOG FROM JSON MASTER
// ==============================================================================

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

export const deleteAddon = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await pool.query('DELETE FROM retail_addon_services WHERE id = ?', [id]);
    res.json({ success: true, message: 'Add-on plan deleted permanently' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to delete add-on plan', error: error.message });
  }
};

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

const DEFAULT_PHOTO_ANGLES = ['Front View', 'Main OEM Bay', 'Accessory Wall', 'Cash Counter'];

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
    const [rows]: any = await pool.query(
      `SELECT
        ob.*,
        bm.code AS brand_code,
        bm.name AS brand_name,
        bm.tier AS brand_tier,
        bm.category_focus AS brand_category_focus,
        COALESCE(br.name, ob.branch_id) AS branch_name,
        c.id AS contract_id,
        c.fiscal_quarter,
        c.rebate_percentage,
        c.care_attach_target_percent,
        c.mdf_per_unit
      FROM retail_oem_showroom_bays ob
      INNER JOIN retail_brand_master bm ON ob.brand_id = bm.id
      LEFT JOIN imago_org_db.branches br ON (ob.branch_id = br.code OR ob.branch_id = br.id)
      LEFT JOIN ho_brand_oem_contracts c ON (bm.id = c.brand_id AND c.is_active = 1)
      ${whereClause}
      ORDER BY ob.branch_id ASC, bm.display_order ASC, ob.bay_code ASC`,
      params
    );

    const parsed = (rows || []).map((r: any) => ({
      ...r,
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

    const [created]: any = await pool.query(
      `SELECT ob.*, bm.code AS brand_code, bm.name AS brand_name, bm.tier AS brand_tier,
              COALESCE(br.name, ob.branch_id) AS branch_name
       FROM retail_oem_showroom_bays ob
       INNER JOIN retail_brand_master bm ON ob.brand_id = bm.id
       LEFT JOIN imago_org_db.branches br ON (ob.branch_id = br.code OR ob.branch_id = br.id)
       WHERE ob.id = ?`,
      [id]
    );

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

    const [updated]: any = await pool.query(
      `SELECT ob.*, bm.code AS brand_code, bm.name AS brand_name, bm.tier AS brand_tier,
              COALESCE(br.name, ob.branch_id) AS branch_name
       FROM retail_oem_showroom_bays ob
       INNER JOIN retail_brand_master bm ON ob.brand_id = bm.id
       LEFT JOIN imago_org_db.branches br ON (ob.branch_id = br.code OR ob.branch_id = br.id)
       WHERE ob.id = ?`,
      [id]
    );
    res.json({ success: true, message: 'OEM showroom bay updated successfully.', data: updated[0] });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to update OEM showroom bay', error: error.message });
  }
};

export const deleteOemBay = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await pool.query('UPDATE retail_oem_showroom_bays SET is_active = FALSE WHERE id = ?', [id]);
    res.json({ success: true, message: 'OEM showroom bay deactivated.' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to deactivate OEM showroom bay', error: error.message });
  }
};


