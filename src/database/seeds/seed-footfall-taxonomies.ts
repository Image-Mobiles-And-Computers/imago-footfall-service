/**
 * @module database/seeds/seed-footfall-taxonomies
 * @description
 * Master catalog and sample walk-in seeder for `imago_footfall_db`.
 *
 * Loads JSON fixture datasets (`brands.json`, `categories.json`, `taxonomies.json`,
 * `products.json`) into the footfall master tables, emits `catalog.sku.upserted`
 * events for Inventory/WMS parity, and optionally generates realistic today-dated
 * walk-in, conversion, and lost-opportunity records. Supports both programmatic
 * invocation (`seedFootfallData`) and CLI flags (`--fresh`, `--brands-only`, etc.).
 *
 * Key exports:
 * - `SeedOptions`: CLI/programmatic filter and reset flags
 * - `seedBrands`, `seedCategories`, `seedTaxonomies`, `seedProducts`,
 *   `seedSampleSessions`, `seedFootfallData`
 *
 * Database tables touched:
 * - `retail_brand_master`, `retail_category_master`, `retail_reason_taxonomies`,
 *   `retail_product_master`, `retail_walkin_sessions`, `retail_conversions`,
 *   `retail_lost_opportunities`, `retail_session_timeline`
 *
 * Service dependencies:
 * - `imago-org-service` (via `fetchOrgBranches`, `fetchOrgUsers`)
 * - `@image-mobiles-and-computers/event-bus` (via `emitDomainEvent` for `catalog.sku.upserted`)
 */
import fs from 'node:fs';
import path from 'node:path';
import { pool } from '../../config/db';
import { v4 as uuidv4 } from 'uuid';
import { fetchOrgBranches, fetchOrgUsers, emitDomainEvent } from '../../utils/serviceClients';

/**
 * Configuration flags controlling which master catalogs or sample datasets
 * `seedFootfallData` truncates and populates.
 */
export interface SeedOptions {
  fresh?: boolean;
  brandsOnly?: boolean;
  categoriesOnly?: boolean;
  taxonomiesOnly?: boolean;
  productsOnly?: boolean;
  sampleDataOnly?: boolean;
  skipSample?: boolean;
}

/**
 * Upserts retail brand definitions from `data/brands.json` into `retail_brand_master`.
 *
 * @param connection - Active MySQL transaction connection.
 * @returns Number of brand records processed (`0` if `brands.json` is absent).
 */
export async function seedBrands(connection: any): Promise<number> {
  const filePath = path.join(__dirname, 'data', 'brands.json');
  if (!fs.existsSync(filePath)) {
    console.warn('[Footfall Seeder] brands.json not found.');
    return 0;
  }
  const brands = JSON.parse(fs.readFileSync(filePath, 'utf-8'));

  for (const b of brands) {
    await connection.query(
      `INSERT INTO retail_brand_master (id, code, name, tier, category_focus, logo_url, display_order, is_active)
       VALUES (UUID(), ?, ?, ?, ?, ?, ?, TRUE)
       ON DUPLICATE KEY UPDATE 
         name = VALUES(name),
         tier = VALUES(tier),
         category_focus = VALUES(category_focus),
         logo_url = VALUES(logo_url),
         display_order = VALUES(display_order)`,
      [b.code, b.name, b.tier || 'PREMIUM', b.category_focus || null, b.logo_url || null, b.display_order || 0]
    );
  }
  console.log(`[Footfall Seeder] ✅ Seeded/Updated ${brands.length} brands in retail_brand_master.`);
  return brands.length;
}

/**
 * Upserts retail product categories from `data/categories.json` into `retail_category_master`.
 *
 * @param connection - Active MySQL transaction connection.
 * @returns Number of category records processed (`0` if `categories.json` is absent).
 */
export async function seedCategories(connection: any): Promise<number> {
  const filePath = path.join(__dirname, 'data', 'categories.json');
  if (!fs.existsSync(filePath)) {
    console.warn('[Footfall Seeder] categories.json not found.');
    return 0;
  }
  const categories = JSON.parse(fs.readFileSync(filePath, 'utf-8'));

  for (const c of categories) {
    await connection.query(
      `INSERT INTO retail_category_master (id, code, name, icon, display_order, is_active)
       VALUES (UUID(), ?, ?, ?, ?, TRUE)
       ON DUPLICATE KEY UPDATE 
         name = VALUES(name),
         icon = VALUES(icon),
         display_order = VALUES(display_order)`,
      [c.code, c.name, c.icon || null, c.display_order || 0]
    );
  }
  console.log(`[Footfall Seeder] ✅ Seeded/Updated ${categories.length} categories in retail_category_master.`);
  return categories.length;
}

