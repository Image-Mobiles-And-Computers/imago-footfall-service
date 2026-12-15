/**
 * @module database/migrations/reconcile_conversions_pos_inventory
 * @description
 * One-shot cross-domain reconciliation script aligning historical
 * `imago_footfall_db.retail_conversions` with `imago-pos-service` transactions
 * and `imago-inventory-service` serialized stock.
 *
 * Execution steps:
 * 1. Verifies/applies Migration 017 (`pos_transaction_id`, `serial_number`, and indexes).
 * 2. Provisions opening OnePlus serialized stock via `inventory.serialized_item.provisioned`
 *    if fewer than 20 non-demo `IN_STOCK` units exist.
 * 3. Backfills orphan `retail_conversions` (missing from POS) by claiming matching
 *    `IN_STOCK` serialized units, computing GST-inclusive tax splits, emitting
 *    `inventory.serialized_item.sold` + `pos.transaction.backfill` events, and
 *    updating `retail_conversions`.
 * 4. Links completed retail POS `SALE` transactions that lack a corresponding
 *    `retail_conversions` row (creating `CONVERTED` walk-in sessions when absent).
 * 5. Runs post-reconciliation integrity verification counts.
 *
 * Key exports: None (standalone CLI script; invokes `run()` at module load).
 *
 * Database tables touched:
 * - `imago_footfall_db.retail_conversions`
 * - `imago_footfall_db.retail_walkin_sessions`
 * - `imago_footfall_db.retail_brand_master`
 *
 * Service dependencies:
 * - `imago-org-service`, `imago-inventory-service`, `imago-pos-service`,
 *   `imago-hr-service`, and `@image-mobiles-and-computers/event-bus`
 *   (via `utils/serviceClients`).
 */
import mysql from 'mysql2/promise';
import crypto from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import {
  fetchOrgBranches,
  fetchOrgUsers,
  fetchInventoryWarehouses,
  fetchInventorySkus,
  fetchInventorySerializedItems,
  fetchPosRegisters,
  fetchPosShifts,
  fetchPosTransactions,
  fetchHrEmployees,
  emitDomainEvent
} from '../../utils/serviceClients';

/**
 * Generates a valid 15-digit Luhn-checksummed IMEI from a 14-digit numeric prefix.
 *
 * @param prefix14 - Seed string; non-digits are stripped and padded/truncated to 14 digits.
 * @returns 15-digit IMEI string with trailing Luhn check digit.
 */
function generateLuhnImei(prefix14: string): string {
  const digits = prefix14.replace(/\D/g, '').slice(0, 14).padEnd(14, '0');
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    let d = parseInt(digits[i], 10);
    // Double every odd-indexed digit (0-based) per Luhn algorithm
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  const check = (10 - (sum % 10)) % 10;
  return `${digits}${check}`;
}

/**
 * Normalizes heterogeneous payment/tender labels into canonical POS tender enums.
 *
 * @param raw - Raw payment method string from conversion or POS payload.
 * @returns One of `'CASH' | 'CARD' | 'UPI' | 'EMI' | 'VOUCHER'`.
 */
function normalizeTenderType(raw: string | null | undefined): 'CASH' | 'CARD' | 'UPI' | 'EMI' | 'VOUCHER' {
  const u = String(raw || 'UPI').toUpperCase();
  if (u.includes('CASH')) return 'CASH';
  if (u.includes('CARD') || u.includes('CREDIT') || u.includes('DEBIT')) return 'CARD';
  if (u.includes('EMI') || u.includes('BAJAJ') || u.includes('FINANCE')) return 'EMI';
  if (u.includes('VOUCH')) return 'VOUCHER';
  return 'UPI';
}

/**
 * Maps free-form brand or product model strings to a canonical OEM brand name.
 *
 * @param brand - Raw brand or product name string.
 * @returns Canonical brand name (defaults to `'Apple'` if unrecognized).
 */
function canonicalBrandMatch(brand: string | null | undefined): string {
  const b = String(brand || '').toLowerCase();
  if (b.includes('apple') || b.includes('iphone') || b.includes('macbook') || b.includes('ipad')) return 'Apple';
  if (b.includes('samsung') || b.includes('galaxy')) return 'Samsung';
  if (b.includes('oneplus') || b.includes('nord')) return 'OnePlus';
  if (b.includes('google') || b.includes('pixel')) return 'Google';
  if (b.includes('hp')) return 'HP';
  if (b.includes('sony')) return 'Sony';
  if (b.includes('dell')) return 'Dell';
  if (b.includes('lenovo')) return 'Lenovo';
  if (b.includes('asus')) return 'Asus';
  if (b.includes('vivo')) return 'Vivo';
  if (b.includes('xiaomi')) return 'Xiaomi';
  if (b.includes('boat')) return 'boAt';
  return 'Apple';
}

