/**
 * @module GreetingController
 * @description Handles Entrance Greeter Station operations: 3-second quick walk-in intake,
 * fast customer phone lookup, floor staff presence board, routing recommendations, virtual
 * queue token lifecycle, Head Office (HO) greeting broadcast campaigns, and hardware
 * greeting terminal registration/heartbeat/fleet monitoring.
 *
 * Key Exports:
 * - `quickIntakeWalkIn`, `lookupCustomerByPhone`, `getStaffFloorPresence`, `updateStaffFloorStatus`
 * - `getRoutingRecommendation`, `issueQueueToken`, `getActiveQueueTokens`, `callQueueToken`, `updateQueueTokenStatus`
 * - `getActiveHoCampaigns`, `getGreetingBroadcastStatus`, `createHoCampaign`, `updateHoCampaign`, `toggleBrandBroadcast`
 * - `getGreetingTerminals`, `updateGreetingTerminal`, `registerGreetingTerminal`, `recordTerminalHeartbeat`, `getFleetOverview`, `disconnectTerminal`, `pinTerminalCampaign`
 *
 * DB Tables / Schemas Touched:
 * - `retail_walkin_sessions`, `retail_greeting_logs`, `retail_greeting_terminals`,
 *   `retail_staff_floor_status`, `retail_session_timeline`, `retail_greeting_ho_campaigns`,
 *   `retail_brand_master`, `retail_conversions`
 *
 * Service Dependencies:
 * - `PresenceService`, `RoutingEngine`, `QueueService`
 * - `resolveBranchScope`, `isGlobalUser`
 * - `fetchOrgBranches`, `fetchOrgUsers`, `fetchNplVipClients`, `emitDomainEvent`
 */
import { Request, Response } from 'express';
import { pool } from '../../config/db';
import { v4 as uuidv4 } from 'uuid';
import { AuthRequest } from '../../middleware/auth';
import { resolveBranchScope, isGlobalUser } from '../../middleware/rbacScope';
import { PresenceService } from './presence.service';
import { RoutingEngine } from './routing.engine';
import { QueueService } from './queue.service';
import {
  extractAuthHeader,
  fetchOrgBranches,
  fetchOrgUsers,
  fetchNplVipClients,
  findBranchInList,
  findUserInList,
  emitDomainEvent
} from '../../utils/serviceClients';

/**
 * 3-Second Quick Intake at Greeting Desk.
 * Creates a walk-in session, resolves/auto-registers the greeting terminal, checks VIP/spend
 * history (auto-enrolling new/returning shoppers), logs `retail_greeting_logs`, marks assigned
 * staff `ENGAGED` on the floor, and sets `SERVICE_ONLY` when applicable.
 *
 * @param req - Authenticated/optional-auth request with intake payload
 * @param res - Express response object
 * @returns HTTP 201 with created session and greeting metadata
 * @throws {400} When `branch_id` cannot be resolved
 * @throws {500} On database transaction failure
 */