/**
 * Upserts non-conversion / walk-out reason taxonomies from `data/taxonomies.json`
 * into `retail_reason_taxonomies`.
 *
 * @param connection - Active MySQL transaction connection.
 * @returns Number of taxonomy records processed (`0` if `taxonomies.json` is absent).
 */
export async function seedTaxonomies(connection: any): Promise<number> {
  const filePath = path.join(__dirname, 'data', 'taxonomies.json');
  if (!fs.existsSync(filePath)) {
    console.warn('[Footfall Seeder] taxonomies.json not found.');
    return 0;
  }
  const taxonomies = JSON.parse(fs.readFileSync(filePath, 'utf-8'));

  for (const t of taxonomies) {
    await connection.query(
      `INSERT INTO retail_reason_taxonomies (id, category, code, label, requires_competitor_info, requires_sku_info, requires_price_diff, display_order, is_active)
       VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, TRUE)
       ON DUPLICATE KEY UPDATE 
         label = VALUES(label),
         category = VALUES(category),
         requires_competitor_info = VALUES(requires_competitor_info),
         requires_sku_info = VALUES(requires_sku_info),
         requires_price_diff = VALUES(requires_price_diff),
         display_order = VALUES(display_order)`,
      [t.category, t.code, t.label, Boolean(t.requires_competitor_info), Boolean(t.requires_sku_info), Boolean(t.requires_price_diff), t.display_order || 0]
    );
  }
  console.log(`[Footfall Seeder] ✅ Seeded/Updated ${taxonomies.length} reason taxonomies in retail_reason_taxonomies.`);
  return taxonomies.length;
}

/**
 * Upserts master product SKUs from `data/products.json` into `retail_product_master`
 * and publishes `catalog.sku.upserted` domain events for downstream Inventory/WMS sync.
 *
 * @param connection - Active MySQL transaction connection.
 * @returns Number of valid products seeded or updated.
 */
export async function seedProducts(connection: any): Promise<number> {
  const filePath = path.join(__dirname, 'data', 'products.json');
  if (!fs.existsSync(filePath)) {
    console.warn('[Footfall Seeder] products.json not found.');
    return 0;
  }
  const products = JSON.parse(fs.readFileSync(filePath, 'utf-8'));

  // Pre-load brand and category maps for fast foreign-key resolution
  const [brands]: any = await connection.query('SELECT id, code, name FROM retail_brand_master');
  const [categories]: any = await connection.query('SELECT id, code, name FROM retail_category_master');

  const brandMap = new Map<string, { id: string; code: string; name: string }>();
  for (const b of brands) {
    brandMap.set(b.code, { id: b.id, code: b.code, name: b.name });
  }

  const categoryMap = new Map<string, { id: string; name: string }>();
  for (const c of categories) {
    categoryMap.set(c.code, { id: c.id, name: c.name });
  }

  let count = 0;
  for (const p of products) {
    const brand = brandMap.get(p.brand_code);
    const category = categoryMap.get(p.category_code);

    // Skip orphan fixtures whose brand_code or category_code is not seeded
    if (!brand) {
      console.warn(`[Footfall Seeder] Skipping product "${p.model_name}": unknown brand_code "${p.brand_code}"`);
      continue;
    }
    if (!category) {
      console.warn(`[Footfall Seeder] Skipping product "${p.model_name}": unknown category_code "${p.category_code}"`);
      continue;
    }

    // Derive a deterministic SKU code if omitted in fixture JSON, and default cost_price to 82% of MSRP
    const skuCode = p.sku_code || `SKU-${brand.code.substring(0, 4)}-${p.model_name.toUpperCase().replace(/[^A-Z0-9]/g, '').substring(0, 10)}${p.default_variant ? '-' + p.default_variant.toUpperCase().replace(/[^A-Z0-9]/g, '').substring(0, 4) : ''}`;
    const trackingType = p.tracking_type || 'SERIALIZED_IMEI';
    const hsnCode = p.hsn_code || '85171300';
    const gstRatePct = p.gst_rate_pct || 18.00;
    const costPrice = p.cost_price || Math.round((p.msrp || 0) * 0.82);

    const [existing]: any = await connection.query(
      'SELECT id FROM retail_product_master WHERE sku_code = ? OR (brand_id = ? AND model_name = ?) LIMIT 1',
      [skuCode, brand.id, p.model_name]
    );

    if (existing.length > 0) {
      await connection.query(
        `UPDATE retail_product_master SET
           brand_id = ?, brand_name = ?, category_id = ?, category_name = ?,
           model_name = ?, sku_code = ?, default_variant = ?, tracking_type = ?,
           hsn_code = ?, gst_rate_pct = ?, msrp = ?, cost_price = ?, is_active = TRUE
         WHERE id = ?`,
        [brand.id, brand.name, category.id, category.name, p.model_name, skuCode, p.default_variant || null, trackingType, hsnCode, gstRatePct, p.msrp || 0.00, costPrice, existing[0].id]
      );
    } else {
      await connection.query(
        `INSERT INTO retail_product_master (id, brand_id, brand_name, category_id, category_name, model_name, sku_code, default_variant, tracking_type, hsn_code, gst_rate_pct, msrp, cost_price, is_active)
         VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE)`,
        [brand.id, brand.name, category.id, category.name, p.model_name, skuCode, p.default_variant || null, trackingType, hsnCode, gstRatePct, p.msrp || 0.00, costPrice]
      );
    }

    // Emit catalog.sku.upserted for Inventory & WMS cross-module sync
    emitDomainEvent('catalog.sku.upserted', {
      skuCode,
      brandId: brand.id,
      categoryId: category.id,
      brandName: brand.name,
      categoryCode: ((category as any).code || category.name).toUpperCase().replace(/\s+/g, '_'),
      modelName: p.model_name + (p.default_variant ? ' ' + p.default_variant : ''),
      trackingType,
      hsnCode,
      gstRatePct,
      mrp: p.msrp || 0.00,
      costPriceTarget: costPrice
    });

    count++;
  }

  console.log(`[Footfall Seeder] ✅ Seeded/Updated ${count} master catalog products in retail_product_master.`);
  return count;
}

