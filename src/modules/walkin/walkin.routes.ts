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
router.get('/customers/lookup', authenticateJwt, lookupCustomer);
router.post('/walk-ins', authenticateJwt, createWalkIn);
router.get('/walk-ins', authenticateJwt, getAllWalkIns);
router.get('/walk-ins/active', authenticateJwt, getActiveWalkIns);
router.patch('/walk-ins/:id/assign', authenticateJwt, reassignWalkIn);
router.patch('/walk-ins/:id/accept', authenticateJwt, acceptWalkIn);
router.patch('/walk-ins/:id/unassign', authenticateJwt, unassignWalkIn);
router.patch('/walk-ins/:id/reject', authenticateJwt, rejectWalkIn);
router.patch('/walk-ins/:id/sku', authenticateJwt, updateWalkInSku);
router.patch('/walk-ins/:id/checkout-initiated', authenticateJwt, markCheckoutInitiated);
router.post('/walk-ins/:id/lost-opportunity', authenticateJwt, logLostOpportunity);
router.post('/walk-ins/:id/manual-convert', authenticateJwt, manualLinkConversion);

export default router;