export const quickIntakeWalkIn = async (req: AuthRequest, res: Response) => {
  const connection = await pool.getConnection();
  try {
    const {
      branch_id,
      terminal_id,
      customer_phone,
      customer_name,
      primary_category_id,
      primary_category_name,
      requested_brand_id,
      requested_sku_code,
      requested_product_sku,
      requested_product_name,
      assigned_employee_id,
      assigned_employee_name,
      routing_type = 'ROUND_ROBIN',
      is_service_inquiry = false,
      ho_questionnaire_answers
    } = req.body;
    const skuCodeVal = (requested_sku_code || requested_product_sku || '').trim() || null;
    const skuNameVal = (requested_product_name || '').trim() || null;

    const { targetBranchId } = await resolveBranchScope(req, branch_id);
    if (!targetBranchId) {
      return res.status(400).json({ success: false, message: 'branch_id is required' });
    }

    await connection.beginTransaction();

    // 1. Resolve terminal ID (use existing or fallback to branch default)
    let effectiveTerminalId = terminal_id;
    if (!effectiveTerminalId) {
      const [termRows]: any = await connection.query(`
        SELECT id FROM retail_greeting_terminals WHERE branch_id = ? AND is_active = TRUE LIMIT 1
      `, [targetBranchId]);
      effectiveTerminalId = termRows[0]?.id;
      
      // Auto-register default terminal if none exists
      if (!effectiveTerminalId) {
        effectiveTerminalId = uuidv4();
        await connection.query(`
          INSERT INTO retail_greeting_terminals (id, branch_id, terminal_code, device_name)
          VALUES (?, ?, CONCAT('GREET-', SUBSTRING(UUID(), 1, 8)), 'Entrance Host Terminal')
        `, [effectiveTerminalId, targetBranchId]);
      }
    }

    // 2. Generate human-readable session number WIN-YYYYMMDD-SEQ
    const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const [countRows]: any = await connection.query(
      'SELECT COUNT(*) as c FROM retail_walkin_sessions WHERE DATE(entered_at) = CURDATE() AND branch_id = ?',
      [targetBranchId]
    );
    const seq = String((countRows[0]?.c || 0) + 1).padStart(3, '0');
    const sessionNumber = `WIN-${todayStr}-${seq}`;

    // 3. Determine Customer History & VIP Status
    let customerType = 'ANONYMOUS';
    let isVip = false;
    const cleanPhone = customer_phone?.trim();

    if (cleanPhone && cleanPhone.length >= 10) {
      const authHeader = extractAuthHeader(req);
      // 3a. Check master VIP Client Roster first
      try {
        const vipRows = await fetchNplVipClients({ phone: cleanPhone }, authHeader);
        if (vipRows && vipRows.length > 0) {
          customerType = 'VIP';
          isVip = true;
          emitDomainEvent('npl.vip.walkin_seen', {
            client_id: vipRows[0].client_id,
            customer_phone: cleanPhone,
            branch_id: req.user?.branch_id || targetBranchId
          });
        }
      } catch (vipErr) {
        console.warn('[Greeting] VIP lookup note:', (vipErr as any).message);
      }

      // 3b. If not in VIP Roster, evaluate store historical walkin conversion spend
      if (!isVip) {
        const [history]: any = await connection.query(`
          SELECT 
            COUNT(DISTINCT ws.id) as visits,
            COALESCE(SUM(c.invoice_amount), 0) as total_spent
          FROM retail_walkin_sessions ws
          LEFT JOIN retail_conversions c ON ws.id = c.session_id
          WHERE ws.customer_phone = ?
        `, [cleanPhone]);

        const visits = Number(history[0]?.visits) || 0;
        const totalSpent = Number(history[0]?.total_spent) || 0;

        if (visits >= 3 || totalSpent >= 50000) {
          customerType = 'VIP';
          isVip = true;
        } else if (visits > 0) {
          customerType = 'RETURNING';
        } else {
          customerType = 'NEW';
        }

        // Auto-enroll new or returning customer into VIP Roster via domain event
        const clientId = `bcl-${uuidv4().slice(0, 8)}`;
        emitDomainEvent('npl.vip.auto_enroll', {
          client_id: clientId,
          customer_name: customer_name?.trim() || 'Walk-In Customer',
          customer_phone: cleanPhone,
          branch_code: req.user?.branch_id || targetBranchId,
          vip_tier: totalSpent >= 150000 ? 'PLATINUM' : totalSpent >= 50000 ? 'GOLD PROSPECT' : 'SHOWROOM VIP',
          source: 'SHOWROOM_WALKIN',
          historical_spend: totalSpent,
          loyalty_points_balance: Math.floor(totalSpent / 100)
        });
      }
    }

    // 4. Service / Warranty check
    // If inquiry is service/repair, mark status as SERVICE_ONLY so it is bypassed from conversion analytics
    const isService = Boolean(
      is_service_inquiry || 
      (primary_category_name && primary_category_name.toLowerCase().includes('service')) ||
      (primary_category_id && primary_category_id.includes('service'))
    );

    const isAssigned = Boolean(assigned_employee_id);
    let initialStatus = isService ? 'SERVICE_ONLY' : (isAssigned ? 'ENGAGED' : 'ENTERED');

    const sessionId = uuidv4();
    const greetingLogId = uuidv4();

    // 5. Insert into retail_walkin_sessions
    await connection.query(`
      INSERT INTO retail_walkin_sessions (
        id, branch_id, session_number, customer_phone, customer_name, customer_type,
        primary_category_id, primary_category_name, requested_sku_code, requested_product_name,
        assigned_employee_id, assigned_employee_name,
        greeter_employee_id, status, entered_at, engaged_at, stage_changed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, NOW())
    `, [
      sessionId,
      targetBranchId,
      sessionNumber,
      cleanPhone || null,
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
    ]);

    // 6. Insert into retail_greeting_logs
    await connection.query(`
      INSERT INTO retail_greeting_logs (
        id, branch_id, terminal_id, greeter_employee_id, walkin_session_id,
        customer_phone, customer_name, is_vip_customer, primary_category_id,
        requested_brand_id, assigned_employee_id, routing_type, greeted_at, handoff_completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?)
    `, [
      greetingLogId,
      targetBranchId,
      effectiveTerminalId,
      req.user?.id || 'sys-host',
      sessionId,
      cleanPhone || null,
      customer_name?.trim() || null,
      isVip,
      primary_category_id || 'cat-general',
      requested_brand_id || null,
      assigned_employee_id || 'unassigned',
      routing_type,
      isAssigned ? new Date() : null
    ]);

    // 7. Update staff floor status to ENGAGED
    if (assigned_employee_id) {
      await connection.query(`
        INSERT INTO retail_staff_floor_status (
          employee_id, branch_id, current_status, current_walkin_session_id, status_updated_at
        ) VALUES (?, ?, 'ENGAGED', ?, NOW())
        ON DUPLICATE KEY UPDATE
          current_status = 'ENGAGED',
          current_walkin_session_id = VALUES(current_walkin_session_id),
          status_updated_at = NOW()
      `, [assigned_employee_id, targetBranchId, sessionId]);
    }

    // 8. Record audit timeline entry
    await connection.query(`
      INSERT INTO retail_session_timeline (id, session_id, from_status, to_status, triggered_by_user_id, notes)
      VALUES (UUID(), ?, NULL, ?, ?, ?)
    `, [
      sessionId,
      initialStatus,
      req.user?.id || null,
      isService 
        ? 'Customer greeted at entrance for Service/Repairs (Excluded from sales conversion rate)'
        : (isAssigned ? `Greeted & auto-dispatched to ${assigned_employee_name} via ${routing_type}` : 'Customer checked in at greeting table')
    ]);

    await connection.commit();

    const [createdSession]: any = await connection.query(
      'SELECT * FROM retail_walkin_sessions WHERE id = ?',
      [sessionId]
    );

    res.status(201).json({
      success: true,
      message: 'Customer greeted and dispatched smoothly',
      data: {
        session: createdSession[0],
        greeting_log_id: greetingLogId,
        session_number: sessionNumber,
        customer_type: customerType,
        is_vip: isVip,
        is_service_only: isService,
        assigned_employee: assigned_employee_name || null
      }
    });
  } catch (error: any) {
    await connection.rollback();
    res.status(500).json({ success: false, message: 'Failed to complete greeting triage', error: error.message });
  } finally {
    connection.release();
  }
};

/**
 * Fast Customer Lookup by Phone Number (< 100ms).
 * Used by Greeter Console during live keypad entry to auto-detect VIP status and returning history.
 *
 * @param req - Request with `query.phone`
 * @param res - Express response object
 * @returns JSON `{ success: true, data: { exists, ... } }`
 * @throws {500} On database query failure
 */
