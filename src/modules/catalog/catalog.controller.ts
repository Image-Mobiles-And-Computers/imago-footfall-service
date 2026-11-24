import { Request, Response } from 'express';
import { pool } from '../../config/db';
import { v4 as uuidv4 } from 'uuid';
import { seedFootfallData } from '../../database/seeds/seed-footfall-taxonomies';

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
      `INSERT INTO retail_product_master (id, brand_id, brand_name, category_id, category_name, model_name, sku_code, default_variant, tracking_type, hsn_code, gst_rate_pct, msrp, cost_price, grade_a_price, grade_b_price, grade_c_price, grade_d_price, grade_a_resale_price, grade_b_resale_price, grade_c_resale_price, grade_d_resale_price, is_active, is_buyback_allowed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
         (sku_id, sku_code, product_id, brand_id, category_id, brand_name, category_code, model_name, tracking_type, hsn_code, gst_rate_pct, mrp, cost_price_target)
         VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           product_id = VALUES(product_id),
           brand_name = VALUES(brand_name),
           category_code = VALUES(category_code),
           model_name = VALUES(model_name),
           tracking_type = VALUES(tracking_type),
           hsn_code = VALUES(hsn_code),
           gst_rate_pct = VALUES(gst_rate_pct),
           mrp = VALUES(mrp),
           cost_price_target = VALUES(cost_price_target)`,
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
          targetCost
        ]
      );
    } catch (syncErr) {
      console.warn('[Catalog Sync] Could not sync SKU to inv_catalog_skus:', syncErr);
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
         (sku_id, sku_code, product_id, brand_id, category_id, brand_name, category_code, model_name, tracking_type, hsn_code, gst_rate_pct, mrp, cost_price_target)
         VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           brand_name = VALUES(brand_name),
           category_code = VALUES(category_code),
           model_name = VALUES(model_name),
           tracking_type = VALUES(tracking_type),
           hsn_code = VALUES(hsn_code),
           gst_rate_pct = VALUES(gst_rate_pct),
           mrp = VALUES(mrp),
           cost_price_target = VALUES(cost_price_target)`,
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
          finalCost
        ]
      );
    } catch (syncErr) {
      console.warn('[Catalog Sync] Could not sync updated SKU to inv_catalog_skus:', syncErr);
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


