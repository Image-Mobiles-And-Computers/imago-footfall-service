/**
 * @module AnalyticsController
 * @description Provides showroom footfall, conversion rate, lost-opportunity Pareto, SKU loss
 * drill-down, rule-based operational insights, cross-branch head-to-head comparison, sales
 * associate performance telemetry, and stage-duration bottleneck analytics.
 *
 * Key Exports:
 * - `getBranchLiveMetrics`
 * - `getExecutiveLossAnalytics`
 * - `getSkuLossDetails`
 * - `getBranchInsights`
 * - `getBranchComparison`
 * - `getSalesAssociatesPerformance`
 * - `getWalkoutReasonDrillDown`
 * - `getStageDurationAnalytics`
 *
 * DB Tables / Schemas Touched:
 * - `retail_walkin_sessions`, `retail_conversions`, `retail_lost_opportunities`,
 *   `retail_reason_taxonomies`, `retail_product_master`, `retail_session_timeline`
 *
 * Service Dependencies:
 * - `resolveBranchScope` for RBAC branch scoping
 * - `fetchOrgBranches`, `fetchOrgUsers`, `findBranchInList`, `extractAuthHeader` from `serviceClients`
 */
import { Request, Response } from 'express';
import { pool } from '../../config/db';
import { AuthRequest } from '../../middleware/auth';
import { resolveBranchScope, isGlobalUser } from '../../middleware/rbacScope';
import {
  extractAuthHeader,
  fetchOrgBranches,
  fetchOrgUsers,
  findBranchInList
} from '../../utils/serviceClients';

/**
 * Fetches today's (or specified `date`'s) live showroom metrics: walk-in counts, conversions,
 * lost opportunities, active floor count, average dwell time, revenue billed, unassisted
 * alerts (>= 5 min in `ENTERED`), and top-10 lost-reason Pareto breakdown.
 *
 * @param req - Authenticated request with optional `branch_id` and `date` (`YYYY-MM-DD`) query params
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` with live branch KPIs
 * @throws {500} On database query failure
 */