/**
 * Executes the 5-step conversion/POS/inventory reconciliation workflow inside a
 * database transaction and exits with code `1` on unrecoverable failure.
 *
 * @returns Promise that resolves after integrity verification and connection cleanup.
 */
async function run() {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'IMAGE@Local!2026',
    multipleStatements: true
  });

  try {
    console.log('=== Step 1: Apply Migration 017 (pos_transaction_id & serial_number on retail_conversions) ===');
    const [colCheck]: any = await conn.query(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = 'imago_footfall_db' AND TABLE_NAME = 'retail_conversions'
         AND COLUMN_NAME IN ('pos_transaction_id', 'serial_number')`
    );
    const existingCols = new Set(colCheck.map((r: any) => r.COLUMN_NAME));
    if (!existingCols.has('pos_transaction_id')) {
      await conn.query(`ALTER TABLE imago_footfall_db.retail_conversions ADD COLUMN pos_transaction_id VARCHAR(64) NULL AFTER invoice_number`);
    }
    if (!existingCols.has('serial_number')) {
      await conn.query(`ALTER TABLE imago_footfall_db.retail_conversions ADD COLUMN serial_number VARCHAR(64) NULL AFTER product_sku`);
    }
    // Create lookup indexes idempotently for invoice, POS txn, and serial reconciliation
    for (const [idxName, col] of [
      ['idx_rc_invoice_number', 'invoice_number'],
      ['idx_rc_pos_txn_id', 'pos_transaction_id'],
      ['idx_rc_serial_number', 'serial_number']
    ]) {
      const [idx]: any = await conn.query(
        `SELECT COUNT(*) AS c FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA = 'imago_footfall_db' AND TABLE_NAME = 'retail_conversions' AND INDEX_NAME = ?`,
        [idxName]
      );
      if (Number(idx[0]?.c || 0) === 0) {
        await conn.query(`CREATE INDEX ${idxName} ON imago_footfall_db.retail_conversions (${col})`);
      }
    }
    console.log('✅ Migration 017 verified.');

    // Load lookup maps via service clients in parallel
    const [
      branches,
      users,
      warehouses,
      registers,
      shifts,
      allSkus,
      allSerials,
      posTxns,
      hrEmployees
    ] = await Promise.all([
      fetchOrgBranches(),
      fetchOrgUsers(),
      fetchInventoryWarehouses(),
      fetchPosRegisters(),
      fetchPosShifts(),
      fetchInventorySkus(),
      fetchInventorySerializedItems(),
      fetchPosTransactions({ limit: '500' }),
      fetchHrEmployees()
    ]);

    const branchById = new Map<string, any>();
    const branchByCode = new Map<string, any>();
    for (const b of branches) {
      branchById.set(b.id, b);
      branchByCode.set(String(b.code || '').toUpperCase(), b);
    }

    const whIdByBranchCode = new Map<string, string>();
    for (const w of warehouses) {
      whIdByBranchCode.set(String(w.warehouse_code || '').toUpperCase(), w.warehouse_id);
    }
    const centralWhId = whIdByBranchCode.get('BR-WH-CENTRAL') || '51058ef9-6162-4a12-9bf7-2e995e450345';

    const regByBranchCode = new Map<string, string>();
    for (const r of registers) {
      const code = String(r.branch_id || '').toUpperCase();
      if (code && !regByBranchCode.has(code)) regByBranchCode.set(code, r.register_id);
    }

    const shiftByBranchCode = new Map<string, string>();
    for (const sh of shifts) {
      const code = String(sh.branch_id || '').toUpperCase();
      if (code && !shiftByBranchCode.has(code)) shiftByBranchCode.set(code, sh.shift_id);
    }
    const fallbackShiftId = shifts[0]?.shift_id || null;

    const skuByKey = new Map<string, any>();
    for (const s of allSkus) {
      if (s.sku_id) skuByKey.set(String(s.sku_id), s);
      if (s.sku_code) skuByKey.set(String(s.sku_code), s);
    }

    const serialByKey = new Map<string, any>();
    for (const si of allSerials) {
      if (si.imei_1) serialByKey.set(String(si.imei_1), si);
      if (si.serial_no) serialByKey.set(String(si.serial_no), si);
    }

    const userById = new Map<string, any>(users.map((u: any) => [String(u.id), u]));
    const empByAnyId = new Map<string, any>();
    for (const e of hrEmployees) {
      if (e.id) empByAnyId.set(String(e.id), e);
      if (e.user_id) empByAnyId.set(String(e.user_id), e);
      if (e.employee_code) empByAnyId.set(String(e.employee_code), e);
    }

    const [brandMasters]: any = await conn.query(`SELECT id, code, name FROM imago_footfall_db.retail_brand_master`);
    /**
     * Resolves a canonical brand name to its matching `retail_brand_master` record.
     *
     * @param brandName - Canonical brand name to match against master records
     * @returns Matching brand master row, or `null` if none found
     */
    const findBrandMaster = (brandName: string) => {
      const target = brandName.toLowerCase();
      return (
        brandMasters.find((b: any) => String(b.name).toLowerCase() === target) ||
        brandMasters.find((b: any) => String(b.name).toLowerCase().includes(target) || target.includes(String(b.name).toLowerCase())) ||
        null
      );
    };

    console.log('\n=== Step 2: Ensure OnePlus Opening Stock Cushion (+20 serialized units if < 20 IN_STOCK) ===');
    /** In-stock, non-demo serialized OnePlus items currently available in inventory. */
    const opInStockItems = allSerials.filter((si: any) => {
      const s = skuByKey.get(String(si.sku_id)) || skuByKey.get(String(si.sku_code));
      return String(s?.brand_name || '').toLowerCase().includes('oneplus') &&
        si.status === 'IN_STOCK' &&
        !si.is_demo;
    });
    const opInStock = opInStockItems.length;
    if (opInStock < 20) {
      // Exclude service spare parts (PART-*) and prioritize flagship MRP SKUs
      /** Non-spare-part OnePlus SKUs sorted by descending MRP for opening stock provisioning. */
      const opSkus = allSkus
        .filter((s: any) => String(s.brand_name || '').toLowerCase().includes('oneplus') && !String(s.sku_code || '').startsWith('PART-'))
        .sort((a: any, b: any) => Number(b.mrp || 0) - Number(a.mrp || 0));

      if (opSkus.length > 0) {
        const allocations = [
          { branchCode: 'BR-SH-INDIRA', count: 8 },
          { branchCode: 'BR-SH-KORA', count: 6 },
          { branchCode: 'BR-SH-JAYA', count: 6 }
        ];
        let seq = 1001;
        let added = 0;
        for (const alloc of allocations) {
          const whId = whIdByBranchCode.get(alloc.branchCode) || centralWhId;
          for (let i = 0; i < alloc.count; i++) {
            const sku = opSkus[i % opSkus.length];
            const imei = generateLuhnImei(`8692410726${String(seq++).padStart(4, '0')}`);
            const itemId = `ser-op-grn-${uuidv4().slice(0, 10)}`;
            // Approximate landed cost at 82% of MRP for opening stock valuation
            const landedCost = Math.round(Number(sku.mrp || 54999) * 0.82 * 100) / 100;
            const payload = { action: 'GRN_OPENING_STOCK', skuCode: sku.sku_code, imei, branchCode: alloc.branchCode, grn: 'GRN-2026-OP-OPENING' };
            const hash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');

            emitDomainEvent('inventory.serialized_item.provisioned', {
              itemId,
              skuId: sku.sku_id,
              skuCode: sku.sku_code,
              trackingType: 'SERIALIZED_IMEI',
              imei1: imei,
              serialNo: `OP26${seq}`,
              warehouseId: whId,
              binCoordinate: 'BIN-SHOWROOM-OP1',
              status: 'IN_STOCK',
              landedCost,
              grnId: 'GRN-2026-OP-OPENING',
              auditHash: hash
            });
            added++;
          }
        }
        console.log(`✅ Emitted provisioning events for ${added} serialized OnePlus opening stock units (was ${opInStock} IN_STOCK).`);
      }
    } else {
      console.log(`ℹ️ OnePlus already has ${opInStock} IN_STOCK units; skipping opening GRN.`);
    }

    console.log('\n=== Step 3: Backfill All Orphan retail_conversions -> POS Transactions + Real SKU + Real Serial/IMEI + Inventory SOLD ===');
    const posByInvoice = new Map<string, any>();
    for (const pt of posTxns) {
      if (pt.invoice_number) posByInvoice.set(String(pt.invoice_number), pt);
    }

    const [allConvs]: any = await conn.query(`
      SELECT rc.*, ws.customer_name, ws.customer_phone, ws.session_number
      FROM imago_footfall_db.retail_conversions rc
      LEFT JOIN imago_footfall_db.retail_walkin_sessions ws ON ws.id = rc.session_id
      ORDER BY rc.converted_at ASC
    `);
    /** Retail conversion records that have no matching POS transaction by invoice number. */
    const orphanConvs = allConvs.filter((rc: any) => !posByInvoice.has(String(rc.invoice_number)));
    console.log(`Found ${orphanConvs.length} orphan retail_conversions without POS entries.`);

    await conn.beginTransaction();
    let backfilledCount = 0;
    // Track claimed item IDs in memory so two conversions never claim the same serial
    const claimedItemIds = new Set<string>();

    for (const rc of orphanConvs) {
      const br = branchById.get(rc.branch_id) || branchByCode.get(String(rc.branch_id).toUpperCase()) || branchByCode.get('BR-SH-INDIRA');
      const branchCode = String(br?.code || 'BR-SH-INDIRA').toUpperCase();
      const registerId = regByBranchCode.get(branchCode) || 'reg-ind-01';
      const preferredWhId = whIdByBranchCode.get(branchCode) || centralWhId;
      const canonicalBrand = canonicalBrandMatch(rc.brand_name || 'Apple');
      const bm = findBrandMaster(canonicalBrand);
      const targetAmt = Number(rc.invoice_amount || 79900);

      // Rank available non-demo IN_STOCK serials: prefer branch warehouse, then central, then closest MRP
      /** Candidate in-stock non-demo serialized items for the conversion's brand, ranked by warehouse and MRP proximity. */
      const serialCandidates = allSerials
        .filter((si: any) => {
          if (claimedItemIds.has(si.item_id)) return false;
          if (si.status !== 'IN_STOCK' || si.is_demo) return false;
          const s = skuByKey.get(String(si.sku_id)) || skuByKey.get(String(si.sku_code));
          if (!s || String(s.sku_code || '').startsWith('PART-')) return false;
          return String(s.brand_name || '').toLowerCase().includes(canonicalBrand.toLowerCase());
        })
        .sort((a: any, b: any) => {
          /**
           * Ranks a serialized item's location priority (0 = branch warehouse, 1 = central warehouse, 2 = other).
           *
           * @param si - Serialized inventory item record
           * @returns Numeric location rank for sorting
           */
          const locRank = (si: any) => si.current_location_id === preferredWhId ? 0 : si.current_location_id === centralWhId ? 1 : 2;
          const lr = locRank(a) - locRank(b);
          if (lr !== 0) return lr;
          const sa = skuByKey.get(String(a.sku_id)) || skuByKey.get(String(a.sku_code));
          const sb = skuByKey.get(String(b.sku_id)) || skuByKey.get(String(b.sku_code));
          return Math.abs(Number(sa?.mrp || 0) - targetAmt) - Math.abs(Number(sb?.mrp || 0) - targetAmt);
        });

      if (!serialCandidates.length) {
        console.warn(`⚠️ No IN_STOCK serialized inventory available for brand "${canonicalBrand}" (conversion ${rc.id}); skipping.`);
        continue;
      }

      const rawUnit = serialCandidates[0];
      claimedItemIds.add(rawUnit.item_id);
      const unitSku = skuByKey.get(String(rawUnit.sku_id)) || skuByKey.get(String(rawUnit.sku_code)) || {};
      const serialOrImei = rawUnit.imei_1 || rawUnit.serial_no;
      // Back-calculate GST-exclusive subtotal and CGST/SGST split preserving exact net total
      const gstRate = Number(unitSku.gst_rate_pct || 18);
      const subtotalExclTax = Math.round((targetAmt / (1 + gstRate / 100)) * 100) / 100;
      const totalTax = Math.round((targetAmt - subtotalExclTax) * 100) / 100;
      const cgst = Math.round((totalTax / 2) * 100) / 100;
      const sgst = Math.round((totalTax - cgst) * 100) / 100;

      const convDate = rc.converted_at ? new Date(rc.converted_at) : new Date();
      const txnId = `txn-rec-${uuidv4().slice(0, 12)}`;
      const txnNum = `TXN-2026-${Math.floor(100000 + Math.random() * 899999)}`;
      const tenderType = normalizeTenderType(rc.payment_method);
      const shiftId = shiftByBranchCode.get(branchCode) || fallbackShiftId;

      emitDomainEvent('inventory.serialized_item.sold', {
        itemId: rawUnit.item_id,
        serialOrImei,
        skuCode: rawUnit.sku_code,
        invoiceNumber: rc.invoice_number,
        sellingPrice: targetAmt,
        landedCost: rawUnit.landed_cost,
        branchCode,
        reconciledFromConversionId: rc.id,
        timestamp: convDate.toISOString()
      });

      emitDomainEvent('pos.transaction.backfill', {
        transactionId: txnId,
        transactionNumber: txnNum,
        invoiceNumber: rc.invoice_number,
        branchCode,
        registerId,
        shiftId,
        salesExecutiveId: rc.sales_employee_id || 'CASHIER-USR-01',
        customerName: rc.customer_name || 'Walk-In Customer',
        customerPhone: rc.customer_phone || '9876543210',
        subtotalExclTax,
        cgst,
        sgst,
        totalTax,
        netPayable: targetAmt,
        tenderType,
        footfallSessionId: rc.session_id || null,
        skuId: rawUnit.sku_id,
        skuCode: rawUnit.sku_code,
        modelName: unitSku.model_name,
        serialOrImei,
        createdAt: convDate.toISOString()
      });

      const soldSkusJson = JSON.stringify([
        {
          sku_id: rawUnit.sku_id,
          sku: rawUnit.sku_code,
          name: unitSku.model_name,
          brand: canonicalBrand,
          serial: serialOrImei,
          qty: 1,
          amount: targetAmt
        }
      ]);
      await conn.query(
        `UPDATE imago_footfall_db.retail_conversions
         SET pos_transaction_id = ?,
             product_sku = ?,
             serial_number = ?,
             brand_id = ?,
             brand_name = ?,
             sold_skus = ?
         WHERE id = ?`,
        [txnId, rawUnit.sku_code, serialOrImei, bm?.id || rc.brand_id, bm?.name || canonicalBrand, soldSkusJson, rc.id]
      );

      backfilledCount++;
    }
    console.log(`✅ Backfilled ${backfilledCount} historical conversions into POS + Inventory SOLD events.`);

    console.log('\n=== Step 4: Reconcile Existing Retail POS SALE Transactions -> retail_conversions ===');
    const [existingConvRows]: any = await conn.query(`SELECT invoice_number, pos_transaction_id FROM imago_footfall_db.retail_conversions`);
    const convInvoiceSet = new Set(existingConvRows.map((r: any) => String(r.invoice_number)));
    const convTxnIdSet = new Set(existingConvRows.map((r: any) => String(r.pos_transaction_id)));

    // Only reconcile completed retail showroom (BR-SH-*) sales not already recorded in retail_conversions
    /** Completed retail showroom POS sale transactions not yet linked to `retail_conversions`. */
    const unlinkedPos = posTxns.filter((t: any) =>
      t.transaction_type === 'SALE' &&
      t.transaction_status === 'COMPLETED' &&
      String(t.branch_id || '').startsWith('BR-SH-') &&
      !convInvoiceSet.has(String(t.invoice_number)) &&
      !convTxnIdSet.has(String(t.transaction_id))
    );

    let posLinkedCount = 0;
    for (const pt of unlinkedPos) {
      const br = branchByCode.get(String(pt.branch_id || '').toUpperCase()) || branchById.get(pt.branch_id);
      const effectiveBranchId = br?.id || 'c9832255-2791-401d-88b5-a3d2c870c533';
      const items = pt.items || [];
      const firstItem = items[0] || {};
      const firstSku = skuByKey.get(String(firstItem.sku_code || '')) || skuByKey.get(String(firstItem.sku_id || ''));
      const brandName = canonicalBrandMatch(firstSku?.brand_name || firstItem.product_name);
      const bm = findBrandMaster(brandName);

      const emp = pt.sales_executive_id ? empByAnyId.get(String(pt.sales_executive_id)) : null;
      const usr = emp?.user_id ? userById.get(String(emp.user_id)) : pt.sales_executive_id ? userById.get(String(pt.sales_executive_id)) : null;
      const empFullName = (usr?.full_name || emp?.employee_code || '').trim() || 'Showroom Associate';

      // Verify existing footfall_session_id or synthesize a CONVERTED walk-in session for POS-direct sales
      let sessionId = pt.footfall_session_id || null;
      if (sessionId) {
        const [wsCheck]: any = await conn.query(`SELECT id FROM imago_footfall_db.retail_walkin_sessions WHERE id = ? LIMIT 1`, [sessionId]);
        if (!wsCheck.length) sessionId = null;
      }
      if (!sessionId) {
        sessionId = uuidv4();
        const dtStr = new Date(pt.created_at || Date.now()).toISOString().slice(0, 10).replace(/-/g, '');
        const sessNum = `WIN-${dtStr}-POS-${String(pt.invoice_number).replace(/[^A-Z0-9]/gi, '').slice(-4)}-${sessionId.slice(0, 3).toUpperCase()}`;
        await conn.query(
          `INSERT INTO imago_footfall_db.retail_walkin_sessions (
             id, branch_id, session_number, customer_phone, customer_name, customer_type,
             primary_category_name, assigned_employee_id, assigned_employee_name,
             status, entered_at, exited_at, dwell_duration_seconds
           ) VALUES (?, ?, ?, ?, ?, 'NEW', 'POS Direct Checkout', ?, ?, 'CONVERTED', ?, ?, 300)`,
          [
            sessionId,
            effectiveBranchId,
            sessNum,
            pt.customer_phone || null,
            pt.customer_name || 'Walk-In Customer',
            pt.sales_executive_id || null,
            empFullName,
            pt.created_at,
            pt.created_at
          ]
        );
        emitDomainEvent('pos.transaction.session_linked', {
          transactionId: pt.transaction_id,
          footfallSessionId: sessionId
        });
      } else {
        await conn.query(
          `UPDATE imago_footfall_db.retail_walkin_sessions
           SET status = 'CONVERTED', exited_at = COALESCE(exited_at, ?)
           WHERE id = ?`,
          [pt.created_at, sessionId]
        );
      }

      const payMethod = normalizeTenderType(pt.payment_method);
      const mappedPayMethod = payMethod === 'CASH'
        ? 'CASH'
        : payMethod === 'UPI'
          ? 'UPI'
          : payMethod === 'CARD'
            ? 'CREDIT_CARD'
            : payMethod === 'EMI'
              ? 'FINANCE_EMI'
              : 'MIXED';

      /** Normalized line-item SKU payload derived from POS transaction items. */
      const soldSkus = items.map((x: any) => {
        const xSku = skuByKey.get(String(x.sku_code || '')) || skuByKey.get(String(x.sku_id || ''));
        return {
          sku_id: x.sku_id,
          sku: x.sku_code,
          name: x.product_name,
          brand: canonicalBrandMatch(xSku?.brand_name || x.product_name),
          serial: x.scanned_serial_or_imei || null,
          qty: Number(x.quantity || 1),
          amount: Number(x.line_total || 0)
        };
      });

      await conn.query(
        `INSERT INTO imago_footfall_db.retail_conversions (
           id, session_id, branch_id, invoice_number, pos_transaction_id, invoice_amount, payment_method,
           sales_employee_id, sales_employee_name, sold_skus, has_warranty_attach, brand_name, brand_id, product_sku, serial_number, converted_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
        [
          uuidv4(),
          sessionId,
          effectiveBranchId,
          pt.invoice_number,
          pt.transaction_id,
          pt.net_payable,
          mappedPayMethod,
          pt.sales_executive_id || null,
          empFullName,
          JSON.stringify(soldSkus),
          bm?.name || brandName,
          bm?.id || null,
          firstItem.sku_code || null,
          firstItem.scanned_serial_or_imei || null,
          pt.created_at
        ]
      );
      posLinkedCount++;
    }
    console.log(`✅ Linked ${posLinkedCount} existing POS retail sales to retail_conversions & walk-in sessions.`);

    await conn.commit();

    console.log('\n=== Step 5: Post-Reconciliation Integrity Verification ===');
    const [v3]: any = await conn.query(`
      SELECT COUNT(*) AS missing_serial_or_sku
      FROM imago_footfall_db.retail_conversions
      WHERE product_sku IS NULL OR product_sku = '' OR serial_number IS NULL OR serial_number = '' OR pos_transaction_id IS NULL
    `);
    console.table([
      {
        orphan_conversions: orphanConvs.length - backfilledCount,
        unlinked_pos_sales: unlinkedPos.length - posLinkedCount,
        missing_serial_or_sku: v3[0].missing_serial_or_sku
      }
    ]);
  } catch (err) {
    await conn.rollback().catch(() => {});
    console.error('❌ Reconciliation failed, rolled back:', err);
    process.exit(1);
  } finally {
    await conn.end();
  }
}

run();
