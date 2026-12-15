/**
 * @module SalesCommandController
 * @description Express HTTP controller for Head Office (HO) Sales Command endpoints: branch
 * targets, live pacing, OEM rebate contracts & promoter productivity, brand specialists,
 * <60s SLA discount exception tickets, Spiff booster campaigns & payroll sync, and unified
 * Greeting/Kiosk fleet broadcasts.
 *
 * Key Exports:
 * - `SalesCommandController` class
 * - `salesCommandController` singleton instance
 *
 * DB Tables / Schemas Touched:
 * - Delegates all persistence and cross-service queries to `salesCommandService`
 *
 * Service Dependencies:
 * - `salesCommandService`
 */
import { Request, Response } from 'express';
import { salesCommandService } from './sales.service';

/** HTTP controller exposing Head Office Sales Command endpoints. */
export class SalesCommandController {
  /**
   * Fetches branch revenue/unit targets for the requested `fiscal_month` (default `'2026-10'`).
   * @param req - Express request with optional `query.fiscal_month`
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async getTargets(req: Request, res: Response) {
    try {
      const fiscalMonth = (req.query.fiscal_month as string) || '2026-10';
      const targets = await salesCommandService.getBranchTargets(fiscalMonth);
      res.json({
        success: true,
        data: {
          fiscal_month: fiscalMonth,
          targets
        }
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error fetching targets:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Batch upserts showroom branch quotas for a fiscal month and returns refreshed pacing telemetry.
   * @param req - Express request with `body.fiscal_month` and `body.targets` array
   * @param res - Express response object
   * @throws {400} When `targets` is not a non-empty array
   * @throws {500} On service failure
   */
  async upsertTargets(req: Request, res: Response) {
    try {
      const { fiscal_month, targets } = req.body;
      if (!Array.isArray(targets) || targets.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'targets must be a non-empty array of branch quota objects'
        });
      }

      const result = await salesCommandService.upsertBranchTargets(
        targets,
        fiscal_month || '2026-10',
        (req as any).user?.id || 'HO-COMMERCIAL-USER'
      );

      const updatedPacing = await salesCommandService.getLivePacingOverview(fiscal_month || '2026-10');

