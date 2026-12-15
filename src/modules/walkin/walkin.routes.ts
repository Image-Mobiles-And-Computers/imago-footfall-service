/**
 * @module WalkinRoutes
 * @description Express router for showroom walk-in session lifecycle management, associate
 * assignment/acceptance/rejection, POS SKU tagging, lost-opportunity logging, and customer lookup.
 *
 * Key Exports:
 * - Default Express `Router` mounted under `/api/footfall`
 *
 * DB Tables / Schemas Touched:
 * - Delegates all database operations to `walkin.controller.ts`
 *
 * Service Dependencies:
 * - `authenticateJwt` middleware for JWT verification on all routes
 * - `walkin.controller.ts` handlers
 */
import { Router } from 'express';
import {
  createWalkIn,
  getActiveWalkIns,
  getAllWalkIns,
  reassignWalkIn,
  acceptWalkIn,
  unassignWalkIn,
  rejectWalkIn,
  updateWalkInSku,
  markCheckoutInitiated,
  logLostOpportunity,
  manualLinkConversion,
  lookupCustomer
} from './walkin.controller';
import { authenticateJwt } from '../../middleware/auth';

const router = Router();

// Store floor associate routes
/** GET /customers/lookup - Fast 10-digit mobile lookup for POS auto-population and VIP context. */
router.get('/customers/lookup', authenticateJwt, lookupCustomer);
/** POST /walk-ins - Register a new showroom walk-in session. */
router.post('/walk-ins', authenticateJwt, createWalkIn);
/** GET /walk-ins - Paginated walk-in history with status, date range, and search filters. */
router.get('/walk-ins', authenticateJwt, getAllWalkIns);
/** GET /walk-ins/active - List all active floor sessions with dwell/stage timers and HO discount tickets. */
router.get('/walk-ins/active', authenticateJwt, getActiveWalkIns);
/** PATCH /walk-ins/:id/assign - Assign or reassign a sales associate to a walk-in session. */
router.patch('/walk-ins/:id/assign', authenticateJwt, reassignWalkIn);
/** PATCH /walk-ins/:id/accept - Record sales associate acceptance of an assigned walk-in. */
router.patch('/walk-ins/:id/accept', authenticateJwt, acceptWalkIn);
/** PATCH /walk-ins/:id/unassign - Remove associate assignment and return session to waiting queue. */
router.patch('/walk-ins/:id/unassign', authenticateJwt, unassignWalkIn);
/** PATCH /walk-ins/:id/reject - Reject an assignment with reason and return session to waiting queue. */
router.patch('/walk-ins/:id/reject', authenticateJwt, rejectWalkIn);
/** PATCH /walk-ins/:id/sku - Tag or clear target POS SKU on a walk-in session. */
router.patch('/walk-ins/:id/sku', authenticateJwt, updateWalkInSku);
/** PATCH /walk-ins/:id/checkout-initiated - Transition walk-in session to `CHECKOUT_INITIATED`. */
router.patch('/walk-ins/:id/checkout-initiated', authenticateJwt, markCheckoutInitiated);
/** POST /walk-ins/:id/lost-opportunity - Mark session `LOST` and log structured loss reason. */
router.post('/walk-ins/:id/lost-opportunity', authenticateJwt, logLostOpportunity);
/** POST /walk-ins/:id/manual-convert - Retired endpoint (returns HTTP 410 Gone). */
router.post('/walk-ins/:id/manual-convert', authenticateJwt, manualLinkConversion);

export default router;