/**
 * Generates realistic today-dated walk-in sessions (`CONVERTED`, `LOST`, `ENGAGED`,
 * and unassisted `ENTERED`) along with linked `retail_conversions` and
 * `retail_lost_opportunities` rows for demo/QA environments.
 *
 * @param connection - Active MySQL transaction connection.
 * @returns Number of sample walk-in sessions inserted/updated.
 */
export async function seedSampleSessions(connection: any): Promise<number> {
  const branches = (await fetchOrgBranches()).slice(0, 4);
  const indiranagarBranch = branches.find((b: any) => b.name?.includes('Indiranagar')) || branches[0];
  const koramangalaBranch = branches.find((b: any) => b.name?.includes('Koramangala')) || branches[1] || branches[0];

  if (!indiranagarBranch) {
    console.warn('[Footfall Seeder] No branch found in org service. Skipping sample sessions.');
    return 0;
  }

  const staffUsers = (await fetchOrgUsers()).filter((u: any) => u.is_active === 1 || u.is_active === true).slice(0, 10);

  const defaultStaff = staffUsers[0] || { id: uuidv4(), full_name: 'Rajesh Sharma', employee_code: 'EMP-001' };
  const secondStaff = staffUsers[1] || { id: uuidv4(), full_name: 'Priya Sundaram', employee_code: 'EMP-002' };

  const today = new Date().toISOString().slice(0, 10);
  console.log(`[Footfall Seeder] Generating realistic retail walk-ins, conversions, and lost opportunities for ${today}...`);

  // Fetch sample products and taxonomies for realistic loss and conversion references
  const [iphoneRows]: any = await connection.query(`SELECT id, brand_id, model_name, msrp FROM retail_product_master WHERE model_name LIKE '%iPhone 16 Pro 128GB%' LIMIT 1`);
  const [macbookRows]: any = await connection.query(`SELECT id, brand_id, model_name, msrp FROM retail_product_master WHERE model_name LIKE '%MacBook Air 13"%' LIMIT 1`);
  const [s24UltraRows]: any = await connection.query(`SELECT id, brand_id, model_name, msrp FROM retail_product_master WHERE model_name LIKE '%Galaxy S24 Ultra%' LIMIT 1`);
  const [watchRows]: any = await connection.query(`SELECT id, brand_id, model_name, msrp FROM retail_product_master WHERE model_name LIKE '%Watch Series 10%' LIMIT 1`);

  const [stockTaxRows]: any = await connection.query(`SELECT id FROM retail_reason_taxonomies WHERE code = 'STOCK_MODEL_UNAVAILABLE' LIMIT 1`);
  const [priceTaxRows]: any = await connection.query(`SELECT id FROM retail_reason_taxonomies WHERE code = 'PRICE_ONLINE_COMPETITOR' LIMIT 1`);
  const [intentTaxRows]: any = await connection.query(`SELECT id FROM retail_reason_taxonomies WHERE code = 'INTENT_WINDOW_SHOPPING' LIMIT 1`);

  const sampleWalkins = [
    // Converted 1
    {
      id: uuidv4(),
      branch_id: indiranagarBranch.id,
      session_number: `WIN-${today.replace(/-/g, '')}-IND-001`,
      customer_phone: '9845012345',
      customer_name: 'Arjun Venkatesh',
      customer_type: 'RETURNING',
      category: 'Smartphones',
      staff_id: defaultStaff.id,
      staff_name: defaultStaff.full_name,
      status: 'CONVERTED',
      dwell: 1680,
      entered_offset: 120,
      conversion: {
        inv: `INV-${today.replace(/-/g, '')}-0082`,
        amt: 119900.00,
        method: 'CREDIT_CARD',
        skus: [{ name: iphoneRows[0]?.model_name || 'iPhone 16 Pro 128GB', qty: 1, price: 119900 }]
      }
    },
    // Converted 2
    {
      id: uuidv4(),
      branch_id: indiranagarBranch.id,
      session_number: `WIN-${today.replace(/-/g, '')}-IND-002`,
      customer_phone: '9880198765',
      customer_name: 'Meera Nambiar',
      customer_type: 'NEW',
      category: 'Laptops & Computing',
      staff_id: secondStaff.id,
      staff_name: secondStaff.full_name,
      status: 'CONVERTED',
      dwell: 2100,
      entered_offset: 95,
      conversion: {
        inv: `INV-${today.replace(/-/g, '')}-0083`,
        amt: 114900.00,
        method: 'UPI',
        skus: [{ name: macbookRows[0]?.model_name || 'MacBook Air 13" M3 256GB', qty: 1, price: 114900 }]
      }
    },
    // Lost 1: S24 Ultra stockout
    {
      id: uuidv4(),
      branch_id: indiranagarBranch.id,
      session_number: `WIN-${today.replace(/-/g, '')}-IND-003`,
      customer_phone: '9900554433',
      customer_name: 'Rohan Deshmukh',
      customer_type: 'NEW',
      category: 'Smartphones',
      staff_id: defaultStaff.id,
      staff_name: defaultStaff.full_name,
      status: 'LOST',
      dwell: 850,
      entered_offset: 55,
      loss: {
        tax_id: stockTaxRows[0]?.id,
        prod_id: s24UltraRows[0]?.id,
        brand_id: s24UltraRows[0]?.brand_id,
        sku: s24UltraRows[0]?.model_name || 'Samsung Galaxy S24 Ultra 256GB Titanium Gray',
        budget: 130000,
        quoted: 129999,
        notes: 'Customer specifically requested Titanium Gray for immediate gifting. Out of stock at Indiranagar.'
      }
    },
    // Lost 2: Competitor online price difference
    {
      id: uuidv4(),
      branch_id: indiranagarBranch.id,
      session_number: `WIN-${today.replace(/-/g, '')}-IND-004`,
      customer_phone: '9811223344',
      customer_name: 'Sneha Hegde',
      customer_type: 'NEW',
      category: 'Smartphones',
      staff_id: secondStaff.id,
      staff_name: secondStaff.full_name,
      status: 'LOST',
      dwell: 720,
      entered_offset: 40,
      loss: {
        tax_id: priceTaxRows[0]?.id,
        prod_id: iphoneRows[0]?.id,
        brand_id: iphoneRows[0]?.brand_id,
        sku: 'Apple iPhone 16 128GB Ultramarine Blue',
        budget: 75000,
        quoted: 79900,
        comp_name: 'Flipkart Big Billion Days',
        comp_price: 74999,
        notes: 'Bank card discount online was ₹4,900 cheaper. Store matching margin not approved.'
      }
    },
    // Lost 3: Just Browsing
    {
      id: uuidv4(),
      branch_id: indiranagarBranch.id,
      session_number: `WIN-${today.replace(/-/g, '')}-IND-005`,
      customer_phone: '9988776655',
      customer_name: 'Anil Kulkarni',
      customer_type: 'ANONYMOUS',
      category: 'Smartwatches & Wearables',
      staff_id: defaultStaff.id,
      staff_name: defaultStaff.full_name,
      status: 'LOST',
      dwell: 480,
      entered_offset: 30,
      loss: {
        tax_id: intentTaxRows[0]?.id,
        prod_id: watchRows[0]?.id,
        brand_id: watchRows[0]?.brand_id,
        sku: watchRows[0]?.model_name || 'Apple Watch Series 10 42mm GPS',
        notes: 'Customer tried on display model. Comparing sizes with current series.'
      }
    },
    // Active 1: Floor session engaged
    {
      id: uuidv4(),
      branch_id: indiranagarBranch.id,
      session_number: `WIN-${today.replace(/-/g, '')}-IND-006`,
      customer_phone: '9731998811',
      customer_name: 'Kavita Pillai',
      customer_type: 'NEW',
      category: 'Smartphones',
      staff_id: defaultStaff.id,
      staff_name: defaultStaff.full_name,
      status: 'ENGAGED',
      dwell: null,
      entered_offset: 14
    },
    // Active 2: Unassisted customer alert (> 6 minutes in ENTERED status without staff!)
    {
      id: uuidv4(),
      branch_id: indiranagarBranch.id,
      session_number: `WIN-${today.replace(/-/g, '')}-IND-007`,
      customer_phone: null,
      customer_name: 'Walk-In Guest (Indiranagar)',
      customer_type: 'ANONYMOUS',
      category: 'Laptops & Computing',
      staff_id: null,
      staff_name: null,
      status: 'ENTERED',
      dwell: null,
      entered_offset: 7
    }
  ];

  for (const s of sampleWalkins) {
    await connection.query(
      `INSERT INTO retail_walkin_sessions (
        id, branch_id, session_number, customer_phone, customer_name, customer_type,
        primary_category_name, assigned_employee_id, assigned_employee_name,
        status, entered_at, dwell_duration_seconds
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, DATE_SUB(NOW(), INTERVAL ? MINUTE), ?)
      ON DUPLICATE KEY UPDATE status = VALUES(status)`,
      [
        s.id,
        s.branch_id,
        s.session_number,
        s.customer_phone,
        s.customer_name,
        s.customer_type,
        s.category,
        s.staff_id,
        s.staff_name,
        s.status,
        s.entered_offset,
        s.dwell
      ]
    );

    if (s.conversion) {
      await connection.query(
        `INSERT INTO retail_conversions (
          id, session_id, branch_id, invoice_number, invoice_amount, payment_method,
          sales_employee_id, sales_employee_name, sold_skus, converted_at
        ) VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, DATE_SUB(NOW(), INTERVAL ? MINUTE))
        ON DUPLICATE KEY UPDATE invoice_amount = VALUES(invoice_amount)`,
        [
          s.id,
          s.branch_id,
          s.conversion.inv,
          s.conversion.amt,
          s.conversion.method,
          s.staff_id,
          s.staff_name,
          JSON.stringify(s.conversion.skus),
          s.entered_offset - Math.floor(s.dwell / 60)
        ]
      );
    }

    if (s.loss && s.loss.tax_id) {
      await connection.query(
        `INSERT INTO retail_lost_opportunities (
          id, session_id, branch_id, taxonomy_id, product_id, brand_id, requested_sku,
          customer_budget, quoted_price, competitor_name, competitor_price,
          notes, logged_by_employee_id, logged_by_employee_name, logged_at
        ) VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, DATE_SUB(NOW(), INTERVAL ? MINUTE))
        ON DUPLICATE KEY UPDATE requested_sku = VALUES(requested_sku)`,
        [
          s.id,
          s.branch_id,
          s.loss.tax_id,
          s.loss.prod_id || null,
          s.loss.brand_id || null,
          s.loss.sku || null,
          s.loss.budget || null,
          s.loss.quoted || null,
          s.loss.comp_name || null,
          s.loss.comp_price || null,
          s.loss.notes || null,
          s.staff_id || defaultStaff.id,
          s.staff_name || defaultStaff.full_name,
          s.entered_offset - Math.floor((s.dwell || 300) / 60)
        ]
      );
    }
  }

  console.log(`[Footfall Seeder] ✅ Seeded ${sampleWalkins.length} realistic walk-in sessions for today.`);
  return sampleWalkins.length;
}

