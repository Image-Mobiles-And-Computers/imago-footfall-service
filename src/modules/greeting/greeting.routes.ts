/**
 * @module GreetingRoutes
 * @description Express router for Entrance Greeter quick intake, PIN verification, live floor
 * staff presence, intelligent routing recommendations, virtual queue tokens, HO greeting
 * broadcast campaigns, and hardware greeting terminal fleet management.
 *
 * Key Exports:
 * - Default Express `Router` mounted under `/api/footfall`
 *
 * DB Tables / Schemas Touched:
 * - `retail_greeting_terminals` (inline PIN verification handler)
 * - Delegates all other operations to `greeting.controller.ts`
 *
 * Service Dependencies:
 * - `authenticateJwt`, `optionalAuthenticateJwt` middleware
 * - `greeting.controller.ts` handlers
 * - `pool` MySQL connection pool
 */
import { Router } from 'express';
import {
  quickIntakeWalkIn,
  lookupCustomerByPhone,
  getStaffFloorPresence,
  updateStaffFloorStatus,
  getRoutingRecommendation,
  issueQueueToken,
  getActiveQueueTokens,
  callQueueToken,
  updateQueueTokenStatus,
  getActiveHoCampaigns,
  getGreetingBroadcastStatus,
  createHoCampaign,
  updateHoCampaign,
  getGreetingTerminals,
  registerGreetingTerminal,
  updateGreetingTerminal,
  recordTerminalHeartbeat,
  getFleetOverview,
  disconnectTerminal,
  toggleBrandBroadcast,
  pinTerminalCampaign
} from './greeting.controller';
import { authenticateJwt, optionalAuthenticateJwt } from '../../middleware/auth';
import { pool } from '../../config/db';

const router = Router();

/**
 * POST /greeting/verify-pin
 * Verifies a Greeter Station staff PIN against active `retail_greeting_terminals.paired_setup_pin`
 * records and/or the `GREETER_STATION_PIN` environment variable.
 *
 * @param req - Express request with `body.pin` and optional `terminal_code`/`terminal_id`
 * @param res - Express response object
 * @returns JSON `{ success: true }` or 400/401/500 error
 */
// 1. Entrance Greeter Quick Intake, PIN Verification & Lookup
router.post('/greeting/verify-pin', optionalAuthenticateJwt, async (req, res) => {
  const submitted = String(req.body?.pin || '').trim();
  if (!submitted) {
    res.status(400).json({ success: false, message: 'Staff PIN is required.' });
    return;
  }

  try {
    const terminalCode = String(req.body?.terminal_code || req.body?.terminalCode || '').trim();
    const terminalId = String(req.body?.terminal_id || req.body?.terminalId || '').trim();

    let sql = 'SELECT id, terminal_code, paired_setup_pin FROM retail_greeting_terminals WHERE is_active = 1';
    const params: any[] = [];
    if (terminalCode) {
      sql += ' AND terminal_code = ?';
      params.push(terminalCode);
    } else if (terminalId) {
      sql += ' AND id = ?';
      params.push(terminalId);
    }

    const [rows] = await pool.query<any[]>(sql, params);
    const dbPins = (rows || [])
      .map((r: any) => String(r.paired_setup_pin || '').trim())
      .filter(Boolean);

    const envConfigured = process.env.GREETER_STATION_PIN
      ? process.env.GREETER_STATION_PIN.split(',').map((p) => p.trim()).filter(Boolean)
      : [];

    const allowedPins = Array.from(new Set([...dbPins, ...envConfigured]));
    if (allowedPins.length === 0) {
      res.status(500).json({ success: false, message: 'No station PIN configured in database or GREETER_STATION_PIN.' });
      return;
    }

    if (!allowedPins.includes(submitted)) {
      res.status(401).json({ success: false, message: 'Invalid Staff PIN.' });
      return;
    }

    res.json({ success: true });
  } catch (error) {
    console.error('[verify-pin] DB error:', error);
    res.status(500).json({ success: false, message: 'Failed to verify station PIN.' });
  }
});
/** POST /greeting/walkin - 3-second entrance greeter quick intake and dispatch. */
router.post('/greeting/walkin', optionalAuthenticateJwt, quickIntakeWalkIn);
/** GET /greeting/customer-lookup - Fast phone lookup for VIP and returning history. */
router.get('/greeting/customer-lookup', optionalAuthenticateJwt, lookupCustomerByPhone);
/** POST /greeting/recommendation - Priority-weighted staff routing recommendation. */
router.post('/greeting/recommendation', optionalAuthenticateJwt, getRoutingRecommendation);

