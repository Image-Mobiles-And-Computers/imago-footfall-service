/**
 * @module PosWebhookController
 * @description Handles POS transaction webhook ingestion, reconciling completed POS invoices
 * against active showroom walk-in sessions (or creating direct-checkout sessions), recording
 * conversion telemetry, updating Head Office sales pacing/spiff accruals, and stamping
 * approved HO price-exception tickets.
 *
 * Key Exports:
 * - `handlePosWebhook`: Reconciles a POS invoice callback into `retail_conversions` and `retail_walkin_sessions`
 * - `simulatePosSale`: Retired simulation endpoint returning HTTP 410 Gone
 *
 * DB Tables / Schemas Touched:
 * - `retail_conversions`, `retail_walkin_sessions`, `retail_session_timeline`,
 *   `retail_brand_master`, `ho_price_exception_requests`
 *
 * Service Dependencies:
 * - `salesCommandService` for real-time HO sales pacing and spiff contest accrual
 * - `fetchOrgBranches`, `findBranchInList`, `fetchInventorySkus` from `serviceClients`
 */
import { Request, Response } from 'express';
import { pool } from '../../config/db';
import { v4 as uuidv4 } from 'uuid';
import { salesCommandService } from '../sales-command/sales.service';
import {
  extractAuthHeader,
  fetchOrgBranches,
  findBranchInList,
  fetchInventorySkus
} from '../../utils/serviceClients';

/**
 * Reconciles an incoming POS checkout webhook against an active walk-in session (by explicit
 * `session_id` or normalized 10-digit customer phone) or creates a `DIRECT_CHECKOUT` session,
 * inserts the conversion record, logs the timeline transition, updates HO sales pacing, and
 * stamps any matching `ho_price_exception_requests` ticket.
 *
 * @param req - Express request carrying POS invoice, customer, SKU, and payment fields
 * @param res - Express response object
 * @returns JSON reconciliation result (`MATCHED_WALKIN`, `DIRECT_CHECKOUT`, or `ALREADY_RECONCILED`)
 * @throws {400} When `invoice_number` or `invoice_amount` is missing
 * @throws {500} On database transaction failure
 */