export const getBranchLiveMetrics = async (req: AuthRequest, res: Response) => {
  try {
    const { branch_id, date } = req.query;
    const { targetBranchId } = await resolveBranchScope(req, branch_id as string);

    const dateFilter = date ? String(date) : new Date().toISOString().slice(0, 10);

    let whereClause = 'WHERE DATE(s.entered_at) = ?';
    const params: any[] = [dateFilter];

    if (targetBranchId) {
      whereClause += ' AND s.branch_id = ?';
      params.push(targetBranchId);
    }

    // 1. Footfall & Conversion Summary
    const [summaryRows]: any = await pool.query(
      `SELECT 
         COUNT(*) as total_walkins,
         SUM(CASE WHEN s.status = 'CONVERTED' THEN 1 ELSE 0 END) as conversions,
         SUM(CASE WHEN s.status = 'LOST' THEN 1 ELSE 0 END) as lost_opportunities,
         SUM(CASE WHEN s.status IN ('ENTERED', 'ENGAGED', 'PENDING_SALES_COMMAND', 'CHECKOUT_INITIATED') THEN 1 ELSE 0 END) as active_on_floor,
         ROUND(AVG(CASE WHEN s.dwell_duration_seconds IS NOT NULL THEN s.dwell_duration_seconds / 60 ELSE NULL END), 1) as avg_dwell_minutes
       FROM retail_walkin_sessions s
       ${whereClause}`,
      params
    );

    const summary = summaryRows[0] || {
      total_walkins: 0,
      conversions: 0,
      lost_opportunities: 0,
      active_on_floor: 0,
      avg_dwell_minutes: 0
    };

    const totalWalkins = Number(summary.total_walkins) || 0;
    const conversions = Number(summary.conversions) || 0;
    const conversionRate = totalWalkins > 0 ? Number(((conversions / totalWalkins) * 100).toFixed(1)) : 0;

    // 2. Revenue Billed Today
    let revQuery = `
      SELECT COALESCE(SUM(invoice_amount), 0) as total_revenue
      FROM retail_conversions c
      WHERE DATE(c.converted_at) = ?
    `;
    const revParams: any[] = [dateFilter];
    if (targetBranchId && targetBranchId !== 'ALL') {
      revQuery += ' AND c.branch_id = ?';
      revParams.push(targetBranchId);
    }
    const [revRows]: any = await pool.query(revQuery, revParams);
    const totalRevenue = Number(revRows[0]?.total_revenue) || 0;

    // 3. Unassisted Customer Alerts Count (> 5 mins in ENTERED status right now)
    let unassistedQuery = `
      SELECT COUNT(*) as count
      FROM retail_walkin_sessions s
      WHERE s.status = 'ENTERED'
        AND TIMESTAMPDIFF(MINUTE, s.entered_at, NOW()) >= 5
    `;
    const unassistedParams: any[] = [];
    if (targetBranchId && targetBranchId !== 'ALL') {
      unassistedQuery += ' AND s.branch_id = ?';
      unassistedParams.push(targetBranchId);
    }
    const [unassistedRows]: any = await pool.query(unassistedQuery, unassistedParams);
    const unassistedAlerts = Number(unassistedRows[0]?.count) || 0;

    // 4. Lost Reason Pareto Breakdown Today
    let paretoQuery = `
      SELECT t.id as taxonomy_id, t.category, t.label, t.code, COUNT(l.id) as count
      FROM retail_lost_opportunities l
      JOIN retail_reason_taxonomies t ON l.taxonomy_id = t.id
      WHERE DATE(l.logged_at) = ?
    `;
    const paretoParams: any[] = [dateFilter];
    if (targetBranchId && targetBranchId !== 'ALL') {
      paretoQuery += ' AND l.branch_id = ?';
      paretoParams.push(targetBranchId);
    }
    paretoQuery += ' GROUP BY t.id, t.category, t.label, t.code ORDER BY count DESC LIMIT 10';
    const [paretoRows]: any = await pool.query(paretoQuery, paretoParams);

    res.json({
      success: true,
      data: {
        date: dateFilter,
        branch_id: targetBranchId || 'ALL',
        total_walkins: totalWalkins,
        conversions: conversions,
        lost_opportunities: Number(summary.lost_opportunities) || 0,
        active_on_floor: Number(summary.active_on_floor) || 0,
        conversion_rate_percentage: conversionRate,
        target_conversion_rate_percentage: 28.0, // Benchmark showroom target
        avg_dwell_minutes: Number(summary.avg_dwell_minutes) || 0,
        total_revenue: totalRevenue,
        unassisted_alerts_count: unassistedAlerts,
        loss_pareto: paretoRows
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch branch metrics', error: error.message });
  }
};

/**
 * Computes executive-level loss & conversion telemetry over a rolling `days` window (default 7):
 * cross-branch footfall/conversion/revenue heatmap, top-10 lost-revenue SKUs, root-cause category
 * Pareto, and actionable physical `STOCK_%` stockout alerts paired with central warehouse routing.
 *
 * @param req - Authenticated request with optional `branch_id` and `days` query params
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` containing heatmap, lost SKUs, Pareto, and stockout alerts
 * @throws {500} On database or org-service lookup failure
 */
export const getExecutiveLossAnalytics = async (req: AuthRequest, res: Response) => {
  try {
    const { branch_id, days = '7', startDate, endDate } = req.query;
    const daysNum = parseInt(days as string, 10) || 7;
    const startStr = typeof startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(startDate) ? startDate : null;
    const endStr = typeof endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(endDate) ? endDate : null;
    const hasDateRange = Boolean(startStr && endStr && startStr <= endStr);
    const dateCond = (col: string) => (hasDateRange ? `DATE(${col}) BETWEEN ? AND ?` : `${col} >= DATE_SUB(NOW(), INTERVAL ? DAY)`);
    const dateParams = (): any[] => (hasDateRange ? [startStr, endStr] : [daysNum]);
    const { targetBranchId, isGlobal, branchName: scopedBranchName } = await resolveBranchScope(req, branch_id as string);

    const authHeader = extractAuthHeader(req);
    const orgBranches = await fetchOrgBranches(authHeader);

    // 1. Cross-Branch Heatmap & Ranking (narrowed to branch if selected)
    const sessionWhere = targetBranchId ? 'AND s.branch_id = ?' : '';
    const sessionParams = targetBranchId ? [...dateParams(), targetBranchId] : [...dateParams()];
    const [branchAggRows]: any = await pool.query(
      `SELECT
         s.branch_id,
         COUNT(s.id) as footfall,
         SUM(CASE WHEN s.status = 'CONVERTED' THEN 1 ELSE 0 END) as conversions,
         COALESCE(SUM(c.invoice_amount), 0) as total_revenue
       FROM retail_walkin_sessions s
       LEFT JOIN retail_conversions c ON s.id = c.session_id
       WHERE ${dateCond('s.entered_at')} ${sessionWhere}
       GROUP BY s.branch_id`,
      sessionParams
    );
    const aggByBranch = new Map<string, any>(branchAggRows.map((r: any) => [String(r.branch_id), r]));
    const filteredOrgBranches = targetBranchId
      ? orgBranches.filter((b: any) => b.id === targetBranchId || b.code === targetBranchId)
      : orgBranches;
    /** Per-branch footfall, conversion, and revenue summary rows sorted by descending footfall. */
    const branchStats = filteredOrgBranches
      .map((b: any) => {
        const agg = aggByBranch.get(String(b.id)) || aggByBranch.get(String(b.code)) || {};
        const footfall = Number(agg.footfall) || 0;
        const conversions = Number(agg.conversions) || 0;
        const conversion_rate = footfall > 0 ? Number(((conversions / footfall) * 100).toFixed(1)) : 0;
        return {
          branch_id: b.id,
          branch_name: b.name,
          branch_code: b.code,
          city: b.city,
          footfall,
          conversions,
          conversion_rate,
          total_revenue: Number(agg.total_revenue) || 0
        };
      })
      .sort((a: any, b: any) => b.footfall - a.footfall);

    // 2. Lost Revenue Opportunity Calculator by SKU & Model (narrowed to branch if selected)
    let lostRevenueQuery = `
      SELECT 
         COALESCE(p.model_name, l.requested_sku, 'Unspecified SKU') as sku_name,
         COALESCE(p.brand_name, 'Generic') as brand_name,
         COALESCE(p.category_name, 'Smartphones') as category_name,
         COALESCE(p.msrp, AVG(l.quoted_price), AVG(l.customer_budget), 50000.00) as msrp,
         COUNT(l.id) as lost_count,
         ROUND(COUNT(l.id) * COALESCE(p.msrp, AVG(l.quoted_price), AVG(l.customer_budget), 50000.00), 2) as estimated_revenue_loss,
         SUM(CASE WHEN t.code LIKE 'STOCK_%' THEN 1 ELSE 0 END) as stockout_count,
         SUM(CASE WHEN t.code LIKE 'PRICE_%' THEN 1 ELSE 0 END) as price_loss_count
       FROM retail_lost_opportunities l
       LEFT JOIN retail_product_master p ON l.product_id = p.id
       JOIN retail_reason_taxonomies t ON l.taxonomy_id = t.id
       WHERE ${dateCond('l.logged_at')}
    `;
    const lostRevenueParams: any[] = [...dateParams()];
    if (targetBranchId) {
      lostRevenueQuery += ' AND l.branch_id = ?';
      lostRevenueParams.push(targetBranchId);
    }
    lostRevenueQuery += `
       GROUP BY sku_name, brand_name, category_name, p.msrp
       ORDER BY estimated_revenue_loss DESC
       LIMIT 10
    `;
    const [lostRevenueSKUs]: any = await pool.query(lostRevenueQuery, lostRevenueParams);

    // 3. Overall Lost Opportunity Root-Cause Distribution (narrowed to branch if selected)
    let paretoQuery = `
      SELECT 
         t.category,
         COUNT(l.id) as count,
         ROUND(COUNT(l.id) * 100.0 / NULLIF((SELECT COUNT(*) FROM retail_lost_opportunities WHERE ${dateCond('logged_at')} ${targetBranchId ? 'AND branch_id = ?' : ''}), 0), 1) as percentage
       FROM retail_lost_opportunities l
       JOIN retail_reason_taxonomies t ON l.taxonomy_id = t.id
       WHERE ${dateCond('l.logged_at')}
    `;
    const paretoParams: any[] = [...dateParams()];
    if (targetBranchId) {
      paretoParams.push(targetBranchId);
    }
    paretoParams.push(...dateParams());
    if (targetBranchId) {
      paretoQuery += ' AND l.branch_id = ?';
      paretoParams.push(targetBranchId);
    }
    paretoQuery += `
       GROUP BY t.category
       ORDER BY count DESC
    `;
    const [categoryPareto]: any = await pool.query(paretoQuery, paretoParams);

    // 4. Resolve Central Warehouse / DC from org branches
    /** Central warehouse or distribution center branch matched from org branches. */
    const whMatch = orgBranches.find(
      (b: any) =>
        String(b.code || '').toUpperCase().includes('WH') ||
        String(b.name || '').toLowerCase().includes('warehouse')
    );
    const warehouse = whMatch
      ? {
          id: whMatch.id,
          name: whMatch.name,
          code: whMatch.code,
          address: whMatch.address,
          city: whMatch.city,
          latitude: whMatch.latitude,
          longitude: whMatch.longitude
        }
      : {
          id: '3df88d10-ee71-496d-9934-e9a01963e290',
          name: 'Central Spares & Devices Warehouse',
          code: 'BR-WH-CENTRAL',
          address: 'Plot 48, EPIP Zone, Whitefield Industrial Area, Bengaluru, Karnataka 560066',
          city: 'Bengaluru',
          latitude: 12.9784,
          longitude: 77.7289
        };

    // 5. Stockout Alerts: Query actionable physical SKU stockouts with exact destination showroom
    let stockoutQuery = `
      SELECT 
         COALESCE(p.model_name, l.requested_sku) as sku_name,
         COALESCE(p.brand_name, 'Generic') as brand_name,
         COALESCE(p.category_name, 'Smartphones') as category_name,
         l.branch_id,
         COUNT(l.id) as stockout_count,
         ROUND(COUNT(l.id) * COALESCE(p.msrp, AVG(l.quoted_price), AVG(l.customer_budget), 50000.00), 2) as estimated_revenue_loss
       FROM retail_lost_opportunities l
       LEFT JOIN retail_product_master p ON l.product_id = p.id
       JOIN retail_reason_taxonomies t ON l.taxonomy_id = t.id
       WHERE t.code LIKE 'STOCK_%'
         AND ${dateCond('l.logged_at')}
    `;
    const stockoutQueryParams: any[] = [...dateParams()];
    if (targetBranchId) {
      stockoutQuery += ' AND l.branch_id = ?';
      stockoutQueryParams.push(targetBranchId);
    }
    stockoutQuery += `
       GROUP BY sku_name, brand_name, category_name, p.msrp, l.branch_id
       HAVING sku_name IS NOT NULL AND sku_name != 'Unspecified SKU' AND stockout_count >= 1
       ORDER BY estimated_revenue_loss DESC
       LIMIT 15
    `;
    const [rawStockoutRows]: any = await pool.query(stockoutQuery, stockoutQueryParams);
    /** Raw stockout aggregation rows enriched with destination showroom metadata. */
    const stockoutRows = rawStockoutRows.map((row: any) => {
      const br = findBranchInList(orgBranches, row.branch_id);
      return {
        ...row,
        branch_name: br?.name || 'Regional Showroom',
        branch_code: br?.code || 'SHOWROOM',
        branch_address: br?.address || 'Bengaluru',
        branch_city: br?.city || 'Bengaluru',
        branch_latitude: br?.latitude || null,
        branch_longitude: br?.longitude || null
      };
    });

    /** Actionable SKU stockout alert payloads pairing showroom demand with source warehouse coordinates. */
    const stockoutAlerts = stockoutRows.map((row: any) => ({
      sku_name: row.sku_name,
      brand_name: row.brand_name,
      category_name: row.category_name,
      stockout_count: Number(row.stockout_count),
      potential_loss: Number(row.estimated_revenue_loss),
      branch_id: row.branch_id,
      branch_name: row.branch_name,
      branch_code: row.branch_code,
      branch_address: row.branch_address,
      branch_city: row.branch_city,
      branch_latitude: row.branch_latitude ? Number(row.branch_latitude) : null,
      branch_longitude: row.branch_longitude ? Number(row.branch_longitude) : null,
      source_warehouse_id: warehouse.id,
      source_warehouse_name: warehouse.name,
      source_warehouse_code: warehouse.code,
      source_warehouse_address: warehouse.address,
      source_warehouse_latitude: warehouse.latitude ? Number(warehouse.latitude) : null,
      source_warehouse_longitude: warehouse.longitude ? Number(warehouse.longitude) : null,
      recommended_action: `Transfer ${Math.max(Number(row.stockout_count) * 2, 5)} units from ${warehouse.name} to ${row.branch_name}`,
      can_trigger_initiative: true
    }));

    let targetBranchName = 'All Showrooms Consolidated';
    if (targetBranchId) {
      if (scopedBranchName) {
        targetBranchName = scopedBranchName;
      } else if (branchStats.length > 0) {
        targetBranchName = branchStats[0].branch_name;
      } else {
        const br = findBranchInList(orgBranches, targetBranchId);
        if (br?.name) targetBranchName = br.name;
      }
    }

    res.json({
      success: true,
      data: {
        branch_id: targetBranchId || 'ALL',
        branch_name: targetBranchId ? targetBranchName : 'All Showrooms Consolidated',
        is_global_view: isGlobal,
        timeframe_days: daysNum,
        branch_heatmap: branchStats,
        lost_revenue_skus: lostRevenueSKUs,
        category_pareto: categoryPareto,
        stockout_alerts: stockoutAlerts
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch executive analytics', error: error.message });
  }
};

/**
 * Returns a detailed lost-opportunity drill-down for a specific SKU (`sku_name`), including
 * catalog metadata, individual lost-session incidents, per-branch loss breakdown, and reason
 * taxonomy Pareto over the requested `days` window.
 *
 * @param req - Authenticated request with required `sku_name` and optional `days`, `branch_id`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` with incident list, branch breakdown, and reason Pareto
 * @throws {400} When `sku_name` query parameter is missing
 * @throws {500} On database query failure
 */
export const getSkuLossDetails = async (req: AuthRequest, res: Response) => {
  try {
    const { sku_name, days = '7', branch_id } = req.query;
    const daysNum = parseInt(days as string, 10) || 7;
    const { targetBranchId } = await resolveBranchScope(req, branch_id as string);

    if (!sku_name) {
      return res.status(400).json({ success: false, message: 'sku_name query parameter is required' });
    }

    const skuStr = String(sku_name);

    // Fetch product catalog metadata if available
    const [productMetaRows]: any = await pool.query(
      `SELECT id, brand_name as brand, category_name as category, model_name, default_variant, msrp, is_active
       FROM retail_product_master
       WHERE model_name = ?
       LIMIT 1`,
      [skuStr]
    );
    const productMeta = productMetaRows[0] || null;

    // 1. Detailed breakdown of lost records for this SKU (including Unspecified SKU)
    const incidentsParams: any[] = [skuStr, skuStr, skuStr, daysNum];
    let incidentsBranchClause = '';
    if (targetBranchId) {
      incidentsBranchClause = 'AND (l.branch_id = ? OR s.branch_id = ?)';
      incidentsParams.push(targetBranchId, targetBranchId);
    }

    const orgBranches = await fetchOrgBranches(extractAuthHeader(req));
    const [rawIncidents]: any = await pool.query(
      `SELECT 
         l.id,
         l.logged_at,
         l.quoted_price,
         l.competitor_price,
         l.competitor_name,
         l.customer_budget,
         l.notes,
         t.code as reason_code,
         t.label as reason_label,
         t.category as reason_category,
         s.session_number,
         s.customer_name,
         s.customer_phone,
         COALESCE(s.branch_id, l.branch_id) as branch_id,
         TIMESTAMPDIFF(MINUTE, s.entered_at, s.exited_at) as dwell_minutes,
         COALESCE(l.logged_by_employee_name, s.assigned_employee_name, 'Showroom Associate') as logged_by_staff_name
       FROM retail_lost_opportunities l
       LEFT JOIN retail_product_master p ON l.product_id = p.id
       JOIN retail_reason_taxonomies t ON l.taxonomy_id = t.id
       LEFT JOIN retail_walkin_sessions s ON l.session_id = s.id
       WHERE ((p.model_name = ? OR l.requested_sku = ?) OR (? = 'Unspecified SKU' AND p.model_name IS NULL AND (l.requested_sku IS NULL OR l.requested_sku = '')))
         AND l.logged_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
         ${incidentsBranchClause}
       ORDER BY l.logged_at DESC`,
      incidentsParams
    );
    /** Lost-opportunity incident rows enriched with resolved branch name and code. */
    const incidents = rawIncidents.map((r: any) => {
      const br = findBranchInList(orgBranches, r.branch_id);
      return {
        ...r,
        branch_name: br?.name || null,
        branch_code: br?.code || null
      };
    });

    // 2. Breakdown by Showroom Branch
    const branchParams: any[] = [skuStr, skuStr, skuStr, daysNum];
    let branchClause = '';
    if (targetBranchId) {
      branchClause = 'AND (l.branch_id = ? OR s.branch_id = ?)';
      branchParams.push(targetBranchId, targetBranchId);
    }

    const [rawBranchBreakdown]: any = await pool.query(
      `SELECT 
         COALESCE(s.branch_id, l.branch_id) as branch_id,
         COUNT(l.id) as lost_count,
         SUM(CASE WHEN t.code LIKE 'STOCK_%' THEN 1 ELSE 0 END) as stockout_count,
         SUM(CASE WHEN t.code LIKE 'PRICE_%' THEN 1 ELSE 0 END) as price_loss_count
       FROM retail_lost_opportunities l
       LEFT JOIN retail_product_master p ON l.product_id = p.id
       JOIN retail_reason_taxonomies t ON l.taxonomy_id = t.id
       LEFT JOIN retail_walkin_sessions s ON l.session_id = s.id
       WHERE ((p.model_name = ? OR l.requested_sku = ?) OR (? = 'Unspecified SKU' AND p.model_name IS NULL AND (l.requested_sku IS NULL OR l.requested_sku = '')))
         AND l.logged_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
         ${branchClause}
       GROUP BY COALESCE(s.branch_id, l.branch_id)
       ORDER BY lost_count DESC`,
      branchParams
    );
    /** Per-branch breakdown of lost-opportunity counts, stockouts, and price losses. */
    const branchBreakdown = rawBranchBreakdown.map((r: any) => {
      const br = findBranchInList(orgBranches, r.branch_id);
      return {
        branch_name: br?.name || 'Flagship Showroom',
        lost_count: r.lost_count,
        stockout_count: r.stockout_count,
        price_loss_count: r.price_loss_count
      };
    });

    // 3. Reason Taxonomy Pareto for this model
    const paretoModelParams: any[] = [skuStr, skuStr, skuStr, daysNum];
    let paretoModelClause = '';
    if (targetBranchId) {
      paretoModelClause = 'AND l.branch_id = ?';
      paretoModelParams.push(targetBranchId);
    }

    const [reasonPareto]: any = await pool.query(
      `SELECT 
         t.code,
         t.label,
         t.category,
         COUNT(l.id) as count
       FROM retail_lost_opportunities l
       LEFT JOIN retail_product_master p ON l.product_id = p.id
       JOIN retail_reason_taxonomies t ON l.taxonomy_id = t.id
       WHERE ((p.model_name = ? OR l.requested_sku = ?) OR (? = 'Unspecified SKU' AND p.model_name IS NULL AND (l.requested_sku IS NULL OR l.requested_sku = '')))
         AND l.logged_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
         ${paretoModelClause}
       GROUP BY t.code, t.label, t.category
       ORDER BY count DESC`,
      paretoModelParams
    );

    // Calculate executive summary metrics
    const unitPrice = productMeta ? parseFloat(productMeta.msrp || 0) : 0;
    const estimatedLoss = unitPrice > 0 ? incidents.length * unitPrice : incidents.reduce((sum: number, inc: any) => sum + parseFloat(inc.quoted_price || 0), 0);
    /** Total dwell time in minutes across all recorded loss incidents for this SKU. */
    const dwellSum = incidents.reduce((sum: number, inc: any) => sum + (inc.dwell_minutes ? Number(inc.dwell_minutes) : 0), 0);
    const avgDwell = incidents.length > 0 ? Math.round(dwellSum / incidents.length) : 0;

    res.json({
      success: true,
      data: {
        sku_name: skuStr,
        product_meta: productMeta,
        total_incidents: incidents.length,
        estimated_loss_amount: estimatedLoss,
        avg_dwell_minutes: avgDwell,
        incidents,
        branch_breakdown: branchBreakdown,
        reason_pareto: reasonPareto
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch SKU loss details', error: error.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Branch Operational Insights (Strengths & Conversion Opportunity Areas)
// Every insight is derived from live walk-in / conversion / lost-opportunity data
// for the requested window and benchmarked against the network-wide baseline.
// ─────────────────────────────────────────────────────────────────────────────

const TARGET_CR = 28.0;
const FAST_GREET_SECONDS = 180; // 3-minute engagement SLA
const MIN_SAMPLE = 3;           // minimum records before an insight is considered meaningful

/** Single operational strength or conversion opportunity surfaced by the rule engine. */
type Insight = { key: string; text: string; metric: string; weight: number };

/** Coerce nullable SQL numeric values to finite numbers (default 0). */
const n = (v: any) => Number(v) || 0;
/** Compute percentage `(num / den) * 100`, guarding against division by zero. */
const pct = (num: number, den: number) => (den > 0 ? (num / den) * 100 : 0);
/** Format a 24-hour integer (`0..23`) into 12-hour `h:00 AM/PM` display string. */
const fmtHour = (h: number) => {
  const hh = ((h % 24) + 24) % 24;
  const suffix = hh >= 12 ? 'PM' : 'AM';
  const h12 = hh % 12 === 0 ? 12 : hh % 12;
  return `${h12}:00 ${suffix}`;
};
/** Format a numeric amount in Indian Rupee notation (`₹1,23,456`). */
const inr = (v: number) => `₹${Math.round(v).toLocaleString('en-IN')}`;

/**
 * Aggregates core walk-in session and conversion metrics for either a single branch or
 * the entire network over the trailing `daysNum` days.
 *
 * @param daysNum - Lookback window in days
 * @param branchId - Optional branch UUID/code; omit for network-wide baseline
 * @returns Aggregated footfall, conversion, greeting-SLA, repeat-visitor, and ticket metrics
 */
async function getCoreAggregates(daysNum: number, branchId?: string) {
  const branchClause = branchId ? ' AND s.branch_id = ?' : '';
  const params: any[] = branchId ? [daysNum, branchId] : [daysNum];

  const [rows]: any = await pool.query(
    `SELECT
       COUNT(s.id) AS footfall,
       SUM(s.status = 'CONVERTED') AS conversions,
       SUM(s.status = 'LOST') AS lost,
       SUM(s.engaged_at IS NOT NULL) AS engaged_count,
       AVG(CASE WHEN s.engaged_at IS NOT NULL THEN TIMESTAMPDIFF(SECOND, s.entered_at, s.engaged_at) END) AS avg_greet_seconds,
       SUM(s.engaged_at IS NOT NULL AND TIMESTAMPDIFF(SECOND, s.entered_at, s.engaged_at) <= ${FAST_GREET_SECONDS}) AS fast_greet_count,
       SUM(s.engaged_at IS NOT NULL AND TIMESTAMPDIFF(SECOND, s.entered_at, s.engaged_at) <= ${FAST_GREET_SECONDS} AND s.status = 'CONVERTED') AS fast_greet_conversions,
       SUM(s.engaged_at IS NOT NULL AND TIMESTAMPDIFF(SECOND, s.entered_at, s.engaged_at) > ${FAST_GREET_SECONDS}) AS slow_greet_count,
       SUM(s.engaged_at IS NOT NULL AND TIMESTAMPDIFF(SECOND, s.entered_at, s.engaged_at) > ${FAST_GREET_SECONDS} AND s.status = 'CONVERTED') AS slow_greet_conversions,
       SUM(s.customer_type IN ('RETURNING', 'VIP')) AS repeat_count,
       SUM(s.customer_type IN ('RETURNING', 'VIP') AND s.status = 'CONVERTED') AS repeat_conversions,
       AVG(s.dwell_duration_seconds) / 60 AS avg_dwell_minutes
     FROM retail_walkin_sessions s
     WHERE s.entered_at >= DATE_SUB(NOW(), INTERVAL ? DAY)${branchClause}`,
    params
  );

  const convClause = branchId ? ' AND c.branch_id = ?' : '';
  const [convRows]: any = await pool.query(
    `SELECT
       COUNT(c.id) AS invoices,
       COALESCE(SUM(c.invoice_amount), 0) AS revenue,
       COALESCE(AVG(c.invoice_amount), 0) AS avg_ticket,
       SUM(c.sold_skus IS NOT NULL AND JSON_CONTAINS(c.sold_skus, JSON_OBJECT('type', 'ADDON'))) AS addon_invoices,
       SUM(c.payment_method = 'FINANCE_EMI') AS emi_invoices
     FROM retail_conversions c
     WHERE c.converted_at >= DATE_SUB(NOW(), INTERVAL ? DAY)${convClause}`,
    params
  );

  const r = rows[0] || {};
  const c = convRows[0] || {};
  const footfall = n(r.footfall);
  const conversions = n(r.conversions);
  const invoices = n(c.invoices);

  return {
    footfall,
    conversions,
    lost: n(r.lost),
    conversion_rate: pct(conversions, footfall),
    engaged_count: n(r.engaged_count),
    avg_greet_minutes: r.avg_greet_seconds != null ? n(r.avg_greet_seconds) / 60 : null,
    fast_greet_pct: pct(n(r.fast_greet_count), n(r.engaged_count)),
    fast_greet_count: n(r.fast_greet_count),
    slow_greet_count: n(r.slow_greet_count),
    fast_greet_cr: pct(n(r.fast_greet_conversions), n(r.fast_greet_count)),
    slow_greet_cr: pct(n(r.slow_greet_conversions), n(r.slow_greet_count)),
    repeat_count: n(r.repeat_count),
    repeat_cr: pct(n(r.repeat_conversions), n(r.repeat_count)),
    avg_dwell_minutes: r.avg_dwell_minutes != null ? n(r.avg_dwell_minutes) : null,
    invoices,
    revenue: n(c.revenue),
    avg_ticket: n(c.avg_ticket),
    addon_attach_pct: pct(n(c.addon_invoices), invoices),
    emi_share_pct: pct(n(c.emi_invoices), invoices)
  };
}

/**
 * Generates data-driven showroom strengths and conversion opportunity areas by benchmarking
 * a branch's live walk-in, greeting SLA, hourly walkout profile, add-on attach, and ticket
 * metrics against the 28% target and network-wide averages.
 *
 * @param req - Authenticated request with `branch_id` and optional `days` (default 7)
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` with top 4 ranked `strengths` and `opportunities`
 * @throws {400} When `branch_id` cannot be resolved
 * @throws {500} On database query failure
 */
export const getBranchInsights = async (req: AuthRequest, res: Response) => {
  try {
    const { branch_id, days = '7' } = req.query;
    const daysNum = parseInt(days as string, 10) || 7;
    const { targetBranchId } = await resolveBranchScope(req, branch_id as string);
    const branchId = targetBranchId || (branch_id ? String(branch_id) : '');

    if (!branchId) {
      return res.status(400).json({ success: false, message: 'branch_id query parameter is required' });
    }

    const [branch, network] = await Promise.all([
      getCoreAggregates(daysNum, branchId),
      getCoreAggregates(daysNum)
    ]);

    // Hourly footfall / walkout profile (for peak-hour analysis)
    const [hourlyRows]: any = await pool.query(
      `SELECT HOUR(s.entered_at) AS hr,
              COUNT(*) AS footfall,
              SUM(s.status = 'CONVERTED') AS conversions,
              SUM(s.status = 'LOST') AS lost
       FROM retail_walkin_sessions s
       WHERE s.branch_id = ? AND s.entered_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
       GROUP BY HOUR(s.entered_at)
       ORDER BY hr`,
      [branchId, daysNum]
    );
    /** Hourly walk-in, conversion, and walkout counts for the branch. */
    const hourly = (hourlyRows as any[]).map(h => ({
      hour: n(h.hr), footfall: n(h.footfall), conversions: n(h.conversions), lost: n(h.lost)
    }));

    // Sliding 3-hour window with the most walkouts
    let peakWindow: { start: number; end: number; footfall: number; lost: number; walkout_rate: number } | null = null;
    for (const h of hourly) {
      /** Hourly buckets falling within the 3-hour sliding window starting at `h.hour`. */
      const win = hourly.filter(x => x.hour >= h.hour && x.hour < h.hour + 3);
      /** Total footfall across the 3-hour sliding window. */
      const ff = win.reduce((a, x) => a + x.footfall, 0);
      /** Total walkouts (`LOST` sessions) across the 3-hour sliding window. */
      const lost = win.reduce((a, x) => a + x.lost, 0);
      if (lost > 0 && (!peakWindow || lost > peakWindow.lost)) {
        peakWindow = { start: h.hour, end: h.hour + 3, footfall: ff, lost, walkout_rate: pct(lost, ff) };
      }
    }

    // Best converting hour (with meaningful sample)
    const bestHour = hourly
      .filter(h => h.footfall >= MIN_SAMPLE)
      .map(h => ({ ...h, cr: pct(h.conversions, h.footfall) }))
      .sort((a, b) => b.cr - a.cr)[0] || null;

    // Lost-reason Pareto for this branch
    const [reasonRows]: any = await pool.query(
      `SELECT t.code, t.label, t.category, COUNT(l.id) AS count
       FROM retail_lost_opportunities l
       JOIN retail_reason_taxonomies t ON l.taxonomy_id = t.id
       WHERE l.branch_id = ? AND l.logged_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
       GROUP BY t.code, t.label, t.category
       ORDER BY count DESC
       LIMIT 5`,
      [branchId, daysNum]
    );
    /** Sum of logged lost-opportunity counts across the top 5 reason categories. */
    const loggedLost = (reasonRows as any[]).reduce((a, r) => a + n(r.count), 0);
    const [loggedTotalRows]: any = await pool.query(
      `SELECT COUNT(*) AS cnt FROM retail_lost_opportunities l
       WHERE l.branch_id = ? AND l.logged_at >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
      [branchId, daysNum]
    );
    const totalLoggedLost = n(loggedTotalRows[0]?.cnt) || loggedLost;
    const unloggedWalkouts = Math.max(0, branch.lost - totalLoggedLost);

    // Most-cited competitor
    const [competitorRows]: any = await pool.query(
      `SELECT l.competitor_name, COUNT(*) AS count, AVG(l.quoted_price - l.competitor_price) AS avg_price_gap
       FROM retail_lost_opportunities l
       WHERE l.branch_id = ? AND l.logged_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
         AND l.competitor_name IS NOT NULL AND l.competitor_name <> ''
       GROUP BY l.competitor_name
       ORDER BY count DESC
       LIMIT 1`,
      [branchId, daysNum]
    );
    const topCompetitor = competitorRows[0] || null;

    // Most-lost SKU due to stockouts
    const [stockoutRows]: any = await pool.query(
      `SELECT COALESCE(p.model_name, l.requested_sku) AS sku_name, COUNT(*) AS count
       FROM retail_lost_opportunities l
       JOIN retail_reason_taxonomies t ON l.taxonomy_id = t.id
       LEFT JOIN retail_product_master p ON l.product_id = p.id
       WHERE l.branch_id = ? AND l.logged_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
         AND t.code LIKE 'STOCK_%'
       GROUP BY sku_name
       HAVING sku_name IS NOT NULL
       ORDER BY count DESC
       LIMIT 1`,
      [branchId, daysNum]
    );
    const topStockout = stockoutRows[0] || null;

    // Top floor associate
    const [associateRows]: any = await pool.query(
      `SELECT s.assigned_employee_name AS name,
              COUNT(*) AS handled,
              SUM(s.status = 'CONVERTED') AS conversions
       FROM retail_walkin_sessions s
       WHERE s.branch_id = ? AND s.entered_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
         AND s.assigned_employee_name IS NOT NULL
         AND s.assigned_employee_id IS NOT NULL AND s.assigned_employee_id <> ''
         AND s.assigned_employee_name NOT LIKE '%Desk%' AND s.assigned_employee_name NOT LIKE '%System%'
       GROUP BY s.assigned_employee_id, s.assigned_employee_name
       HAVING handled >= ?
       ORDER BY conversions DESC, handled DESC
       LIMIT 1`,
      [branchId, daysNum, MIN_SAMPLE]
    );
    const topAssociate = associateRows[0] || null;

    // ── Rule engine ────────────────────────────────────────────────────────
    const strengths: Insight[] = [];
    const opportunities: Insight[] = [];
    const hasFootfall = branch.footfall >= MIN_SAMPLE;

    if (hasFootfall) {
      const gap = branch.conversion_rate - TARGET_CR;
      if (gap >= 0) {
        strengths.push({
          key: 'cr_benchmark', weight: 100,
          metric: `${branch.conversion_rate.toFixed(1)}%`,
          text: `Floor conversion of ${branch.conversion_rate.toFixed(1)}% beats the ${TARGET_CR}% benchmark by ${gap.toFixed(1)} pts.`
        });
      } else {
        opportunities.push({
          key: 'cr_gap', weight: 100,
          metric: `-${Math.abs(gap).toFixed(1)} pts`,
          text: `Conversion is ${Math.abs(gap).toFixed(1)} pts below the ${TARGET_CR}% benchmark — ${branch.lost} of ${branch.footfall} walk-ins left without buying.`
        });
      }

      if (network.footfall > 0 && branch.conversion_rate > network.conversion_rate + 1) {
        strengths.push({
          key: 'cr_network', weight: 80,
          metric: `+${(branch.conversion_rate - network.conversion_rate).toFixed(1)} pts`,
          text: `Converts ${branch.conversion_rate.toFixed(1)}% of walk-ins vs the network average of ${network.conversion_rate.toFixed(1)}%.`
        });
      }
    }

    // Engagement speed
    if (branch.engaged_count >= MIN_SAMPLE && branch.avg_greet_minutes != null) {
      if (branch.avg_greet_minutes <= FAST_GREET_SECONDS / 60) {
        strengths.push({
          key: 'greet_speed', weight: 70,
          metric: `${branch.avg_greet_minutes.toFixed(1)} min`,
          text: `Associates engage walk-ins in ${branch.avg_greet_minutes.toFixed(1)} min on average; ${branch.fast_greet_pct.toFixed(0)}% are greeted within 3 minutes.`
        });
      } else {
        opportunities.push({
          key: 'greet_speed', weight: 75,
          metric: `${branch.avg_greet_minutes.toFixed(1)} min`,
          text: `Average time to engage a walk-in is ${branch.avg_greet_minutes.toFixed(1)} min — only ${branch.fast_greet_pct.toFixed(0)}% are greeted within the 3-minute SLA.`
        });
      }

      if (branch.fast_greet_count >= MIN_SAMPLE && branch.slow_greet_count >= MIN_SAMPLE && branch.fast_greet_cr > branch.slow_greet_cr) {
        opportunities.push({
          key: 'greet_impact', weight: 65,
          metric: `${branch.fast_greet_cr.toFixed(0)}% vs ${branch.slow_greet_cr.toFixed(0)}%`,
          text: `Walk-ins engaged within 3 min convert at ${branch.fast_greet_cr.toFixed(1)}% vs ${branch.slow_greet_cr.toFixed(1)}% when engaged later (${branch.slow_greet_count} slow engagements).`
        });
      }
    }

    // Peak walkout window
    if (peakWindow && peakWindow.lost >= 2) {
      opportunities.push({
        key: 'peak_window', weight: 90,
        metric: `${peakWindow.walkout_rate.toFixed(0)}% walkout`,
        text: `Walkouts peak between ${fmtHour(peakWindow.start)} – ${fmtHour(peakWindow.end)}: ${peakWindow.lost} of ${peakWindow.footfall} walk-ins lost (${peakWindow.walkout_rate.toFixed(0)}%).`
      });
    }

    if (bestHour && bestHour.cr > 0) {
      strengths.push({
        key: 'best_hour', weight: 40,
        metric: `${bestHour.cr.toFixed(0)}%`,
        text: `Strongest conversion window is ${fmtHour(bestHour.hour)} – ${fmtHour(bestHour.hour + 1)} at ${bestHour.cr.toFixed(0)}% (${bestHour.conversions}/${bestHour.footfall}).`
      });
    }

    // Root causes
    const topReason = (reasonRows as any[])[0];
    if (topReason && n(topReason.count) >= 2) {
      const share = pct(n(topReason.count), totalLoggedLost);
      opportunities.push({
        key: 'top_reason', weight: 85,
        metric: `${share.toFixed(0)}% of losses`,
        text: `"${topReason.label}" is the leading walkout reason — ${topReason.count} of ${totalLoggedLost} logged losses (${share.toFixed(0)}%).`
      });
    }

    if (topStockout && n(topStockout.count) >= 2) {
      opportunities.push({
        key: 'stockout_sku', weight: 80,
        metric: `${topStockout.count} lost`,
        text: `Stockouts of ${topStockout.sku_name} caused ${topStockout.count} walkouts — replenish or transfer inventory.`
      });
    }

    if (topCompetitor && n(topCompetitor.count) >= 2) {
      const gapVal = topCompetitor.avg_price_gap != null ? n(topCompetitor.avg_price_gap) : 0;
      opportunities.push({
        key: 'competitor', weight: 60,
        metric: `${topCompetitor.count} cases`,
        text: `${topCompetitor.competitor_name} was cited in ${topCompetitor.count} lost sales${gapVal > 0 ? `, undercutting quotes by ${inr(gapVal)} on average` : ''}.`
      });
    }

    if (branch.lost >= MIN_SAMPLE && unloggedWalkouts > 0) {
      const unloggedPct = pct(unloggedWalkouts, branch.lost);
      if (unloggedPct >= 20) {
        opportunities.push({
          key: 'unlogged', weight: 50,
          metric: `${unloggedWalkouts} untagged`,
          text: `${unloggedWalkouts} of ${branch.lost} walkouts (${unloggedPct.toFixed(0)}%) have no root cause logged — capture reasons to sharpen loss analytics.`
        });
      }
    } else if (branch.lost >= MIN_SAMPLE && unloggedWalkouts === 0) {
      strengths.push({
        key: 'logging_discipline', weight: 35,
        metric: '100%',
        text: `Every walkout in this window has a root cause logged — full loss-reason visibility.`
      });
    }

    // Commercial quality
    if (branch.invoices >= MIN_SAMPLE) {
      if (branch.addon_attach_pct >= Math.max(30, network.addon_attach_pct)) {
        strengths.push({
          key: 'addon_attach', weight: 65,
          metric: `${branch.addon_attach_pct.toFixed(0)}%`,
          text: `${branch.addon_attach_pct.toFixed(0)}% of invoices include warranty / protection add-ons (network: ${network.addon_attach_pct.toFixed(0)}%).`
        });
      } else {
        opportunities.push({
          key: 'addon_attach', weight: 55,
          metric: `${branch.addon_attach_pct.toFixed(0)}%`,
          text: `Add-on attach rate is ${branch.addon_attach_pct.toFixed(0)}% (network: ${network.addon_attach_pct.toFixed(0)}%) — push warranty and protection plans at checkout.`
        });
      }

      if (network.avg_ticket > 0) {
        const diff = pct(branch.avg_ticket - network.avg_ticket, network.avg_ticket);
        if (diff >= 5) {
          strengths.push({
            key: 'avg_ticket', weight: 60,
            metric: inr(branch.avg_ticket),
            text: `Average ticket of ${inr(branch.avg_ticket)} is ${diff.toFixed(0)}% above the network average (${inr(network.avg_ticket)}).`
          });
        } else if (diff <= -10) {
          opportunities.push({
            key: 'avg_ticket', weight: 45,
            metric: inr(branch.avg_ticket),
            text: `Average ticket of ${inr(branch.avg_ticket)} trails the network (${inr(network.avg_ticket)}) by ${Math.abs(diff).toFixed(0)}% — upsell higher variants.`
          });
        }
      }
    }

    if (branch.repeat_count >= MIN_SAMPLE && branch.repeat_cr > branch.conversion_rate) {
      strengths.push({
        key: 'repeat', weight: 45,
        metric: `${branch.repeat_cr.toFixed(0)}%`,
        text: `Returning & VIP customers convert at ${branch.repeat_cr.toFixed(0)}% (${branch.repeat_count} visits) — strong relationship selling.`
      });
    }

    if (topAssociate && n(topAssociate.conversions) > 0) {
      const aCr = pct(n(topAssociate.conversions), n(topAssociate.handled));
      strengths.push({
        key: 'top_associate', weight: 50,
        metric: `${topAssociate.conversions} sales`,
        text: `${topAssociate.name} leads the floor with ${topAssociate.conversions} conversions from ${topAssociate.handled} walk-ins (${aCr.toFixed(0)}%).`
      });
    }

    /**
     * Sorts insights by descending weight and returns the top 4 entries.
     *
     * @param list - Unsorted list of strength or opportunity insights
     * @returns Top 4 highest-weighted insights
     */
    const rank = (list: Insight[]) => list.sort((a, b) => b.weight - a.weight).slice(0, 4);

    res.json({
      success: true,
      data: {
        branch_id: branchId,
        timeframe_days: daysNum,
        target_conversion_rate: TARGET_CR,
        metrics: {
          branch,
          network,
          peak_walkout_window: peakWindow,
          best_hour: bestHour,
          hourly_profile: hourly,
          loss_reasons: reasonRows,
          unlogged_walkouts: unloggedWalkouts
        },
        strengths: rank(strengths),
        opportunities: rank(opportunities)
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to compute branch insights', error: error.message });
  }
};

// ==============================================================================
// Touchpoint E: Cross-Branch Head-to-Head & Benchmark Comparison (Executive)
// ==============================================================================
/**
 * Performs a head-to-head telemetry comparison between a primary branch and a secondary branch
 * (or `NETWORK_AVG`), computing conversion/revenue/ticket/greet-speed deltas and an executive
 * verdict (`OUTPERFORMING`, `NEEDS_WORK`, or `PARITY`). Store managers are RBAC-locked to
 * their own branch as primary.
 *
 * @param req - Authenticated request with `primary_branch_id`, `secondary_branch_id`, `days`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` with primary/secondary telemetry, variance, and verdict
 * @throws {403} When a non-global user requests a primary branch other than their own
 * @throws {500} On database or org-service failure
 */
export const getBranchComparison = async (req: AuthRequest, res: Response) => {
  try {
    const { primary_branch_id, secondary_branch_id = 'NETWORK_AVG', days = '7' } = req.query;
    const daysNum = parseInt(days as string, 10) || 7;
    const user = req.user;

    const isGlobal = user?.roles?.includes('SUPER_ADMIN') || 
                     user?.permissions?.includes('retail:branch_comparison:global');

    let primaryId = primary_branch_id as string | undefined;

    // RBAC: Store managers can only select their own branch as Primary
    if (!isGlobal) {
      const userBranchId = user?.branch_id;
      if (!userBranchId) {
        return res.status(403).json({ success: false, message: 'Forbidden: No branch assigned to your account.' });
      }
      if (primaryId && primaryId !== userBranchId) {
        return res.status(403).json({ 
          success: false, 
          message: 'Forbidden: Store managers are restricted to comparing their assigned branch against benchmarks.' 
        });
      }
      primaryId = userBranchId;
    }

    const orgBranches = await fetchOrgBranches(extractAuthHeader(req));
    if (!primaryId) {
      primaryId = orgBranches[0]?.id;
    }

    const resolvedPrimaryId: string = primaryId || 'NETWORK_AVG';
    const secondaryId = (secondary_branch_id as string) || 'NETWORK_AVG';

    // Helper to calculate telemetry
    /**
     * Computes footfall, conversion, revenue, ticket, and greet-speed telemetry for a branch or `NETWORK_AVG`.
     *
     * @param bId - Branch UUID/code or `'NETWORK_AVG'`
     * @returns Telemetry summary and branch metadata
     */
    const computeTelemetry = async (bId: string) => {
      const isNet = bId === 'NETWORK_AVG';
      let bMeta: any = { id: 'NETWORK_AVG', name: 'Enterprise Network Average', code: 'NETWORK', city: 'All Locations' };

      if (!isNet) {
        const matchedBranch = findBranchInList(orgBranches, bId);
        if (matchedBranch) {
          bMeta = {
            id: matchedBranch.id,
            name: matchedBranch.name,
            code: matchedBranch.code,
            city: matchedBranch.city
          };
        }
      }

      const whereClause = isNet ? '' : 'AND s.branch_id = ?';
      const qParams = isNet ? [daysNum] : [daysNum, bId];

      const [sRows]: any = await pool.query(
        `SELECT 
           COUNT(s.id) as footfall,
           SUM(CASE WHEN s.status = 'CONVERTED' THEN 1 ELSE 0 END) as conversions,
           SUM(CASE WHEN s.status = 'LOST' THEN 1 ELSE 0 END) as lost_count,
           ROUND(AVG(CASE WHEN s.dwell_duration_seconds IS NOT NULL THEN s.dwell_duration_seconds / 60 ELSE NULL END), 1) as avg_dwell_minutes,
           ROUND(AVG(CASE WHEN s.engaged_at IS NOT NULL THEN TIMESTAMPDIFF(SECOND, s.entered_at, s.engaged_at) / 60 ELSE NULL END), 1) as avg_greet_minutes,
           ROUND(
             CASE WHEN COUNT(CASE WHEN s.engaged_at IS NOT NULL THEN 1 ELSE NULL END) > 0
             THEN (SUM(CASE WHEN s.engaged_at IS NOT NULL AND TIMESTAMPDIFF(SECOND, s.entered_at, s.engaged_at) <= 180 THEN 1 ELSE 0 END) / COUNT(CASE WHEN s.engaged_at IS NOT NULL THEN 1 ELSE NULL END)) * 100
             ELSE 0 END, 1
           ) as fast_greet_pct
         FROM retail_walkin_sessions s
         WHERE s.entered_at >= DATE_SUB(NOW(), INTERVAL ? DAY) ${whereClause}`,
        qParams
      );

      const summary = sRows[0] || {};
      const footfall = Number(summary.footfall) || 0;
      const conversions = Number(summary.conversions) || 0;
      const lostCount = Number(summary.lost_count) || 0;
      const conversionRate = footfall > 0 ? Number(((conversions / footfall) * 100).toFixed(1)) : 0;
      const avgGreetMinutes = summary.avg_greet_minutes != null ? Number(summary.avg_greet_minutes) : null;
      const fastGreetPct = Number(summary.fast_greet_pct) || 0;
      const avgDwellMinutes = Number(summary.avg_dwell_minutes) || 0;

      const revWhere = isNet ? '' : 'AND c.branch_id = ?';
      const revParams = isNet ? [daysNum] : [daysNum, bId];
      const [rRows]: any = await pool.query(
        `SELECT COALESCE(SUM(c.invoice_amount), 0) as total_revenue
         FROM retail_conversions c
         WHERE c.converted_at >= DATE_SUB(NOW(), INTERVAL ? DAY) ${revWhere}`,
        revParams
      );
      const totalRevenue = Number(rRows[0]?.total_revenue) || 0;
      const avgTicket = conversions > 0 ? Math.round(totalRevenue / conversions) : 0;

      const lossWhere = isNet ? '' : 'AND l.branch_id = ?';
      const lossParams = isNet ? [daysNum] : [daysNum, bId];
      const [lRows]: any = await pool.query(
        `SELECT 
           COALESCE(t.category, 'OTHER') as category,
           COALESCE(t.label, 'Other') as label,
           COUNT(l.id) as count
         FROM retail_lost_opportunities l
         LEFT JOIN retail_reason_taxonomies t ON l.taxonomy_id = t.id
         WHERE l.logged_at >= DATE_SUB(NOW(), INTERVAL ? DAY) ${lossWhere}
         GROUP BY category, label
         ORDER BY count DESC
         LIMIT 6`,
        lossParams
      );

      return {
        branch_id: bMeta.id,
        branch_name: bMeta.name,
        branch_code: bMeta.code,
        city: bMeta.city,
        metrics: {
          footfall,
          conversions,
          lost_count: lostCount,
          conversion_rate: conversionRate,
          total_revenue: totalRevenue,
          avg_ticket: avgTicket,
          avg_dwell_minutes: avgDwellMinutes,
          avg_greet_minutes: avgGreetMinutes,
          fast_greet_pct: fastGreetPct
        },
        loss_reasons: lRows
      };
    };

    const [primary, secondary] = await Promise.all([
      computeTelemetry(resolvedPrimaryId),
      computeTelemetry(secondaryId)
    ]);

    // Calculate Variance
    const crDelta = Number((primary.metrics.conversion_rate - secondary.metrics.conversion_rate).toFixed(1));
    const revDelta = primary.metrics.total_revenue - secondary.metrics.total_revenue;
    const ticketDelta = primary.metrics.avg_ticket - secondary.metrics.avg_ticket;
    const greetDelta = (primary.metrics.avg_greet_minutes !== null && secondary.metrics.avg_greet_minutes !== null)
      ? Number((primary.metrics.avg_greet_minutes - secondary.metrics.avg_greet_minutes).toFixed(1))
      : 0;

    let verdictStatus = 'PARITY';
    let verdictSummary = '';
    let recommendation = '';

    if (crDelta >= 3.0) {
      verdictStatus = 'OUTPERFORMING';
      verdictSummary = `${primary.branch_name} converts at ${primary.metrics.conversion_rate}%, outperforming by +${crDelta}% points.`;
      recommendation = `Replicate ${primary.branch_name}'s floor engagement strategy and product placement across other showrooms.`;
    } else if (crDelta <= -3.0) {
      verdictStatus = 'NEEDS_WORK';
      verdictSummary = `${primary.branch_name} lags with a ${primary.metrics.conversion_rate}% conversion rate (${Math.abs(crDelta)}% points below).`;
      if (greetDelta > 1.5) {
        recommendation = `Customer greeting delays (+${greetDelta}m) correlate with high walkout rates. Enforce the 3-minute greeting rule.`;
      } else {
        recommendation = `Review product inventory availability and price negotiation flexibility to reduce unclosed walkouts.`;
      }
    } else {
      verdictStatus = 'PARITY';
      verdictSummary = `${primary.branch_name} performs in close parity with comparison showroom (${crDelta > 0 ? `+${crDelta}` : crDelta}% delta).`;
      recommendation = `Focus on incremental upsell opportunities and extended warranty/protection attach rates.`;
    }

    res.json({
      success: true,
      data: {
        timeframe_days: daysNum,
        primary,
        secondary,
        variance: {
          conversion_rate_delta: crDelta,
          revenue_delta: revDelta,
          avg_ticket_delta: ticketDelta,
          greet_speed_delta: greetDelta,
          lost_delta: primary.metrics.lost_count - secondary.metrics.lost_count
        },
        verdict: {
          status: verdictStatus,
          summary: verdictSummary,
          recommendation
        }
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to compute showroom comparison', error: error.message });
  }
};

// ==============================================================================
// Touchpoint F: Store Sales Team Performance & Rep Telemetry (Store Manager)
// ==============================================================================
/**
 * Returns per-associate floor performance telemetry (walk-ins handled, conversions, conversion rate,
 * revenue, average ticket, greeting speed, top loss reason, and coaching/recognition tags) for a
 * branch over the trailing `days` window.
 *
 * @param req - Authenticated request with optional `branch_id` and `days` (default 7)
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` with branch metadata, store benchmark, and associate list
 * @throws {403} When a non-global user attempts to view another branch's staff
 * @throws {500} On database or org-service failure
 */
export const getSalesAssociatesPerformance = async (req: AuthRequest, res: Response) => {
  try {
    const { branch_id, days = '7' } = req.query;
    const daysNum = parseInt(days as string, 10) || 7;
    const user = req.user;

    const isGlobal = user?.roles?.includes('SUPER_ADMIN') || 
                     user?.permissions?.includes('retail:staff_performance:all_branches');

    let targetBranchId = branch_id as string | undefined;

    // RBAC: If not global, strictly lock to user's assigned branch
    if (!isGlobal) {
      const userBranchId = user?.branch_id;
      if (!userBranchId) {
        return res.status(403).json({ success: false, message: 'Forbidden: No branch assigned to your account.' });
      }
      if (targetBranchId && targetBranchId !== 'ALL' && targetBranchId !== userBranchId) {
        return res.status(403).json({ 
          success: false, 
          message: 'Forbidden: You are only authorized to inspect sales staff within your assigned branch.' 
        });
      }
      targetBranchId = userBranchId;
    }

    const authHeader = extractAuthHeader(req);
    const [orgBranches, orgUsers] = await Promise.all([
      fetchOrgBranches(authHeader),
      fetchOrgUsers(authHeader)
    ]);

    // Default to first active branch if still undefined or 'ALL'
    if (!targetBranchId || targetBranchId === 'ALL') {
      targetBranchId = orgBranches[0]?.id;
    }

    // Fetch branch info
    const matchedBranchInfo = findBranchInList(orgBranches, targetBranchId);
    const branchMeta = matchedBranchInfo
      ? { id: matchedBranchInfo.id, name: matchedBranchInfo.name, code: matchedBranchInfo.code, city: matchedBranchInfo.city }
      : { id: targetBranchId, name: 'Showroom', code: '', city: '' };

    // Query session telemetry per associate for this branch
    const [sessionAggRows]: any = await pool.query(
      `SELECT 
         s.assigned_employee_id as employee_id,
         COUNT(s.id) as handled_walkins,
         SUM(CASE WHEN s.status = 'CONVERTED' THEN 1 ELSE 0 END) as conversions,
         SUM(CASE WHEN s.status = 'LOST' THEN 1 ELSE 0 END) as lost_count,
         COALESCE(SUM(c.invoice_amount), 0) as total_revenue,
         ROUND(AVG(CASE WHEN s.engaged_at IS NOT NULL THEN TIMESTAMPDIFF(SECOND, s.entered_at, s.engaged_at) / 60 ELSE NULL END), 1) as avg_greet_minutes,
         ROUND(
           CASE WHEN COUNT(CASE WHEN s.engaged_at IS NOT NULL THEN 1 ELSE NULL END) > 0
           THEN (SUM(CASE WHEN s.engaged_at IS NOT NULL AND TIMESTAMPDIFF(SECOND, s.entered_at, s.engaged_at) <= 180 THEN 1 ELSE 0 END) / COUNT(CASE WHEN s.engaged_at IS NOT NULL THEN 1 ELSE NULL END)) * 100
           ELSE 0 END, 1
         ) as fast_greet_pct
       FROM retail_walkin_sessions s
       LEFT JOIN retail_conversions c ON s.id = c.session_id
       WHERE s.branch_id = ?
         AND s.entered_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
         AND s.assigned_employee_id IS NOT NULL
       GROUP BY s.assigned_employee_id`,
      [targetBranchId, daysNum]
    );
    const aggByEmp = new Map<string, any>(sessionAggRows.map((r: any) => [String(r.employee_id), r]));
    /** Active sales-related users belonging to the target branch. */
    const branchSalesUsers = orgUsers.filter(
      (u: any) =>
        u.branch_id === targetBranchId &&
        (u.is_active === 1 || u.is_active === true) &&
        (!u.designation_title || String(u.designation_title).toLowerCase().includes('sales') || aggByEmp.has(String(u.id)))
    );

    /** Per-associate walk-in, conversion, revenue, and greeting SLA metrics sorted by conversions. */
    const associateRows = branchSalesUsers
      .map((u: any) => {
        const agg = aggByEmp.get(String(u.id)) || {};
        const handled = Number(agg.handled_walkins) || 0;
        const conversions = Number(agg.conversions) || 0;
        const totalRevenue = Number(agg.total_revenue) || 0;
        return {
          employee_id: u.id,
          employee_name: u.full_name,
          employee_code: u.employee_code,
          department_name: u.designation_title || 'Sales',
          handled_walkins: handled,
          conversions,
          lost_count: Number(agg.lost_count) || 0,
          conversion_rate: handled > 0 ? Number(((conversions / handled) * 100).toFixed(1)) : 0,
          total_revenue: totalRevenue,
          avg_ticket: conversions > 0 ? Math.round(totalRevenue / conversions) : 0,
          avg_greet_minutes: agg.avg_greet_minutes !== null && agg.avg_greet_minutes !== undefined ? Number(agg.avg_greet_minutes) : null,
          fast_greet_pct: Number(agg.fast_greet_pct) || 0
        };
      })
      .sort((a: any, b: any) =>
        b.conversions - a.conversions ||
        b.conversion_rate - a.conversion_rate ||
        String(a.employee_name || '').localeCompare(String(b.employee_name || ''))
      );

    // Compute store benchmark
    /** Total walk-in sessions handled across all branch sales associates. */
    const totalHandled = associateRows.reduce((a: number, r: any) => a + Number(r.handled_walkins), 0);
    /** Total converted sessions across all branch sales associates. */
    const totalConv = associateRows.reduce((a: number, r: any) => a + Number(r.conversions), 0);
    /** Total revenue generated across all branch sales associates. */
    const totalRev = associateRows.reduce((a: number, r: any) => a + Number(r.total_revenue), 0);
    const storeBenchmark = {
      conversion_rate: totalHandled > 0 ? Number(((totalConv / totalHandled) * 100).toFixed(1)) : 28.0,
      avg_ticket: totalConv > 0 ? Math.round(totalRev / totalConv) : 0,
      total_handled: totalHandled,
      total_revenue: totalRev
    };

    // Enrich each associate with tags & top loss reason
    const associates = await Promise.all(associateRows.map(async (rep: any) => {
      const cr = Number(rep.conversion_rate || 0);
      const greet = rep.avg_greet_minutes != null ? Number(rep.avg_greet_minutes) : null;
      const tags: { type: string; label: string; tone: string }[] = [];

      if (cr >= 35) {
        tags.push({ type: 'STAR_CLOSER', label: 'Star Closer', tone: 'emerald' });
      } else if (cr >= 25) {
        tags.push({ type: 'CONSISTENT', label: 'Consistent Performer', tone: 'blue' });
      } else if (Number(rep.handled_walkins) >= 2 && cr < 20) {
        tags.push({ type: 'NEEDS_COACHING', label: 'Coaching: Closing Rate', tone: 'amber' });
      }

      if (greet !== null && greet <= 2.0) {
        tags.push({ type: 'FAST_GREETER', label: `Fast Greet (${greet}m)`, tone: 'emerald' });
      } else if (greet !== null && greet > 4.0) {
        tags.push({ type: 'SLOW_GREETER', label: `Coaching: Greet Speed (${greet}m)`, tone: 'amber' });
      }

      // Top loss reason for this associate
      let topLoss = 'NONE';
      if (rep.employee_id) {
        const [lRows]: any = await pool.query(
          `SELECT t.label, COUNT(*) as count 
           FROM retail_lost_opportunities l
           JOIN retail_reason_taxonomies t ON l.taxonomy_id = t.id
           JOIN retail_walkin_sessions s ON l.session_id = s.id
           WHERE s.assigned_employee_id = ? AND l.logged_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
           GROUP BY t.label ORDER BY count DESC LIMIT 1`,
          [rep.employee_id, daysNum]
        );
        if (lRows.length > 0) topLoss = lRows[0].label;
      }

      return {
        ...rep,
        conversion_rate: cr,
        total_revenue: Number(rep.total_revenue || 0),
        avg_ticket: Number(rep.avg_ticket || 0),
        top_loss_reason: topLoss,
        tags
      };
    }));

    res.json({
      success: true,
      data: {
        branch: branchMeta,
        timeframe_days: daysNum,
        store_benchmark: storeBenchmark,
        associates
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch sales associates telemetry', error: error.message });
  }
};

/**
 * Drills down into individual lost-opportunity sessions matching a walkout reason (`taxonomy_id`,
 * `code`, or `reason_label`), enriched with branch metadata and estimated opportunity value.
 *
 * @param req - Authenticated request with one of `code`, `reason_label`, or `taxonomy_id`, plus optional `branch_id`, `date`, `days`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` with matching lost-opportunity sessions (limit 100)
 * @throws {400} When none of `code`, `reason_label`, or `taxonomy_id` is provided
 * @throws {500} On database query failure
 */
export const getWalkoutReasonDrillDown = async (req: AuthRequest, res: Response) => {
  try {
    const { code, reason_label, taxonomy_id, branch_id, date, days } = req.query;

    if (!code && !reason_label && !taxonomy_id) {
      return res.status(400).json({ success: false, message: 'code, taxonomy_id, or reason_label is required' });
    }

    let query = `
      SELECT 
        l.id as loss_id,
        l.session_id,
        l.branch_id,
        l.taxonomy_id,
        l.product_id,
        COALESCE(l.requested_sku, p.model_name, s.primary_category_name, 'General Inquiry') as requested_sku,
        l.customer_budget,
        l.quoted_price,
        l.competitor_name,
        l.competitor_price,
        l.notes,
        COALESCE(l.logged_by_employee_name, s.assigned_employee_name, 'Showroom Associate') as logged_by_staff_name,
        l.logged_at,
        t.label as reason_label,
        t.category as reason_category,
        t.code as reason_code,
        s.session_number,
        s.customer_name,
        s.customer_phone,
        COALESCE(ROUND(s.dwell_duration_seconds / 60), TIMESTAMPDIFF(MINUTE, s.entered_at, COALESCE(s.exited_at, l.logged_at)), 0) as dwell_minutes,
        s.entered_at,
        s.exited_at,
        s.primary_category_name,
        s.assigned_employee_name,
        s.branch_id as session_branch_id
      FROM retail_lost_opportunities l
      JOIN retail_reason_taxonomies t ON l.taxonomy_id = t.id
      LEFT JOIN retail_walkin_sessions s ON l.session_id = s.id
      LEFT JOIN retail_product_master p ON l.product_id = p.id
      WHERE 1=1
    `;
    const params: any[] = [];

    if (taxonomy_id) {
      query += ' AND t.id = ?';
      params.push(taxonomy_id);
    } else if (code) {
      query += ' AND t.code = ?';
      params.push(code);
    } else if (reason_label) {
      query += ' AND t.label = ?';
      params.push(reason_label);
    }

    const { targetBranchId } = await resolveBranchScope(req, branch_id as string);
    if (targetBranchId) {
      query += ' AND (l.branch_id = ? OR s.branch_id = ?)';
      params.push(targetBranchId, targetBranchId);
    }

    if (date) {
      query += ' AND DATE(l.logged_at) = ?';
      params.push(date);
    } else if (days) {
      const daysNum = parseInt(days as string, 10) || 7;
      query += ' AND l.logged_at >= DATE_SUB(NOW(), INTERVAL ? DAY)';
      params.push(daysNum);
    }

    query += ' ORDER BY l.logged_at DESC LIMIT 100';

    const [[rawRows], orgBranches]: any = await Promise.all([
      pool.query(query, params),
      fetchOrgBranches(extractAuthHeader(req))
    ]);
    /** Lost-opportunity drill-down rows enriched with resolved branch names and codes. */
    const rows = rawRows.map((r: any) => {
      const br = findBranchInList(orgBranches, r.branch_id) || findBranchInList(orgBranches, r.session_branch_id);
      return {
        ...r,
        branch_name: br?.name || null,
        branch_code: br?.code || null
      };
    });

    const totalLost = rows.length;
    /** Aggregate estimated opportunity value across all matching lost-opportunity sessions. */
    const totalBudget = rows.reduce((acc: number, r: any) => acc + (Number(r.customer_budget) || Number(r.quoted_price) || 0), 0);

    res.json({
      success: true,
      data: {
        reason_label: rows[0]?.reason_label || reason_label || '',
        reason_category: rows[0]?.reason_category || '',
        reason_code: rows[0]?.reason_code || code || '',
        total_lost: totalLost,
        estimated_opportunity_value: totalBudget,
        sessions: rows
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to fetch walkout reason details', error: error.message });
  }
};

/**
 * GET /api/footfall/analytics/stage-durations
 * Computes elapsed time in-between every walk-in status / milestone by branch, aggregates
 * transition percentiles (avg, median, p90, min, max) from `retail_session_timeline`,
 * identifies the primary bottleneck stage, and returns slowest SLA outlier sessions.
 *
 * @param req - Authenticated request with optional `branch_id`, `days` (default 30 or `ALL`), `outcome` (`ALL`|`CONVERTED`|`LOST`|`ACTIVE`)
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` with `summary`, `byBranch`, `transitions`, and `outliers`
 * @throws {500} On database query failure
 */
export const getStageDurationAnalytics = async (req: AuthRequest, res: Response) => {
  try {
    const { branch_id, days = '30', outcome = 'ALL' } = req.query;
    const { targetBranchId } = await resolveBranchScope(req, branch_id as string);

    const conditions: string[] = ['1=1'];
    const params: any[] = [];

    if (targetBranchId && targetBranchId !== 'ALL') {
      conditions.push('(s.branch_id = ? OR b.id = ? OR b.code = ?)');
      params.push(targetBranchId, targetBranchId, targetBranchId);
    }

    if (days && String(days).toUpperCase() !== 'ALL') {
      const daysNum = Math.max(1, parseInt(String(days), 10) || 30);
      conditions.push('s.entered_at >= DATE_SUB(NOW(), INTERVAL ? DAY)');
      params.push(daysNum);
    }

    const cleanOutcome = String(outcome || 'ALL').toUpperCase();
    if (cleanOutcome === 'CONVERTED') {
      conditions.push("s.status = 'CONVERTED'");
    } else if (cleanOutcome === 'LOST') {
      conditions.push("s.status = 'LOST'");
    } else if (cleanOutcome === 'ACTIVE') {
      conditions.push("s.status IN ('ENTERED', 'ENGAGED', 'PENDING_SALES_COMMAND', 'CHECKOUT_INITIATED')");
    }

    const whereSql = conditions.join(' AND ');

    const orgBranches = await fetchOrgBranches(extractAuthHeader(req));
    const [rawSessionRows]: any = await pool.query(
      `SELECT
         s.id,
         s.session_number,
         s.customer_name,
         s.assigned_employee_name,
         s.status,
         s.entered_at,
         s.engaged_at,
         s.accepted_at,
         s.checkout_initiated_at,
         s.exited_at,
         s.branch_id,
         CASE WHEN s.entered_at IS NOT NULL AND s.engaged_at IS NOT NULL AND s.engaged_at >= s.entered_at
              THEN TIMESTAMPDIFF(SECOND, s.entered_at, s.engaged_at) ELSE NULL END as entry_to_assign_sec,
         CASE WHEN s.engaged_at IS NOT NULL AND s.accepted_at IS NOT NULL AND s.accepted_at >= s.engaged_at
              THEN TIMESTAMPDIFF(SECOND, s.engaged_at, s.accepted_at) ELSE NULL END as assign_to_accept_sec,
         CASE WHEN COALESCE(s.accepted_at, s.engaged_at) IS NOT NULL
               AND COALESCE(s.checkout_initiated_at, s.exited_at) IS NOT NULL
               AND COALESCE(s.checkout_initiated_at, s.exited_at) >= COALESCE(s.accepted_at, s.engaged_at)
              THEN TIMESTAMPDIFF(SECOND, COALESCE(s.accepted_at, s.engaged_at), COALESCE(s.checkout_initiated_at, s.exited_at))
              ELSE NULL END as consult_sec,
         CASE WHEN s.checkout_initiated_at IS NOT NULL
               AND COALESCE(s.exited_at, CASE WHEN s.status = 'CONVERTED' THEN s.updated_at ELSE NULL END) IS NOT NULL
               AND COALESCE(s.exited_at, s.updated_at) >= s.checkout_initiated_at
              THEN TIMESTAMPDIFF(SECOND, s.checkout_initiated_at, COALESCE(s.exited_at, s.updated_at))
              ELSE NULL END as checkout_sec,
         COALESCE(
           NULLIF(s.dwell_duration_seconds, 0),
           TIMESTAMPDIFF(SECOND, s.entered_at, COALESCE(s.exited_at, NOW()))
         ) as total_sec
       FROM retail_walkin_sessions s
       WHERE ${whereSql}
       ORDER BY s.entered_at DESC`,
      params
    );
    /** Walk-in session stage duration rows enriched with resolved branch code, name, and city. */
    const sessionRows = rawSessionRows.map((r: any) => {
      const br = findBranchInList(orgBranches, r.branch_id);
      return {
        ...r,
        branch_id: br?.id || r.branch_id,
        branch_code: br?.code || r.branch_id,
        branch_name: br?.name || r.branch_id,
        city: br?.city || ''
      };
    });

    /**
     * Computes the rounded arithmetic mean of non-negative finite numbers, or `null` if empty.
     *
     * @param vals - Array of nullable duration values
     * @returns Rounded average or `null`
     */
    const calcAvg = (vals: Array<number | null | undefined>): number | null => {
      const valid = vals.filter((v): v is number => v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) >= 0).map(Number);
      if (valid.length === 0) return null;
      return Math.round(valid.reduce((a, b) => a + b, 0) / valid.length);
    };

    /**
     * Counts non-null, finite, non-negative values in a stage duration array.
     *
     * @param vals - Array of nullable duration values
     * @returns Count of valid numeric samples
     */
    const countValid = (vals: Array<number | null | undefined>): number =>
      vals.filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) >= 0).length;

    /**
     * Identifies the stage with the highest positive average duration as the primary bottleneck.
     *
     * @param stages - List of stage labels and average durations in seconds
     * @returns Bottleneck stage label and duration, or `{ label: 'N/A', sec: null }`
     */
    const pickBottleneck = (stages: Array<{ label: string; sec: number | null }>) => {
      const valid = stages.filter((s) => s.sec !== null && s.sec > 0) as Array<{ label: string; sec: number }>;
      if (valid.length === 0) return { label: 'N/A', sec: null };
      valid.sort((a, b) => b.sec - a.sec);
      return valid[0];
    };

    // Group by branch
    const branchMap = new Map<string, any[]>();
    for (const r of sessionRows) {
      const key = r.branch_code || r.branch_id || 'UNMAPPED';
      if (!branchMap.has(key)) branchMap.set(key, []);
      branchMap.get(key)!.push(r);
    }

    /** Per-branch stage duration averages, outcome counts, and bottleneck summary sorted by session volume. */
    const byBranch = Array.from(branchMap.entries())
      .map(([branchKey, rows]) => {
        const sample = rows[0];
        const entryToAssign = calcAvg(rows.map((r) => r.entry_to_assign_sec));
        const assignToAccept = calcAvg(rows.map((r) => r.assign_to_accept_sec));
        const consult = calcAvg(rows.map((r) => r.consult_sec));
        const checkout = calcAvg(rows.map((r) => r.checkout_sec));
        const totalAvg = calcAvg(rows.map((r) => r.total_sec));
        /** Sessions in this branch that resulted in `CONVERTED`. */
        const convertedRows = rows.filter((r) => r.status === 'CONVERTED');
        /** Sessions in this branch that resulted in `LOST`. */
        const lostRows = rows.filter((r) => r.status === 'LOST');
        /** Sessions in this branch currently in an active floor state. */
        const activeRows = rows.filter((r) => ['ENTERED', 'ENGAGED', 'PENDING_SALES_COMMAND', 'CHECKOUT_INITIATED'].includes(r.status));
        const bottleneck = pickBottleneck([
          { label: 'Entry → Assign', sec: entryToAssign },
          { label: 'Assign → Accept', sec: assignToAccept },
          { label: 'Floor Consult', sec: consult },
          { label: 'POS Checkout', sec: checkout }
        ]);

        return {
          branch_id: sample.branch_id,
          branch_code: branchKey,
          branch_name: sample.branch_name,
          city: sample.city,
          sessions_count: rows.length,
          converted_count: convertedRows.length,
          lost_count: lostRows.length,
          active_count: activeRows.length,
          conversion_rate: rows.length > 0 ? Number(((convertedRows.length / rows.length) * 100).toFixed(1)) : 0,
          entry_to_assign_avg_sec: entryToAssign,
          entry_to_assign_samples: countValid(rows.map((r) => r.entry_to_assign_sec)),
          assign_to_accept_avg_sec: assignToAccept,
          assign_to_accept_samples: countValid(rows.map((r) => r.assign_to_accept_sec)),
          consult_avg_sec: consult,
          consult_samples: countValid(rows.map((r) => r.consult_sec)),
          checkout_avg_sec: checkout,
          checkout_samples: countValid(rows.map((r) => r.checkout_sec)),
          total_avg_sec: totalAvg,
          converted_avg_sec: calcAvg(convertedRows.map((r) => r.total_sec)),
          lost_avg_sec: calcAvg(lostRows.map((r) => r.total_sec)),
          bottleneck_stage: bottleneck.label,
          bottleneck_avg_sec: bottleneck.sec
        };
      })
      .sort((a, b) => b.sessions_count - a.sessions_count);

    // Overall summary
    const overallEntryAssign = calcAvg(sessionRows.map((r: any) => r.entry_to_assign_sec));
    const overallAssignAccept = calcAvg(sessionRows.map((r: any) => r.assign_to_accept_sec));
    const overallConsult = calcAvg(sessionRows.map((r: any) => r.consult_sec));
    const overallCheckout = calcAvg(sessionRows.map((r: any) => r.checkout_sec));
    /** All `CONVERTED` sessions across the scoped dataset. */
    const overallConverted = sessionRows.filter((r: any) => r.status === 'CONVERTED');
    /** All `LOST` sessions across the scoped dataset. */
    const overallLost = sessionRows.filter((r: any) => r.status === 'LOST');
    const overallBottleneck = pickBottleneck([
      { label: 'Entry → Assign', sec: overallEntryAssign },
      { label: 'Assign → Accept', sec: overallAssignAccept },
      { label: 'Floor Consult', sec: overallConsult },
      { label: 'POS Checkout', sec: overallCheckout }
    ]);

    // Consecutive event transitions from retail_session_timeline (computed safely with LAG)
    const [rawTimelineRows]: any = await pool.query(
      `SELECT
         ev.session_id,
         ev.from_status,
         ev.to_status,
         ev.notes,
         ev.created_at,
         s.branch_id,
         LAG(ev.created_at) OVER (PARTITION BY ev.session_id ORDER BY ev.created_at ASC, ev.id ASC) as prev_event_at,
         LAG(ev.to_status) OVER (PARTITION BY ev.session_id ORDER BY ev.created_at ASC, ev.id ASC) as prev_to_status
       FROM retail_session_timeline ev
       JOIN retail_walkin_sessions s ON ev.session_id = s.id
       WHERE ${whereSql}
       ORDER BY ev.session_id, ev.created_at ASC`,
      params
    );
    /** Session timeline transition events enriched with resolved branch code and name. */
    const timelineRows = rawTimelineRows.map((ev: any) => {
      const br = findBranchInList(orgBranches, ev.branch_id);
      return {
        ...ev,
        branch_code: br?.code || ev.branch_id,
        branch_name: br?.name || ev.branch_id
      };
    });

    const transitionBuckets = new Map<string, {
      from_stage: string;
      to_stage: string;
      branch_code: string;
      branch_name: string;
      durations: number[];
    }>();

    for (const ev of timelineRows) {
      if (!ev.prev_event_at) continue;
      const diffSec = Math.max(0, Math.round((new Date(ev.created_at).getTime() - new Date(ev.prev_event_at).getTime()) / 1000));
      const fromStage = ev.from_status || ev.prev_to_status || 'ENTERED';
      const noteLower = String(ev.notes || '').toLowerCase();
      const toStage = noteLower.includes('accepted customer assignment')
        ? 'ACCEPTED'
        : noteLower.includes('rejected assignment')
          ? 'REJECTED'
          : noteLower.includes('assignment removed')
            ? 'UNASSIGNED'
            : (ev.to_status || 'UPDATED');
      const bucketKey = `${ev.branch_code}::${fromStage}->${toStage}`;
      if (!transitionBuckets.has(bucketKey)) {
        transitionBuckets.set(bucketKey, {
          from_stage: fromStage,
          to_stage: toStage,
          branch_code: ev.branch_code,
          branch_name: ev.branch_name,
          durations: []
        });
      }
      transitionBuckets.get(bucketKey)!.durations.push(diffSec);
    }

    /**
     * Returns the value at percentile `p` (`0..1`) from a pre-sorted numeric array.
     *
     * @param sorted - Ascending-sorted array of durations
     * @param p - Percentile fraction between 0 and 1
     * @returns Value at the requested percentile, or `0` if empty
     */
    const percentile = (sorted: number[], p: number) => {
      if (sorted.length === 0) return 0;
      const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
      return sorted[idx];
    };

    /** Aggregated stage transition duration distributions (avg, median, p90, min, max) per branch and stage pair. */
    const transitions = Array.from(transitionBuckets.values())
      .map((b) => {
        /** Ascending-sorted transition durations in seconds for percentile calculation. */
        const sorted = [...b.durations].sort((x, y) => x - y);
        const avg = Math.round(sorted.reduce((sum, x) => sum + x, 0) / sorted.length);
        return {
          branch_code: b.branch_code,
          branch_name: b.branch_name,
          from_stage: b.from_stage,
          to_stage: b.to_stage,
          count: sorted.length,
          avg_sec: avg,
          median_sec: percentile(sorted, 0.5),
          p90_sec: percentile(sorted, 0.9),
          min_sec: sorted[0],
          max_sec: sorted[sorted.length - 1]
        };
      })
      .sort((a, b) => b.count - a.count || b.avg_sec - a.avg_sec);

    // Top SLA outliers (sessions with slowest entry->assign, accept, or total dwell)
    const outlierLimit = Math.min(500, Math.max(15, parseInt(String(req.query.outlier_limit || '200'), 10) || 200));
    /** Slowest walk-in sessions sorted by descending total dwell duration. */
    const outliers = [...sessionRows]
      .sort((a: any, b: any) => (Number(b.total_sec) || 0) - (Number(a.total_sec) || 0))
      .slice(0, outlierLimit)
      .map((r: any) => ({
        id: r.id,
        session_number: r.session_number,
        branch_code: r.branch_code,
        branch_name: r.branch_name,
        customer_name: r.customer_name || 'Walk-In Shopper',
        assigned_employee_name: r.assigned_employee_name || 'Unassigned',
        status: r.status,
        entry_to_assign_sec: r.entry_to_assign_sec,
        assign_to_accept_sec: r.assign_to_accept_sec,
        consult_sec: r.consult_sec,
        checkout_sec: r.checkout_sec,
        total_sec: r.total_sec
      }));

    res.json({
      success: true,
      data: {
        summary: {
          total_sessions: sessionRows.length,
          outliers_total_count: sessionRows.length,
          converted_count: overallConverted.length,
          lost_count: overallLost.length,
          entry_to_assign_avg_sec: overallEntryAssign,
          assign_to_accept_avg_sec: overallAssignAccept,
          consult_avg_sec: overallConsult,
          checkout_avg_sec: overallCheckout,
          total_avg_sec: calcAvg(sessionRows.map((r: any) => r.total_sec)),
          converted_avg_sec: calcAvg(overallConverted.map((r: any) => r.total_sec)),
          lost_avg_sec: calcAvg(overallLost.map((r: any) => r.total_sec)),
          bottleneck_stage: overallBottleneck.label,
          bottleneck_avg_sec: overallBottleneck.sec
        },
        byBranch,
        transitions,
        outliers
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Failed to analyze stage durations by branch', error: error.message });
  }
};


