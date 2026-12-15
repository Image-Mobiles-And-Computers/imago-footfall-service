/**
 * @module KioskRoutes
 * @description Express router for Digital Showroom Kiosk endpoints: 3D catalog, variant grouping,
 * side-by-side device comparison, kiosk product governance CRUD, touch/dwell telemetry,
 * associate paging, Co-Pilot mode, 1-tap POS cart transfer, WhatsApp quotations, and HO
 * fleet management.
 *
 * Key Exports:
 * - Default Express `Router` mounted under `/api/footfall`
 *
 * DB Tables / Schemas Touched:
 * - Delegates all database operations to `kiosk.controller.ts`
 *
 * Service Dependencies:
 * - `optionalAuthenticateJwt`, `authenticateJwt` middleware
 * - `kiosk.controller.ts` handlers
 */
import { Router } from 'express';
import {
  getCatalog,
  suggestAssetFromSkusController,
  compareModels,
  get3DModelBySku,
  getInventoryPricing,
  startSession,
  updateSession,
  logComparisonTelemetry,
  requestAssistance,
  authenticateCopilot,
  getCopilotPlaybook,
  logCopilotSession,
  transferCartToPos,
  getCartTransferToken,
  sendWhatsAppQuotation,
  getHoCampaigns,
  getFleetOverview,
  dispatchRemoteCommand,
  recordTerminalHeartbeat,
  getAllProductsController,
  getProductBySkuController,
  createProductController,
  updateProductController,
  deleteProductController,
  getKioskCategoriesController
} from './kiosk.controller';
import { optionalAuthenticateJwt, authenticateJwt } from '../../middleware/auth';

const router = Router();

// 1. Digital Showroom Catalog & Multi-Device Comparison
/** GET /kiosk/categories - List active categories enabled for kiosk display. */
router.get('/kiosk/categories', optionalAuthenticateJwt, getKioskCategoriesController);
/** GET /kiosk/catalog - Fetch active 3D kiosk catalog enriched with branch vault stock. */
router.get('/kiosk/catalog', optionalAuthenticateJwt, getCatalog);
/** POST /kiosk/catalog/suggest-asset - Suggest kiosk 3D asset identity and variant matrix from SKU codes. */
router.post('/kiosk/catalog/suggest-asset', optionalAuthenticateJwt, suggestAssetFromSkusController);
/** GET /kiosk/compare - Side-by-side hardware spec comparison for `modelA` and `modelB`. */
router.get('/kiosk/compare', optionalAuthenticateJwt, compareModels);
/** GET /kiosk/models/3d/:sku - Fetch a single 3D kiosk asset by SKU. */
router.get('/kiosk/models/3d/:sku', optionalAuthenticateJwt, get3DModelBySku);
/** GET /kiosk/inventory/pricing - Fetch commercial pricing, EMI, and swatches for all kiosk assets. */
router.get('/kiosk/inventory/pricing', optionalAuthenticateJwt, getInventoryPricing);

// 1b. Retail Catalog Governance & Product Master (Admin & Sales)
/** GET /kiosk/products - List all kiosk products (including inactive when requested). */
router.get('/kiosk/products', optionalAuthenticateJwt, getAllProductsController);
/** GET /kiosk/products/:sku - Fetch a single kiosk product by SKU. */
router.get('/kiosk/products/:sku', optionalAuthenticateJwt, getProductBySkuController);
/** POST /kiosk/products - Create a new kiosk 3D asset and technical spec record. */
router.post('/kiosk/products', optionalAuthenticateJwt, createProductController);
/** PUT /kiosk/products/:sku - Update a kiosk 3D asset, specs, and SKU links. */
router.put('/kiosk/products/:sku', optionalAuthenticateJwt, updateProductController);
/** DELETE /kiosk/products/:sku - Soft-deactivate or hard-delete a kiosk product. */
router.delete('/kiosk/products/:sku', optionalAuthenticateJwt, deleteProductController);


// 2. Interactive Session & Dwell Telemetry
/** POST /kiosk/sessions - Start a kiosk touch interaction session. */
router.post('/kiosk/sessions', optionalAuthenticateJwt, startSession);
/** PATCH /kiosk/sessions/:id - Update dwell duration, phone, category, or touch count. */
router.patch('/kiosk/sessions/:id', optionalAuthenticateJwt, updateSession);
/** POST /kiosk/telemetry/compare - Log a side-by-side comparison event. */
router.post('/kiosk/telemetry/compare', optionalAuthenticateJwt, logComparisonTelemetry);

// 3. On-Demand Floor Associate Paging
/** POST /kiosk/assistance/request - Page an on-duty floor associate for a live demo. */
router.post('/kiosk/assistance/request', optionalAuthenticateJwt, requestAssistance);

// 4. Salesperson Co-Pilot & Objection Assistant Mode
/** POST /kiosk/copilot/auth - Authenticate a floor associate by 4-digit PIN. */
router.post('/kiosk/copilot/auth', optionalAuthenticateJwt, authenticateCopilot);
/** GET /kiosk/copilot/playbook - Fetch archetype sales playbook and objection rebuttals. */
router.get('/kiosk/copilot/playbook', optionalAuthenticateJwt, getCopilotPlaybook);
/** POST /kiosk/copilot/session - Log a co-pilot consultation session. */
router.post('/kiosk/copilot/session', optionalAuthenticateJwt, logCopilotSession);

// 5. 1-Tap Cart Transfer to POS Billing Desk
/** POST /kiosk/cart/transfer-pos - Generate a 30-minute `CART-XXXX` handoff token for POS. */
router.post('/kiosk/cart/transfer-pos', optionalAuthenticateJwt, transferCartToPos);
/** GET /kiosk/cart/transfer/:token - Look up a `CART-XXXX` handoff token at POS. */
router.get('/kiosk/cart/transfer/:token', optionalAuthenticateJwt, getCartTransferToken);

// 6. Omnichannel WhatsApp Quotations
/** POST /kiosk/quotes/whatsapp - Record and dispatch a WhatsApp EMI/price quotation. */
router.post('/kiosk/quotes/whatsapp', optionalAuthenticateJwt, sendWhatsAppQuotation);

// 7. Head Office (HO) Fleet Management & Remote Commands
/** GET /kiosk/ho/campaigns - List active HO kiosk promotional campaigns. */
router.get('/kiosk/ho/campaigns', optionalAuthenticateJwt, getHoCampaigns);
/** GET /kiosk/ho/fleet/overview - List kiosk terminals with live heartbeat status. */
router.get('/kiosk/ho/fleet/overview', optionalAuthenticateJwt, getFleetOverview);
/** POST /kiosk/ho/fleet/command - Dispatch a remote command to a kiosk terminal (requires JWT). */
router.post('/kiosk/ho/fleet/command', authenticateJwt, dispatchRemoteCommand);
/** POST /kiosk/terminals/:code/heartbeat - Record a kiosk terminal heartbeat. */
router.post('/kiosk/terminals/:code/heartbeat', optionalAuthenticateJwt, recordTerminalHeartbeat);

export default router;
