/**
 * @module PosWebhookRoutes
 * @description Express router for POS checkout webhook ingestion and retired manual sale simulation.
 *
 * Key Exports:
 * - Default Express `Router` mounted under `/api/footfall`
 *
 * DB Tables / Schemas Touched:
 * - Delegates all database reconciliation to `pos-webhook.controller.ts`
 *
 * Service Dependencies:
 * - `authenticateJwt` middleware for retired simulation endpoint
 * - `pos-webhook.controller.ts` handlers
 */
import { Router } from 'express';
import { handlePosWebhook, simulatePosSale } from './pos-webhook.controller';
import { authenticateJwt } from '../../middleware/auth';

const router = Router();

/** POST /webhook/pos-transaction - Ingest POS checkout callback and reconcile walk-in conversion. */
// Ingestion webhook endpoint (accepts POS webhook callbacks)
router.post('/webhook/pos-transaction', handlePosWebhook);
/** POST /events/pos-conversion - Alternate event route for POS checkout conversion reconciliation. */
router.post('/events/pos-conversion', handlePosWebhook);

/** POST /webhook/simulate-pos-sale - Retired endpoint (returns HTTP 410 Gone). */
// Simulator endpoint for store staff and developers to test live reconciliation
router.post('/webhook/simulate-pos-sale', authenticateJwt, simulatePosSale);

export default router;
