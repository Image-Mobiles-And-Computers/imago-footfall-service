/**
 * @module database/reconcile-kiosk-colors
 * @description
 * Idempotent startup parity reconciler for `retail_product_master` and
 * `imago_inventory_db.inv_catalog_skus`.
 *
 * Ensures that:
 * 1. Any SKU present in `inv_catalog_skus` but missing from `retail_product_master`
 *    is backfilled cleanly (disambiguating `(brand_id, model_name)` collisions).
 * 2. Missing `variant_attributes_json` (`color`, `color_hex`, `storage`) on
 *    `retail_product_master` rows is inferred from model/variant/SKU text.
 * 3. Computed `variant_attributes_json` is mirrored back to `inv_catalog_skus`
 *    where currently `NULL`.
 *
 * Key exports:
 * - `reconcileCatalogColorsAndParity`: Startup parity reconciler invoked from `server.ts`.
 *
 * Database tables touched:
 * - `imago_footfall_db.retail_brand_master`
 * - `imago_footfall_db.retail_category_master`
 * - `imago_footfall_db.retail_product_master`
 * - `imago_inventory_db.inv_catalog_skus`
 *
 * Service dependencies: None (direct MySQL cross-schema query when accessible).
 */
import { pool } from '../config/db';
import { parseColorMeta, parseStorageTier } from '../modules/kiosk/variantGrouper';

/**
 * Idempotent startup parity reconciler for Retail Product Master:
 * 1. Backfills any `inv_catalog_skus` missing from `retail_product_master` (resolving `model_name` collisions cleanly).
 * 2. Populates `variant_attributes_json` (`color`, `color_hex`, `storage`) on existing SKUs where `NULL`.
 * 3. Mirrors `variant_attributes_json` back to `inv_catalog_skus` where `NULL`.
 *
 * @returns Promise that resolves once parity reconciliation completes (errors are logged as warnings).
 */
export async function reconcileCatalogColorsAndParity(): Promise<void> {
  try {
    const [brands]: any = await pool.query('SELECT id, name FROM retail_brand_master');
    const [cats]: any = await pool.query('SELECT id, code, name FROM retail_category_master');
    if (!brands?.length || !cats?.length) return;

    // Identify SKUs present in inventory DB that have not yet been mirrored to retail_product_master
    const [invOnly]: any = await pool.query(
      `SELECT c.* FROM imago_inventory_db.inv_catalog_skus c
       LEFT JOIN retail_product_master p ON UPPER(p.sku_code) = UPPER(c.sku_code)
       WHERE p.sku_code IS NULL`
    ).catch(() => [[]]);

    let backfilledSkus = 0;
    for (const s of invOnly || []) {
      const bMatch = brands.find((b: any) => String(b.name || '').toLowerCase() === String(s.brand_name || '').toLowerCase()) || brands[0];
      const cMatch = cats.find((c: any) => String(c.code || '').toUpperCase() === String(s.category_code || '').toUpperCase()) || cats[0];
      const colorMeta = parseColorMeta(s.model_name || s.sku_code, s.variant_attributes_json, s.sku_code);
      const storage = parseStorageTier(s.model_name || s.sku_code);
      const attrs = s.variant_attributes_json || { color: colorMeta.name, color_hex: colorMeta.hex, storage };
      const baseModel = String(s.model_name || s.sku_code).trim();

      // Guard against unique (brand_id, model_name) key collisions by appending SKU code
      const [dupModel]: any = await pool.query(
        'SELECT id FROM retail_product_master WHERE brand_id = ? AND model_name = ? LIMIT 1',
        [bMatch.id, baseModel]
      );
      const safeModel = dupModel?.[0] ? `${baseModel} (${s.sku_code})` : baseModel;

      await pool.query(
        `INSERT IGNORE INTO retail_product_master
          (id, brand_id, brand_name, category_id, category_name, model_name, sku_code, variant_attributes_json, tracking_type, hsn_code, gst_rate_pct, msrp, cost_price, default_min_stock, default_reorder_point, default_target_max, is_active, is_buyback_allowed)
         VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`,
        [
          bMatch.id,
          s.brand_name || bMatch.name,
          cMatch.id,
          cMatch.name,
          safeModel,
          s.sku_code,
          JSON.stringify(attrs),
          s.tracking_type || 'SERIALIZED_IMEI',
          s.hsn_code || '85171300',
          s.gst_rate_pct ?? 18,
          s.mrp ?? 0,
          s.cost_price_target ?? 0,
          s.default_min_stock ?? 0,
          s.default_reorder_point ?? 0,
          s.default_target_max ?? 0
        ]
      ).catch(() => {});
      backfilledSkus++;
    }

    // Populate variant_attributes_json for any retail_product_master rows still missing color/storage metadata
    const [missingColorRows]: any = await pool.query(
      'SELECT id, sku_code, model_name, default_variant FROM retail_product_master WHERE variant_attributes_json IS NULL'
    );
    let colorBackfilled = 0;
    for (const r of missingColorRows || []) {
      const text = [r.model_name, r.default_variant].filter(Boolean).join(' ');
      const meta = parseColorMeta(text, null, r.sku_code);
      const storage = parseStorageTier(text || r.sku_code);
      const attrs = { color: meta.name, color_hex: meta.hex, storage };
      await pool.query('UPDATE retail_product_master SET variant_attributes_json = ? WHERE id = ?', [JSON.stringify(attrs), r.id]);
      // Mirror computed attributes back to inventory catalog if still NULL
      await pool.query(
        'UPDATE imago_inventory_db.inv_catalog_skus SET variant_attributes_json = COALESCE(variant_attributes_json, ?) WHERE UPPER(sku_code) = UPPER(?)',
        [JSON.stringify(attrs), r.sku_code]
      ).catch(() => {});
      colorBackfilled++;
    }

    if (backfilledSkus > 0 || colorBackfilled > 0) {
      console.log(`[Footfall Parity] Reconciled ${backfilledSkus} catalog SKUs and ${colorBackfilled} OEM color attributes.`);
    }
  } catch (err: any) {
    console.warn('[Footfall Parity Warning]', err?.message || err);
  }
}
