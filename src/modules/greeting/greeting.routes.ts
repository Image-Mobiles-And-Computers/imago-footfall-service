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
router.post('/greeting/walkin', optionalAuthenticateJwt, quickIntakeWalkIn);
router.get('/greeting/customer-lookup', optionalAuthenticateJwt, lookupCustomerByPhone);
router.post('/greeting/recommendation', optionalAuthenticateJwt, getRoutingRecommendation);

// 2. Real-Time Floor Staff Presence Board
router.get('/greeting/staff/status', optionalAuthenticateJwt, getStaffFloorPresence);
router.patch('/greeting/staff/:employee_id/status', authenticateJwt, updateStaffFloorStatus);

// 3. Peak-Hour Virtual Queue & Token Management
router.post('/greeting/tokens', optionalAuthenticateJwt, issueQueueToken);
router.get('/greeting/tokens', optionalAuthenticateJwt, getActiveQueueTokens);
router.patch('/greeting/tokens/:id/call', authenticateJwt, callQueueToken);
router.patch('/greeting/tokens/:id/status', authenticateJwt, updateQueueTokenStatus);

// 4. Head Office (HO) Sales Campaigns & Fleet Monitor
router.get('/greeting/broadcast/status', optionalAuthenticateJwt, getGreetingBroadcastStatus);
router.get('/greeting/ho/campaigns', optionalAuthenticateJwt, getActiveHoCampaigns);
router.post('/greeting/ho/campaigns', authenticateJwt, createHoCampaign);
router.put('/greeting/ho/campaigns/:id', authenticateJwt, updateHoCampaign);
router.patch('/greeting/ho/campaigns/:id', authenticateJwt, updateHoCampaign);
router.patch('/greeting/ho/brands/:brand_name/toggle', authenticateJwt, toggleBrandBroadcast);
router.get('/greeting/fleet/overview', optionalAuthenticateJwt, getFleetOverview);

// 5. Hardware Greeting Terminals & Heartbeat
router.get('/greeting/terminals', optionalAuthenticateJwt, getGreetingTerminals);
router.post('/greeting/terminals', authenticateJwt, registerGreetingTerminal);
router.patch('/greeting/terminals/:id/setup', authenticateJwt, updateGreetingTerminal);
router.patch('/greeting/terminals/:id/pin-campaign', optionalAuthenticateJwt, pinTerminalCampaign);
router.post('/greeting/terminals/:id/heartbeat', optionalAuthenticateJwt, recordTerminalHeartbeat);
router.post('/greeting/terminals/:code/disconnect', optionalAuthenticateJwt, disconnectTerminal);

export default router;