export const lookupCustomerByPhone = async (req: AuthRequest, res: Response) => {
  try {
    const { phone } = req.query;
    if (!phone || typeof phone !== 'string' || phone.trim().length < 6) {
      return res.json({ success: true, data: { exists: false } });
    }

    const cleanPhone = phone.trim();

    // Check Customer Master first
    let masterClient: any = null;
    try {
      const mRows = await fetchNplVipClients({ phone: cleanPhone }, extractAuthHeader(req));
      masterClient = mRows[0] || null;
    } catch {
      // ignore service error if NPL service not reachable
    }

    const [visits]: any = await pool.query(`
      SELECT 
        ws.customer_name,
        ws.customer_type,
        ws.primary_category_name,
        ws.entered_at,
        c.invoice_amount,
        c.invoice_number
      FROM retail_walkin_sessions ws
      LEFT JOIN retail_conversions c ON ws.id = c.session_id
      WHERE ws.customer_phone = ?
      ORDER BY ws.entered_at DESC
    `, [cleanPhone]);

    if (visits.length === 0) {
      if (masterClient) {
        return res.json({
          success: true,
          data: {
            exists: true,
            customer_name: masterClient.customer_name,
            customer_type: masterClient.vip_tier || 'SHOWROOM VIP',
            is_vip: true,
            visits_count: 1,
            total_spend: Number(masterClient.historical_spend) || 0,
            last_visit_at: masterClient.last_walkin_at || null,
            recent_category: masterClient.preferred_model || null
          }
        });
      }
      return res.json({
        success: true,
        data: {
          exists: false,
          is_vip: false,
          visits_count: 0,
          customer_name: null,
          total_spend: 0
        }
      });
    }

    const totalSpent = visits.reduce((acc: number, v: any) => acc + (Number(v.invoice_amount) || 0), 0) + (masterClient ? Number(masterClient.historical_spend) : 0);
    const isVip = Boolean(masterClient) || visits.length >= 3 || totalSpent >= 75000;
    const latestName = visits.find((v: any) => v.customer_name)?.customer_name || masterClient?.customer_name || null;

    res.json({
      success: true,
      data: {
        exists: true,
        customer_name: latestName,
        customer_type: masterClient?.vip_tier || (isVip ? 'VIP' : (visits.length > 1 ? 'RETURNING' : 'NEW')),
        is_vip: isVip,
        visits_count: visits.length,
        total_spend: totalSpent,
        last_visit_at: visits[0]?.entered_at || masterClient?.last_walkin_at || null,
        recent_category: visits[0]?.primary_category_name || masterClient?.preferred_model || null
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to lookup customer profile', error: error.message });
  }
};

/**
 * Retrieves the real-time floor staff presence board for the scoped branch (or all branches).
 *
 * @param req - Request with optional `query.branch_id`
 * @param res - Express response object
 * @returns JSON `{ success: true, data: PresenceSummary }`
 * @throws {500} On presence aggregation failure
 */
export const getStaffFloorPresence = async (req: AuthRequest, res: Response) => {
  try {
    const { branch_id } = req.query;
    const { targetBranchId } = await resolveBranchScope(req, branch_id as string);
    const presence = await PresenceService.getBranchFloorPresence(targetBranchId);
    res.json({ success: true, data: presence });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch floor staff presence', error: error.message });
  }
};

/**
 * Updates a staff member's floor presence status (`AVAILABLE`, `ENGAGED`, `ON_BREAK`, `LOGGED_OUT`).
 *
 * @param req - Authenticated request with `params.employee_id` and `body.status`, `body.branch_id`, `body.floor_zone`
 * @param res - Express response object
 * @returns JSON confirmation message
 * @throws {400} When `employee_id` or `branch_id` is missing
 * @throws {500} On database failure
 */
export const updateStaffFloorStatus = async (req: AuthRequest, res: Response) => {
  try {
    const employee_id = String(req.params.employee_id);
    const { status, branch_id, floor_zone } = req.body;

    const { targetBranchId } = await resolveBranchScope(req, branch_id);
    if (!targetBranchId || !employee_id) {
      return res.status(400).json({ success: false, message: 'employee_id and branch_id are required' });
    }

    await PresenceService.updateStaffStatus(
      employee_id,
      targetBranchId,
      status || 'AVAILABLE',
      null,
      floor_zone || null
    );

    res.json({ success: true, message: 'Staff floor status updated' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to update staff status', error: error.message });
  }
};

/**
 * Evaluates the intelligent routing engine to recommend the best floor associate or queue token.
 *
 * @param req - Request with `branch_id`, optional category, brand, phone, and `is_service_inquiry`
 * @param res - Express response object
 * @returns JSON `{ success: true, data: RoutingRecommendation }`
 * @throws {400} When `branch_id` cannot be resolved
 * @throws {500} On routing evaluation failure
 */
export const getRoutingRecommendation = async (req: AuthRequest, res: Response) => {
  try {
    const {
      branch_id,
      category_id,
      category_code,
      requested_brand_id,
      requested_brand_name,
      customer_phone,
      is_service_inquiry
    } = req.body;

    const { targetBranchId } = await resolveBranchScope(req, branch_id);
    if (!targetBranchId) {
      return res.status(400).json({ success: false, message: 'branch_id is required' });
    }

    const rec = await RoutingEngine.evaluateRouting({
      branch_id: targetBranchId,
      category_id,
      category_code,
      requested_brand_id,
      requested_brand_name,
      customer_phone,
      is_service_inquiry
    });

    res.json({ success: true, data: rec });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to evaluate routing', error: error.message });
  }
};

/**
 * Issues a peak-hour virtual queue token and returns the formatted customer SMS payload.
 *
 * @param req - Request with `branch_id`, `customer_phone`, `category_id`, and optional `customer_name`, `requested_brand_id`, `prefix`
 * @param res - Express response object
 * @returns HTTP 201 with issued `QueueTokenRecord`
 * @throws {400} When `branch_id`, `customer_phone`, or `category_id` is missing
 * @throws {500} On database failure
 */
export const issueQueueToken = async (req: AuthRequest, res: Response) => {
  try {
    const {
      branch_id,
      customer_phone,
      customer_name,
      category_id,
      requested_brand_id,
      prefix
    } = req.body;

    const { targetBranchId } = await resolveBranchScope(req, branch_id);
    if (!targetBranchId || !customer_phone || !category_id) {
      return res.status(400).json({ success: false, message: 'branch_id, customer_phone, and category_id are required' });
    }

    const token = await QueueService.issueToken({
      branch_id: targetBranchId,
      customer_phone,
      customer_name,
      category_id,
      requested_brand_id,
      prefix: prefix || 'T'
    });

    res.status(201).json({ success: true, message: 'Queue token issued successfully', data: token });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to issue queue token', error: error.message });
  }
};

/**
 * Retrieves active (`WAITING` and `CALLED`) virtual queue tokens for a showroom branch.
 *
 * @param req - Request with `query.branch_id`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {400} When `branch_id` cannot be resolved
 * @throws {500} On database failure
 */
export const getActiveQueueTokens = async (req: AuthRequest, res: Response) => {
  try {
    const { branch_id } = req.query;
    const { targetBranchId } = await resolveBranchScope(req, branch_id as string);
    if (!targetBranchId) {
      return res.status(400).json({ success: false, message: 'branch_id is required' });
    }

    const tokens = await QueueService.getActiveTokens(targetBranchId);
    res.json({ success: true, data: tokens });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch queue tokens', error: error.message });
  }
};

/**
 * Marks a queue token as `CALLED` by the authenticated staff member.
 *
 * @param req - Authenticated request with `params.id`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {500} On database failure
 */
export const callQueueToken = async (req: AuthRequest, res: Response) => {
  try {
    const id = String(req.params.id);
    const employeeId = req.user?.id || 'staff';

    const token = await QueueService.callToken(id, employeeId);
    res.json({ success: true, message: 'Customer called', data: token });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to call queue token', error: error.message });
  }
};

/**
 * Updates a virtual queue token's status (`ENGAGED`, `CANCELLED`, or `NO_SHOW`).
 *
 * @param req - Authenticated request with `params.id` and `body.status`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {500} On database failure
 */
export const updateQueueTokenStatus = async (req: AuthRequest, res: Response) => {
  try {
    const id = String(req.params.id);
    const { status } = req.body;

    const token = await QueueService.updateTokenStatus(id, status);
    res.json({ success: true, message: `Token marked as ${status}`, data: token });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to update token status', error: error.message });
  }
};

/**
 * Lists active Head Office (HO) sales greeting campaigns applicable to the requested `branch_id`.
 *
 * @param req - Request with optional `query.branch_id`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {500} On database failure
 */
export const getActiveHoCampaigns = async (req: AuthRequest, res: Response) => {
  try {
    const { branch_id } = req.query;
    let branchFilter = '';
    const params: any[] = [];

    if (branch_id && branch_id !== 'ALL' && branch_id !== 'undefined' && branch_id !== 'null') {
      branchFilter = `
        AND (
          c.target_branch_scope = 'ALL_STORES' OR
          c.target_branch_ids_json IS NULL OR
          JSON_CONTAINS(c.target_branch_ids_json, JSON_QUOTE(?))
        )
      `;
      params.push(String(branch_id));
    }

    const [rows]: any = await pool.query(`
      SELECT 
        c.*,
        bm.name as target_brand_name
      FROM retail_greeting_ho_campaigns c
      LEFT JOIN retail_brand_master bm ON c.target_brand_priority_id = bm.id
      WHERE c.is_active = TRUE 
        AND (c.start_date IS NULL OR c.start_date <= CURDATE())
        AND (c.end_date IS NULL OR c.end_date >= CURDATE())
      ${branchFilter}
      ORDER BY c.created_at DESC
    `, params);

    res.json({ success: true, data: rows });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch HO campaigns', error: error.message });
  }
};

/**
 * Real-Time Greeting Broadcast Live Synchronization Status Endpoint.
 * Returns lightweight signature based on active campaigns and terminal assignment.
 * Enables physical greeting tablets to detect backend updates in < 8s without heavy payloads.
 *
 * @param req - Request with optional `branch_id`, `terminal_code`, and `client_signature`
 * @param res - Express response object
 * @returns JSON `{ success: true, changed, signature, ... }`
 * @throws {500} On database failure
 */
export const getGreetingBroadcastStatus = async (req: AuthRequest, res: Response) => {
  try {
    const { branch_id, terminal_code, client_signature } = req.query;

    let activeCampaignId: string | null = null;
    let terminalUpdatedTs: number = 0;

    if (terminal_code) {
      const [termRows]: any = await pool.query(
        `SELECT active_ho_campaign_id, UNIX_TIMESTAMP(COALESCE(updated_at, created_at)) as term_ts 
         FROM retail_greeting_terminals 
         WHERE terminal_code = ? LIMIT 1`,
        [String(terminal_code)]
      );
      if (termRows.length > 0) {
        activeCampaignId = termRows[0].active_ho_campaign_id || null;
        terminalUpdatedTs = termRows[0].term_ts || 0;
      }
    }

    let branchFilter = '';
    const params: any[] = [];
    if (branch_id && branch_id !== 'ALL' && branch_id !== 'undefined' && branch_id !== 'null') {
      branchFilter = `
        AND (
          c.target_branch_scope = 'ALL_STORES' OR
          c.target_branch_ids_json IS NULL OR
          JSON_CONTAINS(c.target_branch_ids_json, JSON_QUOTE(?))
        )
      `;
      params.push(String(branch_id));
    }

    const [campRows]: any = await pool.query(`
      SELECT 
        COUNT(*) as total_active,
        COALESCE(MAX(UNIX_TIMESTAMP(COALESCE(c.updated_at, c.created_at))), 0) as max_camp_ts
      FROM retail_greeting_ho_campaigns c
      WHERE c.is_active = TRUE 
        AND (c.start_date IS NULL OR c.start_date <= CURDATE())
        AND (c.end_date IS NULL OR c.end_date >= CURDATE())
      ${branchFilter}
    `, params);

    const totalActive = campRows[0]?.total_active || 0;
    const maxCampTs = campRows[0]?.max_camp_ts || 0;

    const serverSignature = `sig_c${totalActive}_ts${maxCampTs}_t${terminalUpdatedTs}_a${activeCampaignId || 'none'}`;

    if (client_signature && client_signature === serverSignature) {
      return res.json({
        success: true,
        changed: false,
        signature: serverSignature
      });
    }

    return res.json({
      success: true,
      changed: true,
      signature: serverSignature,
      active_ho_campaign_id: activeCampaignId,
      campaign_count: totalActive
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to retrieve broadcast status', error: error.message });
  }
};

/**
 * Creates a new HO greeting broadcast campaign (RBAC restricted to HO commercial leadership).
 *
 * @param req - Authenticated request with campaign details, media URLs, targeting scope, and dates
 * @param res - Express response object
 * @returns HTTP 201 with `{ id: campaignId }`
 * @throws {403} When caller lacks HO commercial leadership role
 * @throws {500} On database failure
 */
export const createHoCampaign = async (req: AuthRequest, res: Response) => {
  try {
    /** Normalized role names extracted from the authenticated user context. */
    const roles: string[] = (req.user?.roles || []).map((r: any) => typeof r === 'string' ? r : r.name);
    const isHoAuthorized = isGlobalUser(req) || roles.some(r => 
      ['SUPER_ADMIN', 'HO_SALES_DIRECTOR', 'COMMERCIAL_OPS_MANAGER', 'HO_STAFF'].includes(r)
    );

    if (!isHoAuthorized) {
      return res.status(403).json({
        success: false,
        message: 'RBAC Access Denied: Only Head Office Commercial leadership can broadcast greeting campaigns.'
      });
    }

    const {
      campaign_name,
      welcome_headline,
      media_type = 'IMAGE',
      media_url,
      banner_image_url,
      thumbnail_url,
      intake_questions_json,
      target_brand_priority_id,
      target_branch_scope = 'ALL_STORES',
      target_branch_ids_json,
      start_date,
      end_date
    } = req.body;

    const campaignId = uuidv4();
    await pool.query(`
      INSERT INTO retail_greeting_ho_campaigns (
        id, campaign_name, welcome_headline, media_type, media_url, banner_image_url, thumbnail_url,
        intake_questions_json, target_brand_priority_id, target_branch_scope, target_branch_ids_json,
        start_date, end_date, is_active, created_by_ho_user_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE, ?)
    `, [
      campaignId,
      campaign_name,
      welcome_headline,
      media_type,
      media_url || null,
      banner_image_url || null,
      thumbnail_url || null,
      intake_questions_json ? JSON.stringify(intake_questions_json) : null,
      target_brand_priority_id || null,
      target_branch_scope,
      target_branch_ids_json ? JSON.stringify(target_branch_ids_json) : null,
      start_date,
      end_date,
      req.user?.id || 'ho-sales-admin'
    ]);

    res.status(201).json({ success: true, message: 'HO Greeting campaign broadcasted successfully', data: { id: campaignId } });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to create campaign', error: error.message });
  }
};

/**
 * Updates an existing HO greeting campaign or toggles its active status (RBAC restricted to HO leadership).
 *
 * @param req - Authenticated request with `params.id` and updatable campaign fields
 * @param res - Express response object
 * @returns JSON confirmation message
 * @throws {403} When caller lacks HO commercial leadership role
 * @throws {500} On database failure
 */
export const updateHoCampaign = async (req: AuthRequest, res: Response) => {
  try {
    /** Normalized role names extracted from the authenticated user context. */
    const roles: string[] = (req.user?.roles || []).map((r: any) => typeof r === 'string' ? r : r.name);
    const isHoAuthorized = isGlobalUser(req) || roles.some(r => 
      ['SUPER_ADMIN', 'HO_SALES_DIRECTOR', 'COMMERCIAL_OPS_MANAGER', 'HO_STAFF'].includes(r)
    );

    if (!isHoAuthorized) {
      return res.status(403).json({
        success: false,
        message: 'RBAC Access Denied: Only Head Office Commercial leadership can edit broadcast campaigns.'
      });
    }

    const campaignId = String(req.params.id);
    const {
      campaign_name,
      welcome_headline,
      media_type,
      media_url,
      banner_image_url,
      thumbnail_url,
      target_brand_priority_id,
      target_branch_scope,
      target_branch_ids_json,
      start_date,
      end_date,
      is_active,
      intake_questions_json
    } = req.body;

    const branchIds = target_branch_ids_json !== undefined ? target_branch_ids_json : req.body.target_branch_ids;

    await pool.query(`
      UPDATE retail_greeting_ho_campaigns
      SET
        campaign_name = COALESCE(?, campaign_name),
        welcome_headline = COALESCE(?, welcome_headline),
        media_type = COALESCE(?, media_type),
        media_url = COALESCE(?, media_url),
        banner_image_url = COALESCE(?, banner_image_url),
        thumbnail_url = COALESCE(?, thumbnail_url),
        target_brand_priority_id = COALESCE(?, target_brand_priority_id),
        target_branch_scope = COALESCE(?, target_branch_scope),
        target_branch_ids_json = COALESCE(?, target_branch_ids_json),
        start_date = COALESCE(?, start_date),
        end_date = COALESCE(?, end_date),
        is_active = COALESCE(?, is_active),
        intake_questions_json = COALESCE(?, intake_questions_json)
      WHERE id = ?
    `, [
      campaign_name || null,
      welcome_headline || null,
      media_type || null,
      media_url || null,
      banner_image_url || null,
      thumbnail_url || null,
      target_brand_priority_id !== undefined ? (target_brand_priority_id || null) : null,
      target_branch_scope || null,
      branchIds !== undefined ? (JSON.stringify(branchIds) || null) : null,
      start_date || null,
      end_date || null,
      is_active !== undefined ? is_active : null,
      intake_questions_json !== undefined ? (typeof intake_questions_json === 'string' ? intake_questions_json : JSON.stringify(intake_questions_json)) : null,
      campaignId
    ]);

    res.json({ success: true, message: 'Broadcast campaign updated successfully' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to update campaign', error: error.message });
  }
};

/**
 * Bulk toggles `is_active` across all HO greeting campaigns matching a brand name
 * (RBAC restricted to HO commercial leadership).
 *
 * @param req - Authenticated request with `params.brand_name` and `body.is_active`
 * @param res - Express response object
 * @returns JSON confirmation message
 * @throws {403} When caller lacks HO commercial leadership role
 * @throws {500} On database failure
 */
export const toggleBrandBroadcast = async (req: AuthRequest, res: Response) => {
  try {
    /** Normalized role names extracted from the authenticated user context. */
    const roles: string[] = (req.user?.roles || []).map((r: any) => typeof r === 'string' ? r : r.name);
    const isHoAuthorized = isGlobalUser(req) || roles.some(r => 
      ['SUPER_ADMIN', 'HO_SALES_DIRECTOR', 'COMMERCIAL_OPS_MANAGER', 'HO_STAFF'].includes(r)
    );

    if (!isHoAuthorized) {
      return res.status(403).json({
        success: false,
        message: 'RBAC Access Denied: Only Head Office Commercial leadership can toggle brand broadcasts.'
      });
    }

    const brandName = decodeURIComponent(String(req.params.brand_name));
    const { is_active } = req.body;
    const activeValue = is_active ? 1 : 0;

    await pool.query(`
      UPDATE retail_greeting_ho_campaigns c
      LEFT JOIN retail_brand_master b ON c.target_brand_priority_id = b.id
      SET c.is_active = ?
      WHERE 
        LOWER(COALESCE(b.name, '')) = LOWER(?) OR 
        LOWER(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(c.intake_questions_json, '$.target_brand_name')), '')) = LOWER(?) OR
        LOWER(c.campaign_name) LIKE CONCAT('%', LOWER(?), '%')
    `, [activeValue, brandName, brandName, brandName]);

    res.json({
      success: true,
      message: `Brand "${brandName}" broadcast status successfully set to ${is_active ? 'ACTIVE' : 'MUTED'}`
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to toggle brand broadcast', error: error.message });
  }
};

/**
 * Lists registered hardware greeting terminals for the scoped branch, including connectivity
 * status (`ONLINE` <= 15m, `STANDBY` <= 120m, else `OFFLINE`), today's intake count, and
 * resolved branch/greeter names.
 *
 * @param req - Request with optional `query.branch_id`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {500} On database or org-service failure
 */
export const getGreetingTerminals = async (req: AuthRequest, res: Response) => {
  try {
    const { branch_id } = req.query;
    const { targetBranchId } = await resolveBranchScope(req, branch_id as string);

    let query = `
      SELECT 
        t.*,
        c.campaign_name as assigned_campaign_name,
        c.welcome_headline as assigned_campaign_headline,
        CASE 
          WHEN t.last_heartbeat_at >= NOW() - INTERVAL 15 MINUTE THEN 'ONLINE'
          WHEN t.last_heartbeat_at >= NOW() - INTERVAL 120 MINUTE THEN 'STANDBY'
          ELSE 'OFFLINE'
        END as connectivity_status,
        (
          SELECT COUNT(*) 
          FROM retail_greeting_logs gl 
          WHERE gl.terminal_id = t.id AND DATE(gl.greeted_at) = CURDATE()
        ) as today_intakes_count
      FROM retail_greeting_terminals t
      LEFT JOIN retail_greeting_ho_campaigns c ON t.active_ho_campaign_id = c.id
      WHERE 1=1
    `;
    const params: any[] = [];
    if (targetBranchId) {
      query += ' AND t.branch_id = ?';
      params.push(targetBranchId);
    }

    query += ' ORDER BY t.terminal_code ASC';

    const authHeader = extractAuthHeader(req);
    const [[rawRows], branches, users]: any = await Promise.all([
      pool.query(query, params),
      fetchOrgBranches(authHeader),
      fetchOrgUsers(authHeader)
    ]);

    /** Terminal rows enriched with resolved branch metadata and active greeter full names, sorted by branch and code. */
    const rows = rawRows
      .map((r: any) => {
        const br = findBranchInList(branches, r.branch_id);
        const usr = findUserInList(users, r.active_greeter_id);
        return {
          ...r,
          branch_name: br?.name || null,
          city: br?.city || null,
          state: br?.state || null,
          greeter_name: usr?.full_name || null
        };
      })
      .sort((a: any, b: any) =>
        String(a.branch_name || '').localeCompare(String(b.branch_name || '')) ||
        String(a.terminal_code || '').localeCompare(String(b.terminal_code || ''))
      );
    res.json({ success: true, data: rows });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch greeting terminals', error: error.message });
  }
};

/**
 * Updates a greeting terminal's pinned HO campaign, setup PIN, device name, floor zone, or model.
 *
 * @param req - Authenticated request with `params.id` (UUID or `terminal_code`) and configuration fields
 * @param res - Express response object
 * @returns JSON confirmation message
 * @throws {500} On database failure
 */
export const updateGreetingTerminal = async (req: AuthRequest, res: Response) => {
  try {
    const terminalId = String(req.params.id);
    const { active_ho_campaign_id, paired_setup_pin, device_name, floor_zone, device_model } = req.body;

    const updates: string[] = [];
    const values: any[] = [];

    if (active_ho_campaign_id !== undefined) {
      updates.push('active_ho_campaign_id = ?');
      values.push(active_ho_campaign_id ? String(active_ho_campaign_id) : null);
    }
    if (paired_setup_pin !== undefined) {
      updates.push('paired_setup_pin = ?');
      values.push(paired_setup_pin ? String(paired_setup_pin).trim() : null);
    }
    if (device_name !== undefined) {
      updates.push('device_name = ?');
      values.push(device_name ? String(device_name).trim() : null);
    }
    if (floor_zone !== undefined) {
      updates.push('floor_zone = ?');
      values.push(floor_zone ? String(floor_zone).trim() : null);
    }
    if (device_model !== undefined) {
      updates.push('device_model = ?');
      values.push(device_model ? String(device_model).trim() : null);
    }

    if (updates.length === 0) {
      return res.json({ success: true, message: 'No fields to update' });
    }

    values.push(terminalId, terminalId);
    await pool.query(`
      UPDATE retail_greeting_terminals
      SET ${updates.join(', ')}
      WHERE id = ? OR terminal_code = ?
    `, values);

    res.json({ success: true, message: 'Greeting terminal configuration updated successfully' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to update terminal', error: error.message });
  }
};

/**
 * Registers a new hardware greeting terminal unit for a branch (defaulting `paired_setup_pin` to `'4006'`).
 *
 * @param req - Authenticated request with `branch_id`, `terminal_code`, `device_name`, and optional hardware fields
 * @param res - Express response object
 * @returns HTTP 201 with `{ id, terminal_code }`
 * @throws {400} When `branch_id`, `terminal_code`, or `device_name` is missing
 * @throws {500} On database failure
 */
export const registerGreetingTerminal = async (req: AuthRequest, res: Response) => {
  try {
    const { branch_id, terminal_code, device_name, floor_zone, device_model, paired_setup_pin } = req.body;
    const { targetBranchId } = await resolveBranchScope(req, branch_id);

    if (!targetBranchId || !terminal_code || !device_name) {
      return res.status(400).json({ success: false, message: 'branch_id, terminal_code, and device_name are required' });
    }

    const terminalId = uuidv4();
    await pool.query(`
      INSERT INTO retail_greeting_terminals (
        id, branch_id, terminal_code, device_name, floor_zone, device_model, paired_setup_pin, is_active
      ) VALUES (?, ?, ?, ?, ?, ?, ?, TRUE)
    `, [
      terminalId,
      targetBranchId,
      terminal_code.toUpperCase().trim(),
      device_name.trim(),
      floor_zone || 'Main Showroom Entrance',
      device_model || 'Apple iPad 10.9-inch',
      paired_setup_pin || '4006'
    ]);

    res.status(201).json({
      success: true,
      message: 'Greeting terminal unit registered successfully',
      data: { id: terminalId, terminal_code }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to register terminal unit', error: error.message });
  }
};

/**
 * Records a 60-second kiosk heartbeat (`last_heartbeat_at = NOW()`), optionally updating
 * `active_greeter_id` and `ip_address`.
 *
 * @param req - Request with `params.id` (UUID or `terminal_code`) and optional `employee_id`, `ip_address`
 * @param res - Express response object
 * @returns JSON acknowledgment with ISO timestamp
 * @throws {500} On database failure
 */
export const recordTerminalHeartbeat = async (req: AuthRequest, res: Response) => {
  try {
    const terminalCodeOrId = String(req.params.id);
    const { employee_id, ip_address } = req.body;

    await pool.query(`
      UPDATE retail_greeting_terminals
      SET 
        last_heartbeat_at = NOW(),
        active_greeter_id = COALESCE(?, active_greeter_id),
        ip_address = COALESCE(?, ip_address)
      WHERE id = ? OR terminal_code = ?
    `, [employee_id || null, ip_address || null, terminalCodeOrId, terminalCodeOrId]);

    res.json({
      success: true,
      message: 'Terminal heartbeat acknowledged',
      timestamp: new Date().toISOString()
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to record heartbeat', error: error.message });
  }
};

/**
 * Returns the HO Sales Fleet Overview across all showrooms and greeting units, including
 * online/offline summary counts, active/fallback campaign details, and today's intake counts.
 *
 * @param req - Request with optional `query.branch_id`
 * @param res - Express response object
 * @returns JSON `{ success: true, data: { summary, fleet } }`
 * @throws {500} On database or org-service failure
 */
export const getFleetOverview = async (req: AuthRequest, res: Response) => {
  try {
    /** Normalized role names extracted from the authenticated user context. */
    const roles: string[] = (req.user?.roles || []).map((r: any) => typeof r === 'string' ? r : r.name);
    const isHo = isGlobalUser(req) || roles.some(r => 
      ['SUPER_ADMIN', 'HO_SALES_DIRECTOR', 'COMMERCIAL_OPS_MANAGER', 'HO_STAFF'].includes(r)
    );

    let branchFilter = '';
    const params: any[] = [];
    const requestedBranch = (req.query.branch_id as string) || '';
    if (requestedBranch && requestedBranch !== 'ALL') {
      branchFilter = 'WHERE t.branch_id = ?';
      params.push(requestedBranch);
    } else if (!isHo && req.user?.branch_id) {
      branchFilter = 'WHERE t.branch_id = ?';
      params.push(req.user.branch_id);
    }

    const authHeader = extractAuthHeader(req);
    const [[rawFleetRows], branches, users]: any = await Promise.all([
      pool.query(`
        SELECT 
          t.id as terminal_id,
          t.branch_id,
          t.terminal_code,
          t.device_name,
          t.device_model,
          t.floor_zone,
          t.last_heartbeat_at,
          t.paired_setup_pin,
          t.active_ho_campaign_id,
          t.active_greeter_id,
          CASE 
            WHEN t.last_heartbeat_at >= NOW() - INTERVAL 15 MINUTE THEN 'ONLINE'
            WHEN t.last_heartbeat_at >= NOW() - INTERVAL 120 MINUTE THEN 'STANDBY'
            ELSE 'OFFLINE'
          END as connectivity_status,
          COALESCE(tc.campaign_name, def_c.campaign_name) as active_campaign_name,
          bm.name as active_brand_name,
          COALESCE(tc.welcome_headline, def_c.welcome_headline) as welcome_headline,
          COALESCE(tc.media_type, def_c.media_type) as media_type,
          COALESCE(tc.media_url, def_c.media_url) as media_url,
          COALESCE(tc.banner_image_url, def_c.banner_image_url) as banner_image_url,
          COALESCE(tc.thumbnail_url, def_c.thumbnail_url) as thumbnail_url,
          COALESCE(tc.intake_questions_json, def_c.intake_questions_json) as intake_questions_json,
          (
            SELECT COUNT(*) 
            FROM retail_greeting_logs gl 
            WHERE gl.terminal_id = t.id AND DATE(gl.greeted_at) = CURDATE()
          ) as today_intakes_count
        FROM retail_greeting_terminals t
        LEFT JOIN retail_greeting_ho_campaigns tc ON t.active_ho_campaign_id = tc.id
        LEFT JOIN (
          SELECT id, campaign_name, target_brand_priority_id, welcome_headline, media_type, media_url, banner_image_url, thumbnail_url, intake_questions_json
          FROM retail_greeting_ho_campaigns
          WHERE is_active = TRUE AND CURDATE() BETWEEN start_date AND end_date
          ORDER BY created_at DESC
          LIMIT 1
        ) def_c ON t.active_ho_campaign_id IS NULL
        LEFT JOIN retail_brand_master bm ON COALESCE(tc.target_brand_priority_id, def_c.target_brand_priority_id) = bm.id
        ${branchFilter}
        ORDER BY t.terminal_code ASC
      `, params),
      fetchOrgBranches(authHeader),
      fetchOrgUsers(authHeader)
    ]);

    /** Fleet terminal rows enriched with branch, city, state, and active greeter names. */
    const rows = rawFleetRows
      .map((r: any) => {
        const br = findBranchInList(branches, r.branch_id);
        const usr = findUserInList(users, r.active_greeter_id);
        return {
          ...r,
          branch_name: br?.name || 'Flagship Showroom',
          city: br?.city || 'Bengaluru',
          state: br?.state || 'Karnataka',
          greeter_name: usr?.full_name || null
        };
      })
      .sort((a: any, b: any) =>
        String(a.branch_name || '').localeCompare(String(b.branch_name || '')) ||
        String(a.terminal_code || '').localeCompare(String(b.terminal_code || ''))
      );

    // Compute fleet metrics
    const totalTerminals = rows.length;
    const onlineTerminals = rows.filter((r: any) => r.connectivity_status === 'ONLINE').length;
    /** Sum of today's greeting intake counts across all returned fleet terminals. */
    const totalIntakesToday = rows.reduce((acc: number, r: any) => acc + (Number(r.today_intakes_count) || 0), 0);
    const uniqueBranches = new Set(rows.map((r: any) => r.branch_id)).size;

    res.json({
      success: true,
      data: {
        summary: {
          total_branches: uniqueBranches,
          total_terminals: totalTerminals,
          online_terminals: onlineTerminals,
          offline_terminals: totalTerminals - onlineTerminals,
          total_intakes_today: totalIntakesToday
        },
        fleet: rows
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch fleet overview', error: error.message });
  }
};

/**
 * Disconnects/unpairs a greeting terminal by backdating `last_heartbeat_at` by 1 day and
 * clearing `active_greeter_id` so it immediately shows `OFFLINE`.
 *
 * @param req - Request with `params.code` (`terminal_code`)
 * @param res - Express response object
 * @returns JSON confirmation message
 * @throws {500} On database failure
 */
export const disconnectTerminal = async (req: Request, res: Response) => {
  try {
    const code = String(req.params.code || '');
    await pool.query(`
      UPDATE retail_greeting_terminals
      SET last_heartbeat_at = NOW() - INTERVAL 1 DAY, active_greeter_id = NULL
      WHERE terminal_code = ?
    `, [code]);

    res.json({ success: true, message: `Terminal ${code} disconnected and marked OFFLINE` });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to disconnect terminal', error: error.message });
  }
};

/**
 * Pins a specific HO campaign to a greeting terminal, or sets `active_ho_campaign_id` to
 * `NULL` when `'AUTO_PLAYLIST'` or falsy is passed.
 *
 * @param req - Request with `params.id` (UUID or `terminal_code`) and `body.campaign_id`
 * @param res - Express response object
 * @returns JSON confirmation message
 * @throws {500} On database failure
 */
export const pinTerminalCampaign = async (req: AuthRequest, res: Response) => {
  try {
    const id = String(req.params.id || '');
    const { campaign_id } = req.body;

    const effectiveCampaignId = (!campaign_id || campaign_id === 'AUTO_PLAYLIST') ? null : campaign_id;

    await pool.query(`
      UPDATE retail_greeting_terminals
      SET active_ho_campaign_id = ?
      WHERE id = ? OR terminal_code = ?
    `, [effectiveCampaignId, id, id]);

    res.json({
      success: true,
      message: effectiveCampaignId 
        ? 'Terminal pinned to campaign successfully' 
        : 'Terminal set to Auto-Playlist mode successfully'
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to update terminal campaign', error: error.message });
  }
};