/**
 * Orchestrates transactional seeding of footfall master catalogs and optional
 * sample floor sessions according to `options`.
 *
 * @param options - Flags selecting fresh truncate, single-table mode, or skipping sample sessions.
 * @returns Promise that resolves once the transaction commits and the connection is released.
 * @throws Re-throws any SQL or filesystem error after rolling back the transaction.
 */
export async function seedFootfallData(options: SeedOptions = {}): Promise<void> {
  const connection = await pool.getConnection();

  try {
    console.log(`[Footfall Seeder] Starting execution with options:`, options);
    await connection.beginTransaction();

    if (options.fresh) {
      // Temporarily disable FK checks to truncate child/parent tables in clean order
      console.log('[Footfall Seeder] ⚠️ Cleaning existing tables for fresh re-seed...');
      await connection.query('SET FOREIGN_KEY_CHECKS = 0;');
      await connection.query('TRUNCATE TABLE retail_conversions;');
      await connection.query('TRUNCATE TABLE retail_lost_opportunities;');
      await connection.query('TRUNCATE TABLE retail_session_timeline;');
      await connection.query('TRUNCATE TABLE retail_walkin_sessions;');
      await connection.query('TRUNCATE TABLE retail_product_master;');
      await connection.query('TRUNCATE TABLE retail_reason_taxonomies;');
      await connection.query('TRUNCATE TABLE retail_category_master;');
      await connection.query('TRUNCATE TABLE retail_brand_master;');
      await connection.query('SET FOREIGN_KEY_CHECKS = 1;');
      console.log('[Footfall Seeder] Tables truncated cleanly.');
    }

    if (options.brandsOnly) {
      await seedBrands(connection);
    } else if (options.categoriesOnly) {
      await seedCategories(connection);
    } else if (options.taxonomiesOnly) {
      await seedTaxonomies(connection);
    } else if (options.productsOnly) {
      await seedBrands(connection);
      await seedCategories(connection);
      await seedProducts(connection);
    } else if (options.sampleDataOnly) {
      await seedSampleSessions(connection);
    } else {
      // Default: Seed all master catalogs and sample data
      await seedBrands(connection);
      await seedCategories(connection);
      await seedTaxonomies(connection);
      await seedProducts(connection);

      if (!options.skipSample) {
        await seedSampleSessions(connection);
      }
    }

    await connection.commit();
    console.log('[Footfall Seeder] ✅ All operations completed successfully.');
  } catch (error) {
    await connection.rollback();
    console.error('[Footfall Seeder] ❌ Seeding failed:', error);
    throw error;
  } finally {
    connection.release();
  }
}

