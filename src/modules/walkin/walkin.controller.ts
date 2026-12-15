/**
 * @module WalkinController
 * @description Manages the full lifecycle of showroom walk-in sessions: registration with VIP
 * roster detection/auto-enrollment, active floor board retrieval, associate assignment/acceptance/
 * unassignment/rejection, target POS SKU tagging, checkout initiation, lost-opportunity logging,
 * paginated history, and fast 10-digit mobile customer lookup for POS auto-population.
 *
 * Key Exports:
 * - `createWalkIn`, `getActiveWalkIns`, `getAllWalkIns`
 * - `reassignWalkIn`, `acceptWalkIn`, `unassignWalkIn`, `rejectWalkIn`
 * - `updateWalkInSku`, `markCheckoutInitiated`, `logLostOpportunity`
 * - `manualLinkConversion`, `lookupCustomer`
 *
 * DB Tables / Schemas Touched:
 * - `retail_walkin_sessions`, `retail_session_timeline`, `retail_lost_opportunities`,
 *   `retail_conversions`, `retail_reason_taxonomies`, `retail_product_master`,
 *   `ho_price_exception_requests`
 *
 * Service Dependencies:
 * - `resolveBranchScope`, `isGlobalUser` for RBAC branch isolation
 * - `fetchNplVipClients`, `fetchPosTransactions`, `emitDomainEvent`, `extractAuthHeader`
 */
import { Request, Response } from 'express';
import { pool } from '../../config/db';
import { v4 as uuidv4 } from 'uuid';
import { AuthRequest } from '../../middleware/auth';
import { resolveBranchScope, isGlobalUser } from '../../middleware/rbacScope';
import { salesCommandService } from '../sales-command/sales.service';
import {
  extractAuthHeader,
  fetchNplVipClients,
  fetchPosTransactions,
  emitDomainEvent
} from '../../utils/serviceClients';

/**
 * Strips non-digit characters and returns the trailing 10 digits of a phone number
 * for consistent cross-service matching.
 *
 * @param phone - Raw phone string (may include `+91`, spaces, or dashes)
 * @returns Normalized 10-digit string (or shorter if input has fewer than 10 digits)
 */