// 2. Real-Time Floor Staff Presence Board
/** GET /greeting/staff/status - Real-time floor presence board for a branch. */
router.get('/greeting/staff/status', optionalAuthenticateJwt, getStaffFloorPresence);
/** PATCH /greeting/staff/:employee_id/status - Manually update a staff member's floor status. */
router.patch('/greeting/staff/:employee_id/status', authenticateJwt, updateStaffFloorStatus);

// 3. Peak-Hour Virtual Queue & Token Management
/** POST /greeting/tokens - Issue a virtual queue token with SMS text. */
router.post('/greeting/tokens', optionalAuthenticateJwt, issueQueueToken);
/** GET /greeting/tokens - List active `WAITING` and `CALLED` queue tokens for a branch. */
router.get('/greeting/tokens', optionalAuthenticateJwt, getActiveQueueTokens);
/** PATCH /greeting/tokens/:id/call - Call the next customer in the queue. */
router.patch('/greeting/tokens/:id/call', authenticateJwt, callQueueToken);
/** PATCH /greeting/tokens/:id/status - Mark a queue token as `ENGAGED`, `CANCELLED`, or `NO_SHOW`. */
router.patch('/greeting/tokens/:id/status', authenticateJwt, updateQueueTokenStatus);

// 4. Head Office (HO) Sales Campaigns & Fleet Monitor
/** GET /greeting/broadcast/status - Lightweight signature check for tablet campaign sync. */
router.get('/greeting/broadcast/status', optionalAuthenticateJwt, getGreetingBroadcastStatus);
/** GET /greeting/ho/campaigns - List active HO greeting campaigns for a branch. */
router.get('/greeting/ho/campaigns', optionalAuthenticateJwt, getActiveHoCampaigns);
/** POST /greeting/ho/campaigns - Create an HO greeting campaign (HO leadership only). */
router.post('/greeting/ho/campaigns', authenticateJwt, createHoCampaign);
/** PUT /greeting/ho/campaigns/:id - Update an HO greeting campaign (HO leadership only). */
router.put('/greeting/ho/campaigns/:id', authenticateJwt, updateHoCampaign);
/** PATCH /greeting/ho/campaigns/:id - Partially update an HO greeting campaign (HO leadership only). */
router.patch('/greeting/ho/campaigns/:id', authenticateJwt, updateHoCampaign);
/** PATCH /greeting/ho/brands/:brand_name/toggle - Bulk toggle brand broadcast campaigns. */
router.patch('/greeting/ho/brands/:brand_name/toggle', authenticateJwt, toggleBrandBroadcast);
/** GET /greeting/fleet/overview - Cross-showroom greeting terminal fleet status and intakes. */
router.get('/greeting/fleet/overview', optionalAuthenticateJwt, getFleetOverview);

// 5. Hardware Greeting Terminals & Heartbeat
/** GET /greeting/terminals - List registered greeting terminals with connectivity status. */
router.get('/greeting/terminals', optionalAuthenticateJwt, getGreetingTerminals);
/** POST /greeting/terminals - Register a new greeting terminal unit. */
router.post('/greeting/terminals', authenticateJwt, registerGreetingTerminal);
/** PATCH /greeting/terminals/:id/setup - Update terminal campaign, PIN, or hardware metadata. */
router.patch('/greeting/terminals/:id/setup', authenticateJwt, updateGreetingTerminal);
/** PATCH /greeting/terminals/:id/pin-campaign - Pin a specific campaign or set Auto-Playlist mode. */
router.patch('/greeting/terminals/:id/pin-campaign', optionalAuthenticateJwt, pinTerminalCampaign);
/** POST /greeting/terminals/:id/heartbeat - Record 60s kiosk heartbeat telemetry. */
router.post('/greeting/terminals/:id/heartbeat', optionalAuthenticateJwt, recordTerminalHeartbeat);
/** POST /greeting/terminals/:code/disconnect - Force-mark a greeting terminal offline. */
router.post('/greeting/terminals/:code/disconnect', optionalAuthenticateJwt, disconnectTerminal);

export default router;