      res.json({
        success: true,
        message: `Successfully configured ${result.updatedCount} branch quotas for ${fiscal_month || '2026-10'}`,
        data: updatedPacing
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error upserting targets:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Discovers available fiscal months with live POS conversions or configured targets.
   * @param _req - Unused Express request
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async getAvailableMonths(_req: Request, res: Response) {
    try {
      const data = await salesCommandService.getAvailableFiscalMonths();
      res.json({
        success: true,
        data
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error fetching available months:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Returns real-time multi-branch revenue pacing, Deal Desk SLA metrics, and hourly velocity.
   * @param req - Express request with optional `query.fiscal_month` and `query.branch_id`
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async getPacing(req: Request, res: Response) {
    try {
      const fiscalMonth = (req.query.fiscal_month as string) || 'ALL';
      const branchId = (req.query.branch_id as string) || (req as any).branchScope?.targetBranchId;
      const pacing = await salesCommandService.getLivePacingOverview(fiscalMonth, branchId);
      res.json({
        success: true,
        data: pacing
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error fetching pacing:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Returns the OEM brand contracts and rebate qualification dashboard for a fiscal quarter.
   * @param req - Express request with optional `query.fiscal_quarter`
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async getOemRebates(req: Request, res: Response) {
    try {
      const now = new Date();
      const defaultQuarter = `${now.getFullYear()}-Q${Math.floor(now.getMonth() / 3) + 1}`;
      const fiscalQuarter = (req.query.fiscal_quarter as string) || defaultQuarter;
      const data = await salesCommandService.getOemRebatesDashboard(fiscalQuarter);
      res.json({
        success: true,
        data
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error fetching OEM contracts:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Returns drill-down POS sales transactions contributing to an OEM brand's quarterly rebate.
   * @param req - Express request with optional `brand_id`, `brand_name`, `fiscal_quarter`, `year`, `month`, `employee_id`, `branch_id`
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async getOemSalesDetails(req: Request, res: Response) {
    try {
      const now = new Date();
      const defaultQuarter = `${now.getFullYear()}-Q${Math.floor(now.getMonth() / 3) + 1}`;
      const data = await salesCommandService.getOemSalesDetails({
        brandId: req.query.brand_id ? String(req.query.brand_id) : undefined,
        brandName: req.query.brand_name ? String(req.query.brand_name) : undefined,
        fiscalQuarter: req.query.fiscal_quarter ? String(req.query.fiscal_quarter) : defaultQuarter,
        year: req.query.year ? Number(req.query.year) : undefined,
        month: req.query.month ? Number(req.query.month) : undefined,
        employeeId: req.query.employee_id ? String(req.query.employee_id) : undefined,
        branchId: req.query.branch_id ? String(req.query.branch_id) : undefined
      });
      res.json({ success: true, data });
    } catch (error: any) {
      console.error('[SalesCommandController] Error fetching OEM POS sales details:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Returns OEM brand promoter productivity metrics scoped by branch and fiscal quarter.
   * @param req - Express request with optional `branch_id` and `fiscal_quarter`
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async getPromoterProductivity(req: Request, res: Response) {
    try {
      const branchId = (req.query.branch_id as string) || (req as any).branchScope?.targetBranchId;
      const fiscalQuarter = req.query.fiscal_quarter ? String(req.query.fiscal_quarter) : undefined;
      const data = await salesCommandService.getPromoterProductivity(branchId, fiscalQuarter);
      res.json({
        success: true,
        data
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error fetching promoter productivity:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Creates a new OEM brand rebate contract.
   * @param req - Express request carrying contract payload
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async createOemContract(req: Request, res: Response) {
    try {
      const result = await salesCommandService.createOemContract(req.body);
      res.json({
        success: true,
        data: result
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error saving OEM contract:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Updates an existing OEM brand rebate contract by ID.
   * @param req - Express request with `params.id` and updatable contract fields
   * @param res - Express response object
   * @throws {404} When contract is not found
   * @throws {500} On service failure
   */
  async updateOemContract(req: Request, res: Response) {
    try {
      const id = String(req.params.id);
      const result = await salesCommandService.updateOemContract(id, req.body);
      if (!result) {
        return res.status(404).json({ success: false, error: `OEM contract ${id} not found` });
      }
      res.json({
        success: true,
        data: result
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error updating OEM contract:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Lists brand specialists and OEM promoter assignments filtered by branch or brand.
   * @param req - Express request with optional `query.branch_id` and `query.brand_id`
   * @param res - Express response object
   * @throws {500} On service failure
   */
  // ── Brand Specialists & Promoter Assignments ────────────────────────
  async getBrandSpecialists(req: Request, res: Response) {
    try {
      const branchId = req.query.branch_id ? String(req.query.branch_id) : undefined;
      const brandId = req.query.brand_id ? String(req.query.brand_id) : undefined;
      const specialists = await salesCommandService.getBrandSpecialists({ branch_id: branchId, brand_id: brandId });
      res.json({
        success: true,
        data: specialists
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error fetching brand specialists:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Updates or creates a brand partner specialist assignment for an employee.
   * @param req - Express request with `params.employeeId` and assignment payload
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async updateBrandSpecialist(req: Request, res: Response) {
    try {
      const employeeId = String(req.params.employeeId);
      const updated = await salesCommandService.updateBrandSpecialistAssignment(employeeId, req.body);
      res.json({
        success: true,
        message: 'Employee brand partner assignment updated successfully',
        data: updated
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error updating brand specialist assignment:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Creates a remote price-exception discount approval ticket with a 60-second SLA.
   * @param req - Express request with `branch_id`, `product_name`, `mrp`, `requested_discount`, and optional session/customer fields
   * @param res - Express response object
   * @throws {400} When required fields are missing
   * @throws {500} On service failure
   */
  // ── Remote Price Exception & Discount Approval Tickets (<60s SLA) ───
  async createTicket(req: Request, res: Response) {
    try {
      const {
        walkin_session_id,
        branch_id,
        terminal_id,
        source,
        cashier_user_id,
        cashier_name,
        customer_phone,
        customer_name,
        product_sku,
        product_name,
        mrp,
        landed_cost_fifo,
        requested_discount,
        discount_reason
      } = req.body;

      if (!branch_id || !product_name || !mrp || requested_discount === undefined) {
        return res.status(400).json({
          success: false,
          error: 'branch_id, product_name, mrp, and requested_discount are required'
        });
      }

      const ticket = await salesCommandService.createDiscountTicket({
        walkin_session_id,
        branch_id,
        terminal_id,
        source,
        cashier_user_id: cashier_user_id || (req as any).user?.id,
        cashier_name: cashier_name || (req as any).user?.name,
        customer_phone: customer_phone || 'Customer Phone',
        customer_name,
        product_sku,
        product_name,
        mrp: Number(mrp),
        landed_cost_fifo: landed_cost_fifo ? Number(landed_cost_fifo) : undefined,
        requested_discount: Number(requested_discount),
        discount_reason: discount_reason || 'Customer request'
      });

      res.status(201).json({
        success: true,
        message: `Price concession ticket ${ticket.ticket_number} created with 60s SLA`,
        data: ticket
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error creating ticket:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Lists all pending price-exception tickets awaiting HO decision.
   * @param req - Express request
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async getPendingTickets(req: Request, res: Response) {
    try {
      const tickets = await salesCommandService.getPendingDiscountTickets();
      res.json({
        success: true,
        data: tickets
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error fetching pending tickets:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Lists recently resolved price-exception tickets (up to `limit`, default 30).
   * @param req - Express request with optional `query.limit`
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async getResolvedTickets(req: Request, res: Response) {
    try {
      const limit = parseInt(req.query.limit as string, 10) || 30;
      const tickets = await salesCommandService.getResolvedDiscountTickets(limit);
      res.json({
        success: true,
        data: tickets
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error fetching resolved tickets:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Fetches the latest discount ticket linked to a walk-in session ID.
   * @param req - Express request with `params.sessionId`
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async getTicketBySession(req: Request, res: Response) {
    try {
      const sessionId = String(req.params.sessionId);
      const ticket = await salesCommandService.getTicketBySessionId(sessionId);
      res.json({
        success: true,
        data: ticket
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error fetching ticket by session:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Fetches a single discount ticket by UUID.
   * @param req - Express request with `params.id`
   * @param res - Express response object
   * @throws {404} When ticket is not found
   */
  async getTicketByIdEndpoint(req: Request, res: Response) {
    try {
      const ticket = await salesCommandService.getTicketById(String(req.params.id));
      res.json({ success: true, data: ticket });
    } catch (error: any) {
      res.status(404).json({ success: false, error: error.message });
    }
  }

  /**
   * Verifies and fetches a discount ticket by its authorization code.
   * @param req - Express request with `params.code` or `query.code`
   * @param res - Express response object
   * @throws {404} When authorization code is not found
   * @throws {500} On service failure
   */
  async getTicketByAuthCode(req: Request, res: Response) {
    try {
      const code = String(req.params.code || req.query.code || '');
      const ticket = await salesCommandService.getTicketByAuthCode(code);
      if (!ticket) {
        return res.status(404).json({ success: false, error: `Authorization code "${code}" not found.` });
      }
      res.json({ success: true, data: ticket });
    } catch (error: any) {
      console.error('[SalesCommandController] Error verifying discount auth code:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Records an HO decision (`APPROVE`, `COUNTER_OFFER`, or `REJECT`) on a price-exception ticket.
   * @param req - Express request with `params.id` and `body.action`, `approved_discount`, `counter_bundle_notes`
   * @param res - Express response object
   * @throws {400} When `action` is invalid
   * @throws {500} On service failure
   */
  async decideTicket(req: Request, res: Response) {
    try {
      const id = String(req.params.id);
      const { action, approved_discount, counter_bundle_notes } = req.body;

      if (!action || !['APPROVE', 'COUNTER_OFFER', 'REJECT'].includes(action)) {
        return res.status(400).json({
          success: false,
          error: 'action must be APPROVE, COUNTER_OFFER, or REJECT'
        });
      }

      const ticket = await salesCommandService.decideDiscountTicket(id, {
        action,
        approved_discount: approved_discount !== undefined ? Number(approved_discount) : undefined,
        counter_bundle_notes,
        reviewed_by_user_id: (req as any).user?.id || 'HO-COMMERCIAL-OPS'
      });

      res.json({
        success: true,
        message: `Ticket ${ticket.ticket_number} marked as ${ticket.status}`,
        data: ticket
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error deciding ticket:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Cancels a pending discount ticket and returns the linked walk-in session to `ENGAGED`.
   * @param req - Express request with `params.id` and optional `body.reason`
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async cancelTicket(req: Request, res: Response) {
    try {
      const id = String(req.params.id);
      const { reason } = req.body;
      const cancelledBy = (req as any).user?.name || (req as any).user?.id || 'STORE-ASSOCIATE';

      const ticket = await salesCommandService.cancelDiscountTicket(id, reason, cancelledBy);

      res.json({
        success: true,
        message: `Ticket ${ticket.ticket_number} cancelled and walk-in session returned to In Service`,
        data: ticket
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error cancelling ticket:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Lists active showroom walk-in sessions for live concession ticket linkage.
   * @param req - Express request with optional `query.branch_id`
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async getActiveWalkins(req: Request, res: Response) {
    try {
      const branchId = req.query.branch_id ? String(req.query.branch_id) : undefined;
      const walkins = await salesCommandService.getActiveWalkinSessions(branchId);
      res.json({
        success: true,
        count: walkins.length,
        data: walkins
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error fetching active walkins:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  // ==============================================================================
  // PHASE 17.5: SPIFF BOOSTER CAMPAIGNS & LEADERBOARD CONTROLLER METHODS
  // ==============================================================================

  /**
   * Lists all Flash Spiff Booster campaigns with computed status and remaining budget.
   * @param req - Express request
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async getSpiffs(req: Request, res: Response) {
    try {
      const campaigns = await salesCommandService.getSpiffCampaigns();
      res.json({
        success: true,
        count: campaigns.length,
        data: campaigns
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error fetching spiffs:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Launches a new Flash Spiff Booster campaign.
   * @param req - Express request carrying `CreateSpiffCampaignDTO`
   * @param res - Express response object
   * @throws {400} On validation or creation error
   */
  async createSpiff(req: Request, res: Response) {
    try {
      const created = await salesCommandService.createSpiffCampaign({
        ...req.body,
        created_by_ho_user_id: (req as any).user?.id || 'HO-COMMERCIAL-USER'
      });
      res.status(201).json({
        success: true,
        message: `Flash Spiff Booster "${created.campaign_title}" launched successfully`,
        data: created
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error creating spiff:', error);
      res.status(400).json({ success: false, error: error.message });
    }
  }

  /**
   * Updates an existing Flash Spiff Booster campaign by ID.
   * @param req - Express request with `params.id` and `UpdateSpiffCampaignDTO`
   * @param res - Express response object
   * @throws {400} On validation or update error
   */
  async updateSpiff(req: Request, res: Response) {
    try {
      const id = req.params.id as string;
      const updated = await salesCommandService.updateSpiffCampaign(id, req.body);
      res.json({
        success: true,
        message: `Flash Spiff Booster "${updated.campaign_title}" updated successfully`,
        data: updated
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error updating spiff:', error);
      res.status(400).json({ success: false, error: error.message });
    }
  }

  /**
   * Returns the individual specialist Spiff leaderboard and top velocity brand.
   * @param req - Express request with optional `query.campaign_id`
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async getSpiffLeaderboard(req: Request, res: Response) {
    try {
      const campaignId = req.query.campaign_id ? String(req.query.campaign_id) : undefined;
      const [leaderboard, topVelocityBrand] = await Promise.all([
        salesCommandService.getSpiffLeaderboard(campaignId),
        salesCommandService.getTopSpiffVelocityBrand(campaignId).catch(() => null)
      ]);
      res.json({
        success: true,
        count: leaderboard.length,
        top_velocity_brand: topVelocityBrand,
        data: leaderboard
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error fetching spiff leaderboard:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Returns the branch-level team Spiff leaderboard.
   * @param req - Express request with optional `query.campaign_id`
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async getBranchSpiffLeaderboard(req: Request, res: Response) {
    try {
      const campaignId = req.query.campaign_id ? String(req.query.campaign_id) : undefined;
      const leaderboard = await salesCommandService.getBranchSpiffLeaderboard(campaignId);
      res.json({
        success: true,
        count: leaderboard.length,
        data: leaderboard
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error fetching branch spiff leaderboard:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Syncs verified unprocessed Spiff accruals for a fiscal month to HR Payroll.
   * @param req - Express request with optional `body.fiscal_month`
   * @param res - Express response object
   * @throws {500} On payroll sync failure
   */
  async syncSpiffsToPayroll(req: Request, res: Response) {
    try {
      const fiscalMonth = (req.body.fiscal_month as string) || '2026-10';
      const result = await salesCommandService.syncSpiffsToPayroll(fiscalMonth);
      res.json({
        success: true,
        message: result.total_records > 0 
          ? `Successfully synchronized ₹${result.total_amount.toLocaleString()} in verified booster spiffs across ${result.employee_count} specialists to HR Payroll`
          : 'All earned spiffs are already synced to HR Payroll',
        data: result
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error syncing spiffs to payroll:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Lists active retail showroom branches from the organization service.
   * @param req - Express request
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async getBranches(req: Request, res: Response) {
    try {
      const branches = await salesCommandService.getBranches();
      res.json({
        success: true,
        count: branches.length,
        data: branches
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error fetching branches:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  // ==============================================================================
  // PHASE 17.6: UNIFIED FLEET BROADCAST BUNDLES & DUAL MONITOR
  // ==============================================================================

  /**
   * Lists unified Greeting + Kiosk broadcast bundles.
   * @param req - Express request
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async getBroadcastBundles(req: Request, res: Response) {
    try {
      const bundles = await salesCommandService.getBroadcastBundles();
      res.json({
        success: true,
        count: bundles.length,
        data: bundles
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error fetching broadcast bundles:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Creates and dispatches a unified broadcast bundle to targeted Greeting and Kiosk terminals.
   * @param req - Express request carrying `CreateBroadcastBundleDTO`
   * @param res - Express response object
   * @throws {400} On validation or dispatch error
   */
  async createBroadcastBundle(req: Request, res: Response) {
    try {
      const created = await salesCommandService.createBroadcastBundle({
        ...req.body,
        dispatched_by_ho_user_id: (req as any).user?.id || 'usr-ho-sales-director'
      });
      res.status(201).json({
        success: true,
        message: `Unified Broadcast Bundle "${created.bundle_name}" successfully dispatched to ${created.acknowledged_terminal_count} showroom terminals!`,
        data: created
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error creating broadcast bundle:', error);
      res.status(400).json({ success: false, error: error.message });
    }
  }

  /**
   * Returns the unified Greeting iPad + 4K Kiosk fleet health overview.
   * @param req - Express request
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async getUnifiedFleetOverview(req: Request, res: Response) {
    try {
      const overview = await salesCommandService.getUnifiedFleetOverview();
      res.json({
        success: true,
        data: overview
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error fetching unified fleet overview:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Refreshes the heartbeat timestamp of a Greeting or Kiosk terminal.
   * @param req - Express request with `params.terminalId` (or `body.terminal_id`) and `body.type`
   * @param res - Express response object
   * @throws {500} On service failure
   */
  async pingTerminal(req: Request, res: Response) {
    try {
      const terminalId = req.params.terminalId || req.body.terminal_id;
      const type = (req.body.type || 'GREETING') as 'GREETING' | 'KIOSK';
      const result = await salesCommandService.pingTerminal(terminalId, type);
      res.json({
        success: true,
        message: `Terminal ${terminalId} heartbeat refreshed`,
        data: result
      });
    } catch (error: any) {
      console.error('[SalesCommandController] Error pinging terminal:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }
}

export const salesCommandController = new SalesCommandController();