export const handlePosWebhook = async (req: Request, res: Response) => {
  const connection = await pool.getConnection();
  try {
    // Normalize camelCase/snake_case webhook payload fields from POS callers
    const session_id = req.body.session_id || req.body.sessionId;
    const rawBranchId = req.body.branch_id || req.body.branchId || req.body.branch || 'c9832255-2791-401d-88b5-a3d2c870c533';
    const pos_transaction_id = req.body.transaction_id || req.body.transactionId || null;
    const invoice_number = req.body.invoice_number || req.body.invoiceNumber;
    const invoice_amount = req.body.invoice_amount || req.body.invoiceAmount || req.body.netPayable || req.body.totalAmount;
    const customer_phone = req.body.customer_phone || req.body.customerPhone;
    const customer_name = req.body.customer_name || req.body.customerName;
    // Map free-form payment method strings into canonical enum values
    const rawPayMethod = String(req.body.payment_method || req.body.paymentMethod || 'MIXED').toUpperCase();
    const payment_method = rawPayMethod === 'CASH'
      ? 'CASH'
      : rawPayMethod === 'UPI'
        ? 'UPI'
        : rawPayMethod.includes('DEBIT')
          ? 'DEBIT_CARD'
          : rawPayMethod.includes('CARD') || rawPayMethod.includes('CREDIT')
            ? 'CREDIT_CARD'
            : rawPayMethod.includes('EMI') || rawPayMethod.includes('FINANCE')
              ? 'FINANCE_EMI'
              : 'MIXED';
    const sales_employee_id = req.body.sales_employee_id || req.body.salesEmployeeId;
    const sales_employee_name = req.body.sales_employee_name || req.body.salesEmployeeName;
    const sold_skus = req.body.sold_skus || req.body.soldSkus || req.body.items;

    if (!invoice_number || !invoice_amount) {
      return res.status(400).json({
        success: false,
        message: 'invoice_number and invoice_amount are required'
      });
    }

    // Dynamically resolve any showroom branch code (e.g. BR-SH-INDIRA, BR-SH-KORA, BR-SH-JAYA) to Org UUID
    let effectiveBranchId = rawBranchId;
    try {
      if (effectiveBranchId === '1aea7937-4abc-4bb3-bb48-283172b49b8c') {
        effectiveBranchId = 'c9832255-2791-401d-88b5-a3d2c870c533';
      } else {
        const branches = await fetchOrgBranches(extractAuthHeader(req));
        const matchedBranch = findBranchInList(branches, rawBranchId);
        if (matchedBranch?.id) {
          effectiveBranchId = matchedBranch.id;
        }
      }
    } catch {
      if (effectiveBranchId === 'BR-SH-INDIRA') effectiveBranchId = 'c9832255-2791-401d-88b5-a3d2c870c533';
    }

    await connection.beginTransaction();

    // 1. Idempotency Check: Avoid double-counting duplicate webhooks
    const [existingConv]: any = await connection.query(
      'SELECT id, session_id FROM retail_conversions WHERE invoice_number = ? OR (pos_transaction_id IS NOT NULL AND pos_transaction_id = ?)',
      [invoice_number, pos_transaction_id || '__NONE__']
    );

    if (existingConv[0]) {
      await connection.rollback();
      return res.json({
        success: true,
        status: 'ALREADY_RECONCILED',
        message: `Invoice #${invoice_number} has already been reconciled`,
        session_id: existingConv[0].session_id
      });
    }

    let targetSessionId: string | null = session_id || null;
    let matchType = targetSessionId ? 'MATCHED_WALKIN' : 'DIRECT_CHECKOUT';
    let matchedEmployeeId: string | null = sales_employee_id || null;
    let matchedEmployeeName: string | null = sales_employee_name || null;

    // 2. Reconciliation search: Match active walk-in by normalized 10-digit mobile number if session_id was not passed
    const cleanPhone10 = String(customer_phone || '').replace(/\D/g, '').slice(-10);
    if (!targetSessionId && cleanPhone10.length === 10) {
      const [candidates]: any = await connection.query(
        `SELECT id, status, entered_at, assigned_employee_id, assigned_employee_name
         FROM retail_walkin_sessions
         WHERE (branch_id = ? OR branch_id = ?)
           AND RIGHT(REPLACE(REPLACE(COALESCE(customer_phone, ''), ' ', ''), '+91', ''), 10) = ?
           AND status IN ('ENTERED', 'ENGAGED', 'PENDING_SALES_COMMAND', 'CHECKOUT_INITIATED')
         ORDER BY entered_at DESC
         LIMIT 1`,
        [effectiveBranchId, rawBranchId, cleanPhone10]
      );

      if (candidates[0]) {
        targetSessionId = candidates[0].id;
        matchType = 'MATCHED_WALKIN';
        matchedEmployeeId = matchedEmployeeId || candidates[0].assigned_employee_id;
        matchedEmployeeName = matchedEmployeeName || candidates[0].assigned_employee_name;
      }
    }

    // 3. Fallback: If no matching active walk-in exists, create a direct checkout session
    if (!targetSessionId) {
      matchType = 'DIRECT_CHECKOUT';
      targetSessionId = uuidv4();
      const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const sessionNumber = `WIN-${todayStr}-DIR-${invoice_number.replace(/[^A-Z0-9]/gi, '').slice(-4)}-${targetSessionId.slice(0, 3).toUpperCase()}`;

      await connection.query(
        `INSERT INTO retail_walkin_sessions (
          id, branch_id, session_number, customer_phone, customer_name, customer_type,
          primary_category_name, assigned_employee_id, assigned_employee_name,
          status, entered_at, exited_at, dwell_duration_seconds
        ) VALUES (?, ?, ?, ?, ?, 'NEW', 'POS Direct Checkout', ?, ?, 'CONVERTED', NOW(), NOW(), 120)`,
        [
          targetSessionId,
          effectiveBranchId,
          sessionNumber,
          customer_phone || null,
          customer_name || 'Walk-In Customer',
          matchedEmployeeId || null,
          matchedEmployeeName || 'Cashier Desk'
        ]
      );
    } else {
      // Update matched walk-in session to CONVERTED and enrich customer phone/name
      // Clamp dwell_duration_seconds to >= 60s to avoid zero-second anomalies on rapid checkouts
      await connection.query(
        `UPDATE retail_walkin_sessions
         SET status = 'CONVERTED',
             customer_phone = COALESCE(?, customer_phone),
             customer_name = CASE WHEN customer_name IS NULL OR customer_name = 'Anonymous Guest' THEN ? ELSE customer_name END,
             exited_at = NOW(),
             dwell_duration_seconds = GREATEST(60, TIMESTAMPDIFF(SECOND, entered_at, NOW()))
         WHERE id = ?`,
        [customer_phone || null, customer_name || 'Walk-In Customer', targetSessionId]
      );
    }

    // 4. Record converted sale in retail_conversions with full POS + SKU + Serial/IMEI linkage
    const conversionId = uuidv4();
    const hasWarrantyAttach = Boolean(
      req.body.has_warranty_attach ||
      (Array.isArray(sold_skus) && sold_skus.some((s: any) => s.warranty_attached || /care|warranty|applecare/i.test(s.name || '')))
    );
    const productSku = req.body.product_sku || (Array.isArray(sold_skus) && sold_skus[0]?.sku ? sold_skus[0].sku : null);
    const serialNumber = req.body.serial_number || req.body.serialNumber || (Array.isArray(sold_skus) && sold_skus[0]?.serial ? sold_skus[0].serial : null);

    // Resolve brand name from payload, inventory service SKU lookup, or product name heuristics
    let brandName: string | null = req.body.brand_name || null;
    if (!brandName && productSku) {
      try {
        const skus = await fetchInventorySkus(productSku, extractAuthHeader(req));
        /** Inventory SKU record matching the sold product SKU code. */
        const matchedSku = skus.find((s: any) => String(s.sku_code || '').toUpperCase() === String(productSku).toUpperCase());
        if (matchedSku?.brand_name) brandName = matchedSku.brand_name;
      } catch {
        // fallback below
      }
    }
    if (!brandName && Array.isArray(sold_skus) && sold_skus.length > 0) {
      const n = String(sold_skus[0].name || '');
      brandName = /iphone|macbook|ipad|apple|airpods|vision/i.test(n)
        ? 'Apple'
        : /galaxy|samsung/i.test(n)
          ? 'Samsung'
          : /oneplus/i.test(n)
            ? 'OnePlus'
            : null;
    }

    // Resolve brand FK against retail_brand_master (by id, code, or name)
    let brandId: string | null = null;
    if (req.body.brand_id || brandName) {
      const [brandRows]: any = await connection.query(
        `SELECT id, name FROM retail_brand_master
         WHERE id = ? OR UPPER(code) = UPPER(?) OR ? LIKE CONCAT('%', name, '%') OR name LIKE CONCAT('%', ?, '%')
         ORDER BY (id = ?) DESC LIMIT 1`,
        [req.body.brand_id || '', brandName || '', brandName || '', brandName || '', req.body.brand_id || '']
      );
      if (brandRows.length) {
        brandId = brandRows[0].id;
        brandName = brandRows[0].name;
      }
    }

    await connection.query(
      `INSERT INTO retail_conversions (
        id, session_id, branch_id, invoice_number, pos_transaction_id, invoice_amount, payment_method,
        sales_employee_id, sales_employee_name, sold_skus, has_warranty_attach, brand_name, brand_id, product_sku, serial_number, converted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        conversionId,
        targetSessionId,
        effectiveBranchId,
        invoice_number,
        pos_transaction_id,
        invoice_amount,
        payment_method || 'UPI',
        matchedEmployeeId || null,
        matchedEmployeeName || null,
        JSON.stringify(sold_skus || []),
        hasWarrantyAttach ? 1 : 0,
        brandName,
        brandId,
        productSku,
        serialNumber
      ]
    );

    // 5. Add timeline log
    await connection.query(
      `INSERT INTO retail_session_timeline (id, session_id, from_status, to_status, triggered_by_user_id, notes)
       VALUES (UUID(), ?, 'ENGAGED', 'CONVERTED', ?, ?)`,
      [
        targetSessionId,
        sales_employee_id || null,
        `Reconciled automatically with POS Invoice #${invoice_number} (₹${invoice_amount})`
      ]
    );

    // 6. Real-time Head Office Sales Command pacing update & Spiff Contest Accrual
    try {
      const unitsCount = Array.isArray(sold_skus) && sold_skus.length > 0 ? sold_skus.length : 1;
      await salesCommandService.recordRetailSaleConversion(
        effectiveBranchId,
        Number(invoice_amount),
        unitsCount,
        connection,
        {
          salesEmployeeId: sales_employee_id,
          salesEmployeeName: sales_employee_name,
          invoiceNumber: invoice_number,
          brandName: brandName || undefined
        }
      );
    } catch (pacingErr) {
      console.error('[POS Webhook] Failed to update HO sales pacing:', pacingErr);
    }

    // 7. Stamp remote price exception ticket if discount authorization code, ticket ID, walkin session, or phone matched
    try {
      const discountTicketId = req.body.discount_ticket_id || null;
      const authCode = req.body.authorization_code || null;
      const cleanPhone = String(customer_phone || '').replace(/\D/g, '').slice(-10);
      if (discountTicketId || authCode || targetSessionId || cleanPhone.length === 10) {
        await connection.query(
          `UPDATE ho_price_exception_requests
           SET converted_invoice_number = ?
           WHERE converted_invoice_number IS NULL
             AND (
               id = ?
               OR UPPER(authorization_code) = UPPER(?)
               OR (walkin_session_id = ? AND status IN ('APPROVED', 'COUNTER_OFFERED'))
               OR (? != '' AND RIGHT(REPLACE(REPLACE(COALESCE(customer_phone, ''), ' ', ''), '+91', ''), 10) = ? AND status IN ('APPROVED', 'COUNTER_OFFERED'))
             )`,
          [invoice_number, discountTicketId, authCode || '', targetSessionId, cleanPhone, cleanPhone]
        );
      }
    } catch (ticketErr) {
      console.warn('[POS Webhook] Could not stamp ho_price_exception_requests:', ticketErr);
    }

    await connection.commit();

    console.log(`[POS Webhook] ✅ Reconciled Invoice #${invoice_number} (₹${invoice_amount}) -> Session ${targetSessionId} (${matchType})`);

    res.status(200).json({
      success: true,
      status: matchType,
      message: `Invoice #${invoice_number} successfully reconciled`,
      session_id: targetSessionId,
      conversion_id: conversionId
    });
  } catch (error: any) {
    await connection.rollback();
    console.error('[POS Webhook] ❌ Error processing transaction:', error);
    res.status(500).json({ success: false, message: 'POS Webhook Processing Failed', error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * Retired manual POS sale simulator endpoint. Always responds with HTTP 410 Gone
 * directing callers to complete real checkout in the POS Terminal.
 *
 * @param _req - Unused Express request
 * @param res - Express response object
 * @returns HTTP 410 JSON error payload
 */
export const simulatePosSale = async (_req: Request, res: Response) => {
  return res.status(410).json({
    success: false,
    code: 'MANUAL_SIMULATION_RETIRED',
    message: 'Simulated/manual floor conversions are retired. Complete checkout in the POS Terminal to automatically generate a verified invoice, deduct inventory stock, and convert the walk-in session.'
  });
};
