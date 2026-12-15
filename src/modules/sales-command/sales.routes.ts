/**
 * @module SalesCommandRoutes
 * @description Express router for Head Office (HO) Commercial Sales Command: branch revenue/unit
 * quotas, real-time multi-branch pacing, OEM brand contracts & rebates, brand specialist
 * assignments, <60s SLA remote price-exception tickets, Spiff booster campaigns & payroll sync,
 * and unified fleet broadcast bundles.
 *
 * Key Exports:
 * - Default Express `Router` mounted under `/api/footfall/sales-command`
 *
 * DB Tables / Schemas Touched:
 * - Delegates all persistence to `salesCommandController` -> `salesCommandService`
 *
 * Service Dependencies:
 * - `authenticateJwt`, `optionalAuthenticateJwt`, `requirePermission` middleware
 * - `requireBranchScope` RBAC branch scope middleware
 * - `salesCommandController` handlers
 */
import { Router } from 'express';
import { salesCommandController } from './sales.controller';
import { authenticateJwt, optionalAuthenticateJwt, requirePermission } from '../../middleware/auth';
import { requireBranchScope } from '../../middleware/rbacScope';

const router = Router();

// Branch Target Management
/** GET /targets - Fetch branch revenue and unit quotas for a fiscal month. */
router.get('/targets', optionalAuthenticateJwt, (req, res) => salesCommandController.getTargets(req, res));
/** POST /targets - Batch upsert showroom branch quotas (requires `sales:quota:manage`). */
router.post('/targets', authenticateJwt, requirePermission('sales:quota:manage'), (req, res) => salesCommandController.upsertTargets(req, res));

// Real-Time Multi-Branch Revenue Pacing & Fiscal Months Discovery
/** GET /available-months - Discover fiscal months with live POS conversions or configured targets. */
router.get('/available-months', optionalAuthenticateJwt, (req, res) => salesCommandController.getAvailableMonths(req, res));
/** GET /pacing - Real-time multi-branch revenue pacing, Deal Desk SLA, and hourly velocity. */
router.get('/pacing', optionalAuthenticateJwt, requireBranchScope('branch_id'), (req, res) => salesCommandController.getPacing(req, res));

// OEM Brand Contracts & Rebates
/** GET /oem-rebates - OEM rebate qualification dashboard for a fiscal quarter. */
router.get('/oem-rebates', optionalAuthenticateJwt, (req, res) => salesCommandController.getOemRebates(req, res));
/** GET /oem-rebates/sales-details - Drill-down POS invoices contributing to OEM rebate volume. */
router.get('/oem-rebates/sales-details', optionalAuthenticateJwt, (req, res) => salesCommandController.getOemSalesDetails(req, res));
/** GET /oem-rebates/promoter-productivity - OEM brand promoter productivity metrics. */
router.get('/oem-rebates/promoter-productivity', optionalAuthenticateJwt, requireBranchScope('branch_id'), (req, res) => salesCommandController.getPromoterProductivity(req, res));
/** POST /oem-rebates/contracts - Create an OEM brand rebate contract (requires `oem:contract:manage`). */
router.post('/oem-rebates/contracts', authenticateJwt, requirePermission('oem:contract:manage'), (req, res) => salesCommandController.createOemContract(req, res));
/** PUT /oem-rebates/contracts/:id - Update an OEM brand rebate contract (requires `oem:contract:manage`). */
router.put('/oem-rebates/contracts/:id', authenticateJwt, requirePermission('oem:contract:manage'), (req, res) => salesCommandController.updateOemContract(req, res));
/** PATCH /oem-rebates/contracts/:id - Partially update an OEM brand rebate contract (requires `oem:contract:manage`). */
router.patch('/oem-rebates/contracts/:id', authenticateJwt, requirePermission('oem:contract:manage'), (req, res) => salesCommandController.updateOemContract(req, res));

// Brand Specialist & OEM Promoter Assignments
/** GET /brand-specialists - List branch brand specialists and OEM promoter assignments. */
router.get('/brand-specialists', optionalAuthenticateJwt, requireBranchScope('branch_id'), (req, res) => salesCommandController.getBrandSpecialists(req, res));
/** PUT /brand-specialists/:employeeId - Update an employee's brand partner assignment (requires `oem:contract:manage`). */
router.put('/brand-specialists/:employeeId', authenticateJwt, requirePermission('oem:contract:manage'), (req, res) => salesCommandController.updateBrandSpecialist(req, res));
/** PATCH /brand-specialists/:employeeId - Partially update an employee's brand partner assignment. */
router.patch('/brand-specialists/:employeeId', authenticateJwt, requirePermission('oem:contract:manage'), (req, res) => salesCommandController.updateBrandSpecialist(req, res));

