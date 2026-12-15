/**
 * @module AnalyticsRoutes
 * @description Express router for showroom footfall, conversion, loss-reason, and operational
 * bottleneck analytics endpoints.
 *
 * Key Exports:
 * - Default Express `Router` mounted under `/api/footfall`
 *
 * DB Tables / Schemas Touched:
 * - Delegates all database reads to `analytics.controller.ts`
 *
 * Service Dependencies:
 * - `authenticateJwt` middleware for JWT verification on all analytics endpoints
 * - `analytics.controller.ts` handlers
 */
import { Router } from 'express';
import { 
  getBranchLiveMetrics, 
  getExecutiveLossAnalytics, 
  getSkuLossDetails, 
  getBranchInsights,
  getBranchComparison,
  getSalesAssociatesPerformance,
  getWalkoutReasonDrillDown,
  getStageDurationAnalytics
} from './analytics.controller';
import { authenticateJwt } from '../../middleware/auth';

const router = Router();

/**
 * GET /analytics/branch-live
 * Returns today's live showroom footfall, conversion rate, revenue, unassisted alerts, and loss Pareto.
 * Protected by `authenticateJwt`.
 */
// Branch Operations Live Metrics (Touchpoint C)
router.get('/analytics/branch-live', authenticateJwt, getBranchLiveMetrics);

/**
 * GET /analytics/executive-summary
 * Returns cross-branch heatmap, top lost-revenue SKUs, root-cause Pareto, and stockout replenishment alerts.
 * Protected by `authenticateJwt`.
 */
// Executive Loss & Conversion Telemetry (Touchpoint D)
router.get('/analytics/executive-summary', authenticateJwt, getExecutiveLossAnalytics);

/**
 * GET /analytics/sku-loss-details
 * Returns incident-level and branch-level lost opportunity drill-down for a specific SKU.
 * Protected by `authenticateJwt`.
 */
router.get('/analytics/sku-loss-details', authenticateJwt, getSkuLossDetails);

/**
 * GET /analytics/walkout-reason-details
 * Returns session-level drill-down for a specific walkout taxonomy code, ID, or label.
 * Protected by `authenticateJwt`.
 */
router.get('/analytics/walkout-reason-details', authenticateJwt, getWalkoutReasonDrillDown);

/**
 * GET /analytics/branch-insights
 * Returns rule-engine derived showroom strengths and conversion opportunity areas benchmarked against network averages.
 * Protected by `authenticateJwt`.
 */
// Data-driven Showroom Strengths & Conversion Opportunity Areas
router.get('/analytics/branch-insights', authenticateJwt, getBranchInsights);

/**
 * GET /analytics/branch-comparison
 * Returns head-to-head telemetry comparison and executive verdict between two branches or network average.
 * Protected by `authenticateJwt`.
 */
// Touchpoint E: Cross-Branch Head-to-Head & Benchmark Comparison (Executive)
router.get('/analytics/branch-comparison', authenticateJwt, getBranchComparison);

/**
 * GET /analytics/sales-associates
 * Returns per-associate walk-in handling, conversion rate, revenue, greeting speed, and coaching tags.
 * Protected by `authenticateJwt`.
 */
// Touchpoint F: Store Sales Team Performance & Rep Telemetry (Store Manager)
router.get('/analytics/sales-associates', authenticateJwt, getSalesAssociatesPerformance);

/**
 * GET /analytics/stage-durations
 * Returns stage-to-stage elapsed time distributions, bottleneck identification, and SLA outliers.
 * Protected by `authenticateJwt`.
 */
// Touchpoint G: Branch Stage-to-Stage Time Elapsed & Bottleneck Analytics
router.get('/analytics/stage-durations', authenticateJwt, getStageDurationAnalytics);

export default router;