// CLI Argument Parser
if (require.main === module) {
  const args = process.argv.slice(2);
  const options: SeedOptions = {};

  if (args.includes('--help') || args.includes('-h')) {
    console.log(`
IMAGO Footfall & Retail Conversion Seed Manager
Usage: npx tsx src/database/seeds/seed-footfall-taxonomies.ts [options]

Options:
  --fresh, --clean       Truncate all footfall tables and re-seed from scratch
  --brands-only          Seed or update only the Brand Master catalog (brands.json)
  --categories-only      Seed or update only the Category Master catalog (categories.json)
  --taxonomies-only      Seed or update only the Non-Conversion Reason Taxonomies (taxonomies.json)
  --products-only        Seed or update only the Master Products Catalog (products.json)
  --sample-data-only     Generate simulated floor sessions, conversions & walkouts for today
  --skip-sample          Seed all master catalogs but omit sample walk-in sessions
  --help, -h             Show this help screen
    `);
    process.exit(0);
  }

  if (args.includes('--fresh') || args.includes('--clean')) options.fresh = true;
  if (args.includes('--brands-only')) options.brandsOnly = true;
  if (args.includes('--categories-only')) options.categoriesOnly = true;
  if (args.includes('--taxonomies-only')) options.taxonomiesOnly = true;
  if (args.includes('--products-only')) options.productsOnly = true;
  if (args.includes('--sample-data-only')) options.sampleDataOnly = true;
  if (args.includes('--skip-sample')) options.skipSample = true;

  seedFootfallData(options)
    .then(() => {
      console.log('[Footfall Seeder] Execution finished cleanly.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('[Footfall Seeder] Execution terminated with error:', err);
      process.exit(1);
    });
}