// Remote Price Exception & Discount Approval Tickets (<60s SLA)
/** POST /discount-tickets - Create a remote price-exception approval ticket with 60s SLA. */
router.post('/discount-tickets', optionalAuthenticateJwt, (req, res) => salesCommandController.createTicket(req, res));
/** GET /discount-tickets/pending - List pending price-exception tickets. */
router.get('/discount-tickets/pending', optionalAuthenticateJwt, requireBranchScope('branch_id'), (req, res) => salesCommandController.getPendingTickets(req, res));
/** GET /discount-tickets/resolved - List recently resolved price-exception tickets. */
router.get('/discount-tickets/resolved', optionalAuthenticateJwt, requireBranchScope('branch_id'), (req, res) => salesCommandController.getResolvedTickets(req, res));
/** GET /discount-tickets/session/:sessionId - Fetch latest discount ticket for a walk-in session. */
router.get('/discount-tickets/session/:sessionId', optionalAuthenticateJwt, (req, res) => salesCommandController.getTicketBySession(req, res));
/** GET /discount-tickets/auth-code/:code - Verify and fetch a discount ticket by authorization code. */
router.get('/discount-tickets/auth-code/:code', optionalAuthenticateJwt, (req, res) => salesCommandController.getTicketByAuthCode(req, res));
/** GET /discount-tickets/:id - Fetch a single discount ticket by ID. */
router.get('/discount-tickets/:id', optionalAuthenticateJwt, (req, res) => salesCommandController.getTicketByIdEndpoint(req, res));
/** PATCH /discount-tickets/:id/decide - Approve, counter-offer, or reject a discount ticket (requires `deal:exception:decide`). */
router.patch('/discount-tickets/:id/decide', authenticateJwt, requirePermission('deal:exception:decide'), (req, res) => salesCommandController.decideTicket(req, res));
/** POST /discount-tickets/:id/cancel - Cancel a pending discount ticket (requires `deal:exception:cancel`). */
router.post('/discount-tickets/:id/cancel', authenticateJwt, requirePermission('deal:exception:cancel'), (req, res) => salesCommandController.cancelTicket(req, res));
/** PATCH /discount-tickets/:id/cancel - Cancel a pending discount ticket (requires `deal:exception:cancel`). */
router.patch('/discount-tickets/:id/cancel', authenticateJwt, requirePermission('deal:exception:cancel'), (req, res) => salesCommandController.cancelTicket(req, res));
// Active Showroom Walk-in Sessions (For Live Concession Linkage)
/** GET /active-walkins - List active showroom walk-in sessions for concession linkage. */
router.get('/active-walkins', optionalAuthenticateJwt, requireBranchScope('branch_id'), (req, res) => salesCommandController.getActiveWalkins(req, res));

// Enterprise Branches Master (Phase 17.5A Data Integrity)
/** GET /branches - List active retail showroom branches. */
router.get('/branches', optionalAuthenticateJwt, (req, res) => salesCommandController.getBranches(req, res));

// Sales Spiffs, Contests & Incentive Campaigns (Phase 17.5)
/** GET /spiffs - List all Flash Spiff Booster campaigns. */
router.get('/spiffs', optionalAuthenticateJwt, (req, res) => salesCommandController.getSpiffs(req, res));
/** POST /spiffs - Launch a new Flash Spiff Booster campaign (requires `spiff:campaign:create`). */
router.post('/spiffs', authenticateJwt, requirePermission('spiff:campaign:create'), (req, res) => salesCommandController.createSpiff(req, res));
/** PUT /spiffs/:id - Update an existing Spiff Booster campaign (requires `spiff:campaign:edit`). */
router.put('/spiffs/:id', authenticateJwt, requirePermission('spiff:campaign:edit'), (req, res) => salesCommandController.updateSpiff(req, res));
/** GET /spiffs/leaderboard - Individual specialist Spiff leaderboard and top velocity brand. */
router.get('/spiffs/leaderboard', optionalAuthenticateJwt, requireBranchScope('branch_id'), (req, res) => salesCommandController.getSpiffLeaderboard(req, res));
/** GET /spiffs/branch-leaderboard - Branch-level Spiff team leaderboard. */
router.get('/spiffs/branch-leaderboard', optionalAuthenticateJwt, (req, res) => salesCommandController.getBranchSpiffLeaderboard(req, res));
/** POST /spiffs/sync-payroll - Sync verified earned Spiff payouts to HR Payroll (requires `spiff:payroll:sync`). */
router.post('/spiffs/sync-payroll', authenticateJwt, requirePermission('spiff:payroll:sync'), (req, res) => salesCommandController.syncSpiffsToPayroll(req, res));

// Unified Fleet Broadcast Engine & Dual Cockpit (Phase 17.6)
/** GET /fleet/broadcast-bundles - List unified Greeting + Kiosk broadcast bundles. */
router.get('/fleet/broadcast-bundles', optionalAuthenticateJwt, (req, res) => salesCommandController.getBroadcastBundles(req, res));
/** POST /fleet/broadcast-bundles - Dispatch a unified broadcast bundle to showroom terminals (requires `fleet:broadcast:publish`). */
router.post('/fleet/broadcast-bundles', authenticateJwt, requirePermission('fleet:broadcast:publish'), (req, res) => salesCommandController.createBroadcastBundle(req, res));
/** GET /fleet/unified-overview - Unified Greeting iPad + 4K Kiosk fleet health overview. */
router.get('/fleet/unified-overview', optionalAuthenticateJwt, (req, res) => salesCommandController.getUnifiedFleetOverview(req, res));
/** POST /fleet/terminals/:terminalId/ping - Refresh a Greeting or Kiosk terminal heartbeat. */
router.post('/fleet/terminals/:terminalId/ping', optionalAuthenticateJwt, (req, res) => salesCommandController.pingTerminal(req, res));

export default router;