function normalizePhone10(phone?: string | null): string {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

/**
 * Registers a new showroom walk-in session, generates a daily sequential `WIN-YYYYMMDD-NNN`
 * session number, checks NPL VIP roster status (auto-enrolling new customers via domain event),
 * and records the initial transition in `retail_session_timeline`.
 *
 * @param req - Authenticated request with `branch_id`, optional customer details, category, SKU, and assigned associate
 * @param res - Express response object
 * @returns HTTP 201 with the newly created `retail_walkin_sessions` row
 * @throws {400} When `branch_id` cannot be resolved
 * @throws {500} On database transaction failure
 */
export const createWalkIn = async (req: AuthRequest, res: Response) => {
  const connection = await pool.getConnection();
  try {
    const {
      branch_id,
      customer_phone,
      customer_name,
      primary_category_id,
      primary_category_name,
      assigned_employee_id,
      assigned_employee_name,
      requested_sku_code,
      requested_product_sku,
      requested_product_name
    } = req.body;
    const skuCodeVal = (requested_sku_code || requested_product_sku || '').trim() || null;
    const skuNameVal = (requested_product_name || '').trim() || null;

    const { targetBranchId } = await resolveBranchScope(req, branch_id);
    if (!targetBranchId) {
      return res.status(400).json({ success: false, message: 'branch_id is required' });
    }

    await connection.beginTransaction();

    // 1. Generate human-readable session number
    const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const [countRows]: any = await connection.query(
      'SELECT COUNT(*) as c FROM retail_walkin_sessions WHERE DATE(entered_at) = CURDATE() AND branch_id = ?',
      [targetBranchId]
    );
    const seq = String((countRows[0]?.c || 0) + 1).padStart(3, '0');
    const sessionNumber = `WIN-${todayStr}-${seq}`;

    // 2. Determine customer type & check VIP Roster
    let customerType = 'ANONYMOUS';
    const cleanPhone = customer_phone?.trim();
    if (cleanPhone && cleanPhone.length >= 10) {
      const authHeader = extractAuthHeader(req);
      try {
        const vipRows = await fetchNplVipClients({ phone: cleanPhone }, authHeader);

        if (vipRows && vipRows.length > 0) {
          customerType = 'VIP';
          emitDomainEvent('npl.vip.walkin_seen', {
            client_id: vipRows[0].client_id,
            customer_phone: cleanPhone,
            branch_id: req.user?.branch_id || targetBranchId
          });
        } else {
          const [history]: any = await connection.query(
            'SELECT COUNT(*) as visits FROM retail_walkin_sessions WHERE customer_phone = ?',
            [cleanPhone]
          );
          customerType = (history[0]?.visits > 0) ? 'RETURNING' : 'NEW';

          // Auto-enroll new customer into VIP Roster as SHOWROOM VIP via domain event
          const clientId = `bcl-${uuidv4().slice(0, 8)}`;
          emitDomainEvent('npl.vip.auto_enroll', {
            client_id: clientId,
            customer_name: customer_name?.trim() || 'Walk-In Customer',
            customer_phone: cleanPhone,
            branch_code: req.user?.branch_id || targetBranchId,
            vip_tier: 'SHOWROOM VIP',
            source: 'SHOWROOM_WALKIN',
            historical_spend: 0,
            loyalty_points_balance: 0
          });
        }
      } catch (err) {
        console.warn('[Walkin] VIP check / enrollment note:', (err as any).message);
      }
    }

    const sessionId = uuidv4();
    const isAssigned = Boolean(assigned_employee_id);
    const initialStatus = isAssigned ? 'ENGAGED' : 'ENTERED';

    await connection.query(
      `INSERT INTO retail_walkin_sessions (
        id, branch_id, session_number, customer_phone, customer_name, customer_type,
        primary_category_id, primary_category_name, requested_sku_code, requested_product_name,
        assigned_employee_id, assigned_employee_name,
        greeter_employee_id, status, entered_at, engaged_at, stage_changed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, NOW())`,
      [
        sessionId,
        targetBranchId,
        sessionNumber,
        customer_phone?.trim() || null,
        customer_name?.trim() || null,
        customerType,
        primary_category_id || null,
        primary_category_name || null,
        skuCodeVal,
        skuNameVal,
        assigned_employee_id || null,
        assigned_employee_name || null,
        req.user?.id || null,
        initialStatus,
        isAssigned ? new Date() : null
      ]
    );

    // 3. Record state transition in audit timeline
    await connection.query(
      `INSERT INTO retail_session_timeline (id, session_id, from_status, to_status, triggered_by_user_id, notes)
       VALUES (UUID(), ?, NULL, ?, ?, ?)`,
      [
        sessionId,
        initialStatus,
        req.user?.id || null,
        isAssigned ? `Assigned to ${assigned_employee_name} on entry` : 'Customer entered showroom'
      ]
    );

    await connection.commit();

    const [created]: any = await connection.query('SELECT * FROM retail_walkin_sessions WHERE id = ?', [sessionId]);
    res.status(201).json({ success: true, message: 'Walk-in session registered', data: created[0] });
  } catch (error: any) {
    await connection.rollback();
    res.status(500).json({ success: false, message: 'Failed to create walk-in session', error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * Lists all active floor walk-in sessions (`ENTERED`, `ENGAGED`, `PENDING_SALES_COMMAND`,
 * `CHECKOUT_INITIATED`) for the scoped branch, computing live dwell/stage timers, 5-minute
 * unassisted alerts, latest HO price-exception ticket status, and VIP tier enrichment.
 *
 * @param req - Authenticated request with optional `branch_id` query param
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` of active walk-in sessions
 * @throws {500} On database or VIP-service failure
 */
export const getActiveWalkIns = async (req: AuthRequest, res: Response) => {
  try {
    const { branch_id } = req.query;
    const { targetBranchId, branchCode } = await resolveBranchScope(req, branch_id as string);

    let query = `
      SELECT s.*,
             TIMESTAMPDIFF(MINUTE, s.entered_at, NOW()) as dwell_minutes,
             TIMESTAMPDIFF(SECOND, s.entered_at, NOW()) as dwell_seconds,
             TIMESTAMPDIFF(SECOND, s.entered_at, NOW()) as total_elapsed_seconds,
             TIMESTAMPDIFF(SECOND, COALESCE(
               CASE
                 WHEN s.status = 'CHECKOUT_INITIATED' THEN COALESCE(s.checkout_initiated_at, s.stage_changed_at)
                 WHEN t.status = 'PENDING' OR s.status = 'PENDING_SALES_COMMAND' THEN COALESCE(t.created_at, s.stage_changed_at)
                 ELSE COALESCE(s.stage_changed_at, s.accepted_at, s.engaged_at, s.entered_at)
               END,
               s.entered_at
             ), NOW()) as stage_elapsed_seconds,
             CASE 
               WHEN s.status = 'ENTERED' AND TIMESTAMPDIFF(MINUTE, s.entered_at, NOW()) >= 5 THEN TRUE 
               ELSE FALSE 
             END as is_unassisted_alert,
             t.id as ho_discount_ticket_id,
             t.ticket_number as ho_ticket_number,
             t.requested_discount as ho_requested_discount,
             t.approved_discount as ho_approved_discount,
             t.authorization_code as ho_authorization_code,
             t.status as ho_ticket_status,
             t.product_name as ho_product_name,
             t.product_sku as ho_product_sku,
             t.mrp as ho_mrp,
             t.discount_reason as ho_discount_reason,
             COALESCE(NULLIF(s.requested_sku_code, ''), NULLIF(t.product_sku, ''), NULLIF(s.requested_product_id, '')) as intent_sku_code,
             COALESCE(NULLIF(s.requested_product_name, ''), NULLIF(t.product_name, '')) as intent_sku_name,
             GREATEST(0, TIMESTAMPDIFF(SECOND, NOW(), t.expires_at)) as ho_sla_remaining_seconds
      FROM retail_walkin_sessions s
      LEFT JOIN (
        SELECT t1.*
        FROM ho_price_exception_requests t1
        INNER JOIN (
          SELECT walkin_session_id, MAX(created_at) as max_created
          FROM ho_price_exception_requests
          WHERE walkin_session_id IS NOT NULL
          GROUP BY walkin_session_id
        ) t2 ON t1.walkin_session_id = t2.walkin_session_id AND t1.created_at = t2.max_created
      ) t ON s.id = t.walkin_session_id
      WHERE s.status IN ('ENTERED', 'ENGAGED', 'PENDING_SALES_COMMAND', 'CHECKOUT_INITIATED')
    `;
    const params: any[] = [];

    if (targetBranchId) {
      query += ' AND (s.branch_id = ? OR s.branch_id = ?)';
      params.push(targetBranchId, branchCode || targetBranchId);
    }

    query += ' ORDER BY s.entered_at DESC';
    const authHeader = extractAuthHeader(req);
    const [[rawRows], vipList]: any = await Promise.all([
      pool.query(query, params),
      fetchNplVipClients({ branchId: targetBranchId || undefined }, authHeader)
    ]);
    const vipByPhone = new Map<string, any>();
    for (const v of vipList) {
      const p10 = normalizePhone10(v.customer_phone);
      if (p10) vipByPhone.set(p10, v);
    }
    /** Active walk-in session rows enriched with VIP tier and loyalty metadata. */
    const rows = rawRows.map((r: any) => {
      const vip = r.customer_phone ? vipByPhone.get(normalizePhone10(r.customer_phone)) : null;
      return {
        ...r,
        vip_tier: vip?.vip_tier || null,
        loyalty_points_balance: vip?.loyalty_points_balance ?? null,
        vip_historical_spend: vip?.historical_spend ?? null
      };
    });
    res.json({ success: true, data: rows });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch active walk-in sessions', error: error.message });
  }
};

/**
 * Assigns or reassigns a sales associate to a walk-in session, transitioning `ENTERED` sessions
 * to `ENGAGED`, clearing prior acceptance/rejection flags, and logging the timeline event.
 *
 * @param req - Authenticated request with `params.id` and `body.assigned_employee_id`
 * @param res - Express response object
 * @returns JSON confirmation message
 * @throws {400} When `assigned_employee_id` is missing
 * @throws {403} When a non-global user targets another branch's session
 * @throws {404} When the session is not found
 * @throws {500} On database transaction failure
 */
export const reassignWalkIn = async (req: AuthRequest, res: Response) => {
  const connection = await pool.getConnection();
  try {
    const { id } = req.params;
    const { assigned_employee_id, assigned_employee_name } = req.body;

    if (!assigned_employee_id) {
      return res.status(400).json({ success: false, message: 'assigned_employee_id is required' });
    }

    await connection.beginTransaction();

    const [sessionRows]: any = await connection.query('SELECT status, branch_id FROM retail_walkin_sessions WHERE id = ?', [id]);
    if (!sessionRows[0]) {
      return res.status(404).json({ success: false, message: 'Session not found' });
    }

    const session = sessionRows[0];
    if (!isGlobalUser(req) && req.user?.branch_id && session.branch_id !== req.user.branch_id) {
      await connection.rollback();
      return res.status(403).json({ success: false, message: 'Forbidden: Cannot reassign walk-in session from another branch' });
    }

    const previousStatus = sessionRows[0].status;
    const nextStatus = previousStatus === 'ENTERED' ? 'ENGAGED' : previousStatus;

    await connection.query(
      `UPDATE retail_walkin_sessions
       SET assigned_employee_id = ?,
           assigned_employee_name = ?,
           status = ?,
           engaged_at = COALESCE(engaged_at, NOW()),
           accepted_at = NULL,
           accepted_by_employee_id = NULL,
           rejected_at = NULL,
           rejected_by_employee_id = NULL,
           rejection_reason = NULL,
           stage_changed_at = NOW()
       WHERE id = ?`,
      [assigned_employee_id, assigned_employee_name || 'Staff Associate', nextStatus, id]
    );

    await connection.query(
      `INSERT INTO retail_session_timeline (id, session_id, from_status, to_status, triggered_by_user_id, notes)
       VALUES (UUID(), ?, ?, ?, ?, ?)`,
      [id, previousStatus, nextStatus, req.user?.id || null, `Reassigned to ${assigned_employee_name}`]
    );

    await connection.commit();
    res.json({ success: true, message: 'Walk-in session reassigned successfully' });
  } catch (error: any) {
    await connection.rollback();
    res.status(500).json({ success: false, message: 'Failed to reassign session', error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * Records a sales associate's acceptance of an assigned walk-in session, setting `accepted_at`,
 * transitioning `ENTERED` -> `ENGAGED` if needed, and appending a timeline entry.
 *
 * @param req - Authenticated request with `params.id` and optional `body.accepted_by_employee_id`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` with updated session
 * @throws {400} When no sales associate is currently assigned
 * @throws {403} When a non-global user targets another branch's session
 * @throws {404} When the session is not found
 * @throws {500} On database transaction failure
 */
export const acceptWalkIn = async (req: AuthRequest, res: Response) => {
  const connection = await pool.getConnection();
  try {
    const { id } = req.params;
    await connection.beginTransaction();

    const [sessionRows]: any = await connection.query('SELECT * FROM retail_walkin_sessions WHERE id = ?', [id]);
    if (!sessionRows[0]) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: 'Session not found' });
    }

    const session = sessionRows[0];
    if (!isGlobalUser(req) && req.user?.branch_id && session.branch_id !== req.user.branch_id) {
      await connection.rollback();
      return res.status(403).json({ success: false, message: 'Forbidden: Cannot accept walk-in session from another branch' });
    }

    if (!session.assigned_employee_id) {
      await connection.rollback();
      return res.status(400).json({ success: false, message: 'Assign a sales associate before accepting.' });
    }

    const acceptorId = req.body?.accepted_by_employee_id || req.user?.id || session.assigned_employee_id;
    const prevStatus = session.status;
    const nextStatus = prevStatus === 'ENTERED' ? 'ENGAGED' : prevStatus;

    await connection.query(
      `UPDATE retail_walkin_sessions
       SET status = ?,
           engaged_at = COALESCE(engaged_at, NOW()),
           accepted_at = COALESCE(accepted_at, NOW()),
           accepted_by_employee_id = COALESCE(accepted_by_employee_id, ?),
           rejected_at = NULL,
           rejected_by_employee_id = NULL,
           rejection_reason = NULL,
           stage_changed_at = NOW()
       WHERE id = ?`,
      [nextStatus, acceptorId, id]
    );

    await connection.query(
      `INSERT INTO retail_session_timeline (id, session_id, from_status, to_status, triggered_by_user_id, notes)
       VALUES (UUID(), ?, ?, ?, ?, ?)`,
      [id, prevStatus, nextStatus, req.user?.id || acceptorId || null, `${session.assigned_employee_name || 'Salesperson'} accepted customer assignment`]
    );

    await connection.commit();
    const [updatedRows]: any = await connection.query('SELECT * FROM retail_walkin_sessions WHERE id = ?', [id]);
    res.json({ success: true, message: 'Walk-in accepted by assigned salesperson', data: updatedRows[0] });
  } catch (error: any) {
    await connection.rollback();
    res.status(500).json({ success: false, message: 'Failed to accept walk-in session', error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * Removes the current sales associate assignment from a walk-in session and returns non-terminal
 * sessions to the `ENTERED` waiting queue.
 *
 * @param req - Authenticated request with `params.id`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` with updated session
 * @throws {403} When a non-global user targets another branch's session
 * @throws {404} When the session is not found
 * @throws {500} On database transaction failure
 */
export const unassignWalkIn = async (req: AuthRequest, res: Response) => {
  const connection = await pool.getConnection();
  try {
    const { id } = req.params;
    await connection.beginTransaction();

    const [sessionRows]: any = await connection.query('SELECT * FROM retail_walkin_sessions WHERE id = ?', [id]);
    if (!sessionRows[0]) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: 'Session not found' });
    }

    const session = sessionRows[0];
    if (!isGlobalUser(req) && req.user?.branch_id && session.branch_id !== req.user.branch_id) {
      await connection.rollback();
      return res.status(403).json({ success: false, message: 'Forbidden: Cannot unassign walk-in session from another branch' });
    }

    const prevStatus = session.status;
    const nextStatus = ['CONVERTED', 'LOST', 'SERVICE_ONLY'].includes(prevStatus) ? prevStatus : 'ENTERED';

    await connection.query(
      `UPDATE retail_walkin_sessions
       SET assigned_employee_id = NULL,
           assigned_employee_name = NULL,
           accepted_at = NULL,
           accepted_by_employee_id = NULL,
           status = ?,
           stage_changed_at = NOW()
       WHERE id = ?`,
      [nextStatus, id]
    );

    await connection.query(
      `INSERT INTO retail_session_timeline (id, session_id, from_status, to_status, triggered_by_user_id, notes)
       VALUES (UUID(), ?, ?, ?, ?, ?)`,
      [id, prevStatus, nextStatus, req.user?.id || null, `Assignment removed (was ${session.assigned_employee_name || 'Staff'}) — returned to Waiting Queue`]
    );

    await connection.commit();
    const [updatedRows]: any = await connection.query('SELECT * FROM retail_walkin_sessions WHERE id = ?', [id]);
    res.json({ success: true, message: 'Salesperson assignment removed', data: updatedRows[0] });
  } catch (error: any) {
    await connection.rollback();
    res.status(500).json({ success: false, message: 'Failed to remove assignment', error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * Records an associate's rejection of an assigned walk-in session with a reason, clears the
 * assignment, returns non-terminal sessions to `ENTERED`, and logs the rejection in the timeline.
 *
 * @param req - Authenticated request with `params.id` and optional `body.reason`, `body.rejected_by_employee_id`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` with updated session
 * @throws {400} When no associate is assigned to the session
 * @throws {403} When a non-global user targets another branch's session
 * @throws {404} When the session is not found
 * @throws {500} On database transaction failure
 */
export const rejectWalkIn = async (req: AuthRequest, res: Response) => {
  const connection = await pool.getConnection();
  try {
    const { id } = req.params;
    const reasonText = String(req.body?.reason || '').trim() || 'Declined by assigned associate';
    await connection.beginTransaction();

    const [sessionRows]: any = await connection.query('SELECT * FROM retail_walkin_sessions WHERE id = ?', [id]);
    if (!sessionRows[0]) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: 'Session not found' });
    }

    const session = sessionRows[0];
    if (!isGlobalUser(req) && req.user?.branch_id && session.branch_id !== req.user.branch_id) {
      await connection.rollback();
      return res.status(403).json({ success: false, message: 'Forbidden: Cannot reject walk-in session from another branch' });
    }

    if (!session.assigned_employee_id) {
      await connection.rollback();
      return res.status(400).json({ success: false, message: 'No assigned associate on this walk-in.' });
    }

    const rejectorId = req.body?.rejected_by_employee_id || session.assigned_employee_id || req.user?.id || null;
    const prevEmpName = session.assigned_employee_name || 'Salesperson';
    const prevStatus = session.status;
    const nextStatus = ['CONVERTED', 'LOST', 'SERVICE_ONLY'].includes(prevStatus) ? prevStatus : 'ENTERED';

    await connection.query(
      `UPDATE retail_walkin_sessions
       SET assigned_employee_id = NULL,
           assigned_employee_name = NULL,
           accepted_at = NULL,
           accepted_by_employee_id = NULL,
           rejected_at = NOW(),
           rejected_by_employee_id = ?,
           rejection_reason = ?,
           status = ?,
           stage_changed_at = NOW()
       WHERE id = ?`,
      [rejectorId, reasonText.slice(0, 255), nextStatus, id]
    );

    await connection.query(
      `INSERT INTO retail_session_timeline (id, session_id, from_status, to_status, triggered_by_user_id, notes)
       VALUES (UUID(), ?, ?, ?, ?, ?)`,
      [id, prevStatus, nextStatus, req.user?.id || rejectorId || null, `${prevEmpName} rejected assignment: ${reasonText}`.slice(0, 255)]
    );

    await connection.commit();
    const [updatedRows]: any = await connection.query('SELECT * FROM retail_walkin_sessions WHERE id = ?', [id]);
    res.json({ success: true, message: 'Walk-in assignment rejected and returned to queue', data: updatedRows[0] });
  } catch (error: any) {
    await connection.rollback();
    res.status(500).json({ success: false, message: 'Failed to reject walk-in assignment', error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * Tags or clears the target POS SKU (`requested_sku_code`, `requested_product_name`) on an active
 * walk-in session so the POS billing counter can auto-pick the intended item.
 *
 * @param req - Authenticated request with `params.id` and `body.sku_code` / `body.product_name`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` with updated session
 * @throws {403} When a non-global user targets another branch's session
 * @throws {404} When the session is not found
 * @throws {500} On database transaction failure
 */
export const updateWalkInSku = async (req: AuthRequest, res: Response) => {
  const connection = await pool.getConnection();
  try {
    const { id } = req.params;
    const rawSku = req.body?.sku_code ?? req.body?.requested_sku_code ?? null;
    const rawName = req.body?.product_name ?? req.body?.requested_product_name ?? null;
    const cleanSku = rawSku ? String(rawSku).trim() : null;
    const cleanName = rawName ? String(rawName).trim() : null;

    await connection.beginTransaction();
    const [sessionRows]: any = await connection.query('SELECT * FROM retail_walkin_sessions WHERE id = ?', [id]);
    if (!sessionRows[0]) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: 'Session not found' });
    }

    const session = sessionRows[0];
    if (!isGlobalUser(req) && req.user?.branch_id && session.branch_id !== req.user.branch_id) {
      await connection.rollback();
      return res.status(403).json({ success: false, message: 'Forbidden: Cannot modify session from another branch' });
    }

    await connection.query(
      `UPDATE retail_walkin_sessions
       SET requested_sku_code = ?,
           requested_product_name = ?,
           requested_product_id = CASE WHEN ? IS NULL THEN NULL ELSE requested_product_id END
       WHERE id = ?`,
      [cleanSku, cleanName, cleanSku, id]
    );

    await connection.query(
      `INSERT INTO retail_session_timeline (id, session_id, from_status, to_status, triggered_by_user_id, notes)
       VALUES (UUID(), ?, ?, ?, ?, ?)`,
      [
        id,
        session.status,
        session.status,
        req.user?.id || null,
        cleanSku ? `Tagged direct POS SKU: ${cleanSku} (${cleanName || ''})` : 'Cleared tagged POS SKU'
      ]
    );

    await connection.commit();
    const [updatedRows]: any = await connection.query('SELECT * FROM retail_walkin_sessions WHERE id = ?', [id]);
    res.json({ success: true, message: cleanSku ? 'Target SKU tagged for POS auto-pick' : 'Tagged SKU cleared', data: updatedRows[0] });
  } catch (error: any) {
    await connection.rollback();
    res.status(500).json({ success: false, message: 'Failed to update session SKU', error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * Transitions a non-terminal walk-in session to `CHECKOUT_INITIATED` when the customer is
 * escorted to the POS billing counter, recording `checkout_initiated_at` and a timeline entry.
 *
 * @param req - Authenticated request with `params.id`
 * @param res - Express response object
 * @returns JSON confirmation message
 * @throws {404} When the session is not found
 * @throws {500} On database transaction failure
 */
export const markCheckoutInitiated = async (req: AuthRequest, res: Response) => {
  const connection = await pool.getConnection();
  try {
    const { id } = req.params;
    await connection.beginTransaction();
    const [sessionRows]: any = await connection.query('SELECT * FROM retail_walkin_sessions WHERE id = ?', [id]);
    if (!sessionRows[0]) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: 'Session not found' });
    }

    const prevStatus = sessionRows[0].status;
    await connection.query(
      `UPDATE retail_walkin_sessions
       SET status = CASE WHEN status IN ('CONVERTED','LOST','SERVICE_ONLY') THEN status ELSE 'CHECKOUT_INITIATED' END,
           checkout_initiated_at = COALESCE(checkout_initiated_at, NOW()),
           stage_changed_at = CASE WHEN status = 'CHECKOUT_INITIATED' THEN stage_changed_at ELSE NOW() END
       WHERE id = ?`,
      [id]
    );

    if (prevStatus !== 'CHECKOUT_INITIATED') {
      await connection.query(
        `INSERT INTO retail_session_timeline (id, session_id, from_status, to_status, triggered_by_user_id, notes)
         VALUES (UUID(), ?, ?, 'CHECKOUT_INITIATED', ?, 'Sent session to POS Billing Counter')`,
        [id, prevStatus, req.user?.id || null]
      );
    }

    await connection.commit();
    res.json({ success: true, message: 'POS checkout stage started' });
  } catch (error: any) {
    await connection.rollback();
    res.status(500).json({ success: false, message: 'Failed to mark POS checkout', error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * Marks a walk-in session as `LOST`, computes `dwell_duration_seconds`, and inserts a structured
 * record into `retail_lost_opportunities` (resolving `brand_id` from `retail_product_master`
 * when omitted) plus a timeline entry.
 *
 * @param req - Authenticated request with `params.id` and `body.taxonomy_id` plus optional SKU/price/competitor details
 * @param res - Express response object
 * @returns JSON confirmation message
 * @throws {400} When `taxonomy_id` is missing
 * @throws {403} When a non-global user targets another branch's session
 * @throws {404} When the session is not found
 * @throws {500} On database transaction failure
 */
export const logLostOpportunity = async (req: AuthRequest, res: Response) => {
  const connection = await pool.getConnection();
  try {
    const { id } = req.params;
    const {
      taxonomy_id,
      product_id,
      brand_id,
      requested_sku,
      customer_budget,
      quoted_price,
      competitor_name,
      competitor_price,
      notes
    } = req.body;

    if (!taxonomy_id) {
      return res.status(400).json({ success: false, message: 'taxonomy_id is required' });
    }

    await connection.beginTransaction();

    const [sessionRows]: any = await connection.query('SELECT * FROM retail_walkin_sessions WHERE id = ?', [id]);
    if (!sessionRows[0]) {
      return res.status(404).json({ success: false, message: 'Session not found' });
    }
    const session = sessionRows[0];

    if (!isGlobalUser(req) && req.user?.branch_id && session.branch_id !== req.user.branch_id) {
      await connection.rollback();
      return res.status(403).json({ success: false, message: 'Forbidden: Cannot log lost opportunities for another branch' });
    }

    // If product_id is supplied without brand_id, look up brand_id
    let resolvedBrandId = brand_id;
    if (product_id && !resolvedBrandId) {
      const [prodRows]: any = await connection.query('SELECT brand_id FROM retail_product_master WHERE id = ?', [product_id]);
      resolvedBrandId = prodRows[0]?.brand_id || null;
    }

    // 1. Mark session as LOST with dwell duration calculation
    await connection.query(
      `UPDATE retail_walkin_sessions
       SET status = 'LOST',
           exited_at = NOW(),
           dwell_duration_seconds = TIMESTAMPDIFF(SECOND, entered_at, NOW())
       WHERE id = ?`,
      [id]
    );

    // 2. Insert lost opportunity details
    const lostId = uuidv4();
    await connection.query(
      `INSERT INTO retail_lost_opportunities (
        id, session_id, branch_id, taxonomy_id, product_id, brand_id, requested_sku,
        customer_budget, quoted_price, competitor_name, competitor_price, notes,
        logged_by_employee_id, logged_by_employee_name, logged_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        lostId,
        id,
        session.branch_id,
        taxonomy_id,
        product_id || null,
        resolvedBrandId || null,
        requested_sku || null,
        customer_budget || null,
        quoted_price || null,
        competitor_name || null,
        competitor_price || null,
        notes || null,
        req.user?.id || session.assigned_employee_id || 'UNKNOWN',
        req.user?.full_name || session.assigned_employee_name || 'Staff Associate'
      ]
    );

    // 3. Record timeline transition
    await connection.query(
      `INSERT INTO retail_session_timeline (id, session_id, from_status, to_status, triggered_by_user_id, notes)
       VALUES (UUID(), ?, ?, 'LOST', ?, 'Customer departed without purchase (Lost Opportunity logged)')`,
      [id, session.status, req.user?.id || null]
    );

    await connection.commit();
    res.json({ success: true, message: 'Non-conversion reason recorded successfully' });
  } catch (error: any) {
    await connection.rollback();
    res.status(500).json({ success: false, message: 'Failed to log lost opportunity', error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * Retired manual conversion endpoint. Always returns HTTP 410 Gone because conversions must flow
 * through POS checkout so SKU, Serial/IMEI, and inventory stock remain synchronized.
 *
 * @param _req - Unused authenticated request
 * @param res - Express response object
 * @returns HTTP 410 JSON error payload
 */
export const manualLinkConversion = async (_req: AuthRequest, res: Response) => {
  return res.status(410).json({
    success: false,
    code: 'MANUAL_CONVERSION_RETIRED',
    message: 'Manual floor conversion is retired. Complete checkout at POS so SKU, Serial/IMEI, Inventory Stock Qty, and Walk-In conversion stay automatically synchronized.'
  });
};

/**
 * Returns paginated walk-in session history with conversion, lost-reason, HO price-exception,
 * VIP tier, and POS transaction linkage. Supports filtering by `branch_id`, `status`,
 * `start_date`, `end_date`, and free-text `search`.
 *
 * @param req - Authenticated request with pagination and filter query parameters
 * @param res - Express response object
 * @returns JSON `{ success: true, data, total, limit, offset }`
 * @throws {500} On database or external service failure
 */
export const getAllWalkIns = async (req: AuthRequest, res: Response) => {
  try {
    const { branch_id, status, search, limit = '20', offset = '0', start_date, end_date } = req.query;
    const { targetBranchId, branchCode } = await resolveBranchScope(req, branch_id as string);

    let query = `
      SELECT s.*,
             TIMESTAMPDIFF(MINUTE, s.entered_at, COALESCE(s.exited_at, NOW())) as dwell_minutes,
             TIMESTAMPDIFF(SECOND, s.entered_at, COALESCE(s.exited_at, NOW())) as dwell_seconds,
             c.invoice_number,
             c.pos_transaction_id as pos_transaction_id,
             c.invoice_amount,
             c.payment_method,
             c.sold_skus,
             c.product_sku,
             c.serial_number,
             c.brand_name as converted_brand_name,
             t.category as lost_reason_category,
             t.label as lost_reason_label,
             COALESCE(NULLIF(s.requested_sku_code, ''), NULLIF(hpr.product_sku, ''), NULLIF(s.requested_product_id, '')) as intent_sku_code,
             COALESCE(NULLIF(s.requested_product_name, ''), lo.requested_sku, hpr.product_name) as intent_sku_name,
             hpr.id as ho_discount_ticket_id,
             hpr.ticket_number as ho_ticket_number,
             hpr.status as ho_ticket_status,
             hpr.product_sku as ho_product_sku,
             hpr.product_name as ho_product_name,
             hpr.approved_discount as ho_approved_discount,
             hpr.authorization_code as ho_authorization_code,
             lo.competitor_price,
             lo.notes as lost_notes
      FROM retail_walkin_sessions s
      LEFT JOIN (
        SELECT t1.*
        FROM ho_price_exception_requests t1
        INNER JOIN (
          SELECT walkin_session_id, MAX(created_at) as max_created
          FROM ho_price_exception_requests
          WHERE walkin_session_id IS NOT NULL
          GROUP BY walkin_session_id
        ) t2 ON t1.walkin_session_id = t2.walkin_session_id AND t1.created_at = t2.max_created
      ) hpr ON s.id = hpr.walkin_session_id
      LEFT JOIN retail_conversions c ON s.id = c.session_id
      LEFT JOIN retail_lost_opportunities lo ON s.id = lo.session_id
      LEFT JOIN retail_reason_taxonomies t ON lo.taxonomy_id = t.id
      WHERE 1=1
    `;
    const params: any[] = [];

    if (targetBranchId) {
      query += ' AND (s.branch_id = ? OR s.branch_id = ?)';
      params.push(targetBranchId, branchCode || targetBranchId);
    }

    if (status && status !== 'ALL') {
      query += ' AND s.status = ?';
      params.push(status);
    }

    if (start_date && (start_date as string).trim()) {
      query += ' AND s.entered_at >= ?';
      params.push(`${(start_date as string).trim()} 00:00:00`);
    }

    if (end_date && (end_date as string).trim()) {
      query += ' AND s.entered_at <= ?';
      params.push(`${(end_date as string).trim()} 23:59:59`);
    }

    if (search && (search as string).trim()) {
      const q = `%${(search as string).trim()}%`;
      query += ` AND (
        s.session_number LIKE ? OR 
        s.customer_name LIKE ? OR 
        s.customer_phone LIKE ? OR 
        s.primary_category_name LIKE ? OR 
        s.assigned_employee_name LIKE ? OR
        lo.requested_sku LIKE ? OR
        c.invoice_number LIKE ? OR
        c.product_sku LIKE ? OR
        c.serial_number LIKE ?
      )`;
      params.push(q, q, q, q, q, q, q, q, q);
    }

    query += ' ORDER BY s.entered_at DESC LIMIT ? OFFSET ?';
    params.push(Number(limit), Number(offset));

    const authHeader = extractAuthHeader(req);
    const [[rawRows], vipList, posTxns]: any = await Promise.all([
      pool.query(query, params),
      fetchNplVipClients({ branchId: targetBranchId || undefined }, authHeader),
      fetchPosTransactions({}, authHeader)
    ]);

    const vipByPhone = new Map<string, any>();
    for (const v of vipList) {
      const p10 = normalizePhone10(v.customer_phone);
      if (p10) vipByPhone.set(p10, v);
    }
    const posByInvoice = new Map<string, any>();
    const posById = new Map<string, any>();
    for (const pt of posTxns) {
      if (pt.invoice_number) posByInvoice.set(String(pt.invoice_number), pt);
      if (pt.transaction_id) posById.set(String(pt.transaction_id), pt);
    }

    /** Paginated walk-in session rows enriched with POS invoice linkage and VIP metadata. */
    const rows = rawRows.map((r: any) => {
      const vip = r.customer_phone ? vipByPhone.get(normalizePhone10(r.customer_phone)) : null;
      const pt = (r.invoice_number && posByInvoice.get(String(r.invoice_number))) ||
                 (r.pos_transaction_id && posById.get(String(r.pos_transaction_id))) || null;
      return {
        ...r,
        pos_transaction_id: r.pos_transaction_id || pt?.transaction_id || null,
        has_pos_invoice: pt ? 1 : 0,
        vip_tier: vip?.vip_tier || null,
        loyalty_points_balance: vip?.loyalty_points_balance ?? null,
        vip_historical_spend: vip?.historical_spend ?? null
      };
    });

    // Count query
    let countQuery = `
      SELECT COUNT(*) as total
      FROM retail_walkin_sessions s
      LEFT JOIN retail_conversions c ON s.id = c.session_id
      LEFT JOIN retail_lost_opportunities lo ON s.id = lo.session_id
      WHERE 1=1
    `;
    const countParams: any[] = [];
    if (targetBranchId && targetBranchId !== 'ALL') {
      countQuery += ' AND (s.branch_id = ? OR s.branch_id = ?)';
      countParams.push(targetBranchId, branchCode || targetBranchId);
    }
    if (status && status !== 'ALL') {
      countQuery += ' AND s.status = ?';
      countParams.push(status);
    }
    if (start_date && (start_date as string).trim()) {
      countQuery += ' AND s.entered_at >= ?';
      countParams.push(`${(start_date as string).trim()} 00:00:00`);
    }
    if (end_date && (end_date as string).trim()) {
      countQuery += ' AND s.entered_at <= ?';
      countParams.push(`${(end_date as string).trim()} 23:59:59`);
    }
    if (search && (search as string).trim()) {
      const q = `%${(search as string).trim()}%`;
      countQuery += ` AND (
        s.session_number LIKE ? OR 
        s.customer_name LIKE ? OR 
        s.customer_phone LIKE ? OR 
        s.primary_category_name LIKE ? OR 
        s.assigned_employee_name LIKE ? OR
        lo.requested_sku LIKE ? OR
        c.invoice_number LIKE ? OR
        c.product_sku LIKE ? OR
        c.serial_number LIKE ?
      )`;
      countParams.push(q, q, q, q, q, q, q, q, q);
    }

    const [countRows]: any = await pool.query(countQuery, countParams);

    res.json({
      success: true,
      data: rows,
      total: countRows[0]?.total || 0,
      limit: Number(limit),
      offset: Number(offset)
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch walk-ins', error: error.message });
  }
};

/**
 * GET /api/footfall/customers/lookup
 * Fast lookup for POS auto-population by 10-digit mobile number. Combines any active walk-in
 * session, NPL VIP client profile, and historical visit counts.
 *
 * @param req - Authenticated request with `query.phone` and optional `query.branch_id`
 * @param res - Express response object
 * @returns JSON `{ success: true, found, data? }`
 * @throws {400} When `phone` has fewer than 10 digits
 * @throws {500} On database failure
 */
export const lookupCustomer = async (req: AuthRequest, res: Response) => {
  try {
    const rawPhone = (req.query.phone as string) || '';
    const cleanPhone = rawPhone.replace(/\D/g, '').slice(-10);
    const branchId = (req.query.branch_id as string) || '';
    const { targetBranchId, branchCode } = await resolveBranchScope(req, branchId);

    if (!cleanPhone || cleanPhone.length < 10) {
      return res.status(400).json({ success: false, message: 'Valid 10-digit phone number is required' });
    }

    // 1. Check for ACTIVE walk-in session with this phone
    let activeQuery = `
      SELECT s.*,
             TIMESTAMPDIFF(MINUTE, s.entered_at, NOW()) as dwell_minutes,
             TIMESTAMPDIFF(SECOND, s.entered_at, NOW()) as dwell_seconds,
             COALESCE(NULLIF(s.requested_sku_code, ''), NULLIF(t.product_sku, ''), NULLIF(s.requested_product_id, '')) as intent_sku_code,
             COALESCE(NULLIF(s.requested_product_name, ''), NULLIF(t.product_name, '')) as intent_sku_name,
             t.id as ho_discount_ticket_id,
             t.ticket_number as ho_ticket_number,
             t.approved_discount as ho_approved_discount,
             t.authorization_code as ho_authorization_code,
             t.status as ho_ticket_status,
             t.product_name as ho_product_name,
             t.product_sku as ho_product_sku,
             t.mrp as ho_mrp
      FROM retail_walkin_sessions s
      LEFT JOIN (
        SELECT t1.*
        FROM ho_price_exception_requests t1
        INNER JOIN (
          SELECT walkin_session_id, MAX(created_at) as max_created
          FROM ho_price_exception_requests
          WHERE walkin_session_id IS NOT NULL
          GROUP BY walkin_session_id
        ) t2 ON t1.walkin_session_id = t2.walkin_session_id AND t1.created_at = t2.max_created
      ) t ON s.id = t.walkin_session_id
      WHERE (s.customer_phone = ? OR s.customer_phone LIKE ?)
        AND s.status IN ('ENTERED', 'ENGAGED', 'PENDING_SALES_COMMAND', 'CHECKOUT_INITIATED')
    `;
    const activeParams: any[] = [cleanPhone, `%${cleanPhone}`];
    if (targetBranchId && targetBranchId !== 'ALL') {
      activeQuery += ' AND (s.branch_id = ? OR s.branch_id = ?)';
      activeParams.push(targetBranchId, branchCode || targetBranchId);
    }
    activeQuery += ' ORDER BY s.entered_at DESC LIMIT 1';

    const [activeRows]: any = await pool.query(activeQuery, activeParams);

    // 2. Lookup customer history or Customer Master
    let masterProfile: any = null;
    try {
      const masterRows = await fetchNplVipClients({ phone: cleanPhone }, extractAuthHeader(req));
      masterProfile = masterRows[0] || null;
    } catch {
      // ignore if NPL service not available yet
    }

    const [historyRows]: any = await pool.query(`
      SELECT customer_name, customer_phone, COUNT(*) as total_visits,
             MAX(entered_at) as last_visit
      FROM retail_walkin_sessions
      WHERE (customer_phone = ? OR customer_phone LIKE ?)
        AND customer_name IS NOT NULL
        AND customer_name != 'Anonymous Guest'
      GROUP BY customer_phone, customer_name
      ORDER BY last_visit DESC LIMIT 1
    `, [cleanPhone, `%${cleanPhone}`]);

    const activeSession = activeRows[0] || null;
    const history = historyRows[0] || null;

    if (!activeSession && !history && !masterProfile) {
      return res.json({
        success: true,
        found: false,
        message: 'No existing walk-in or customer profile found for this phone.'
      });
    }

    return res.json({
      success: true,
      found: true,
      data: {
        phone: cleanPhone,
        customerName: activeSession?.customer_name || masterProfile?.customer_name || history?.customer_name || '',
        vipTier: masterProfile?.vip_tier || (history?.total_visits >= 3 ? 'VIP' : null),
        historicalSpend: masterProfile ? Number(masterProfile.historical_spend) : 0,
        preferredModel: masterProfile?.preferred_model || null,
        conciergeNotes: masterProfile?.notes || null,
        activeSession: activeSession,
        assignedEmployeeId: activeSession?.assigned_employee_id || null,
        assignedEmployeeName: activeSession?.assigned_employee_name || null,
        categoryInterest: activeSession?.primary_category_name || masterProfile?.preferred_model || null,
        hoApprovedDiscount: activeSession?.ho_approved_discount ? parseFloat(activeSession.ho_approved_discount) : 0,
        hoAuthorizationCode: activeSession?.ho_authorization_code || null,
        hoTicketNumber: activeSession?.ho_ticket_number || null,
        totalPastVisits: history?.total_visits || (activeSession ? 1 : (masterProfile ? 1 : 0))
      }
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: 'Customer lookup failed', error: error.message });
  }
};
