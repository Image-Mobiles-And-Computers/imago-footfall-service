/**
 * @module KioskController
 * @description Express HTTP handlers for the Digital Showroom Kiosk module: 3D catalog,
 * SKU-to-asset suggestion, device comparison, commercial pricing, touch/dwell telemetry,
 * associate paging, Co-Pilot mode, 1-tap POS cart transfer, WhatsApp quotations, HO fleet
 * management, and kiosk product governance CRUD.
 *
 * Key Exports:
 * - Catalog & Comparison: `getCatalog`, `suggestAssetFromSkusController`, `compareModels`, `get3DModelBySku`, `getInventoryPricing`
 * - Telemetry & Assistance: `startSession`, `updateSession`, `logComparisonTelemetry`, `requestAssistance`
 * - Co-Pilot & Cart Transfer: `authenticateCopilot`, `getCopilotPlaybook`, `logCopilotSession`, `transferCartToPos`, `getCartTransferToken`, `sendWhatsAppQuotation`
 * - Fleet & Governance: `getHoCampaigns`, `getFleetOverview`, `dispatchRemoteCommand`, `recordTerminalHeartbeat`, `getAllProductsController`, `getProductBySkuController`, `createProductController`, `updateProductController`, `deleteProductController`, `getKioskCategoriesController`
 *
 * DB Tables / Schemas Touched:
 * - Delegates all persistence to `KioskService`, `CopilotService`, and `CartTransferService`
 *
 * Service Dependencies:
 * - `KioskService`, `CopilotService`, `CartTransferService`
 */
import { Request, Response } from 'express';
import { KioskService } from './kiosk.service';
import { CopilotService } from './copilot.service';
import { CartTransferService } from './cart-transfer.service';

/**
 * Fetches the active 3D kiosk catalog enriched with branch vault stock and variant matrices.
 *
 * @param req - Express request with optional `category`, `branch_id`, and `kiosk_id` query params
 * @param res - Express response object
 * @returns JSON `{ success: true, count, data, branchContext, timestamp }`
 * @throws {500} On catalog fetch failure
 */
export async function getCatalog(req: Request, res: Response): Promise<void> {
  try {
    const category = req.query.category as string | undefined;
    const branchId = (req.query.branch_id || req.query.branchId) as string | undefined;
    const kioskId = (req.query.kiosk_id || req.query.kioskId) as string | undefined;
    const result = await KioskService.getCatalogWithBranch(category, branchId, kioskId);
    res.json({
      success: true,
      count: result.items.length,
      data: result.items,
      branchContext: result.branchContext,
      timestamp: new Date().toISOString()
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Suggests a kiosk 3D asset identity, family key, and grouped variant matrix from canonical SKU codes.
 *
 * @param req - Express request with `body.skuCodes` array
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {400} When `skuCodes` is empty or missing
 * @throws {500} On suggestion failure
 */
export async function suggestAssetFromSkusController(req: Request, res: Response): Promise<void> {
  try {
    const skuCodes = Array.isArray(req.body?.skuCodes) ? req.body.skuCodes : [];
    if (skuCodes.length === 0) {
      res.status(400).json({ success: false, error: 'skuCodes array is required.' });
      return;
    }
    const suggestion = await KioskService.suggestAssetFromSkus(skuCodes);
    res.json({ success: true, data: suggestion });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Performs a side-by-side specification comparison between two kiosk SKUs (`modelA` and `modelB`).
 *
 * @param req - Express request with `query.modelA` and `query.modelB`
 * @param res - Express response object
 * @returns JSON `{ success: true, data, timestamp }`
 * @throws {400} When `modelA` or `modelB` is missing
 * @throws {500} When a model is not found or comparison fails
 */
export async function compareModels(req: Request, res: Response): Promise<void> {
  try {
    const { modelA, modelB } = req.query;
    if (!modelA || !modelB) {
      res.status(400).json({ success: false, error: 'Query parameters modelA and modelB are required.' });
      return;
    }
    const comparison = await KioskService.compareModels(String(modelA), String(modelB));
    res.json({
      success: true,
      data: comparison,
      timestamp: new Date().toISOString()
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Fetches a single 3D kiosk catalog item by SKU.
 *
 * @param req - Express request with `params.sku`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {404} When SKU is not found in the active catalog
 * @throws {500} On catalog lookup failure
 */
export async function get3DModelBySku(req: Request, res: Response): Promise<void> {
  try {
    const sku = String(req.params.sku);
    const catalog = await KioskService.getCatalog();
    /** Matched 3D kiosk catalog item for the requested SKU. */
    const item = catalog.find(m => m.sku === sku);
    if (!item) {
      res.status(404).json({ success: false, error: `3D model for SKU ${sku} not found.` });
      return;
    }
    res.json({ success: true, data: item });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Returns commercial pricing summaries (MRP, discount, bank cashback, trade-in bonus,
 * net takeaway price, monthly EMI, and color swatches) for all active kiosk models.
 *
 * @param req - Express request
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {500} On catalog lookup failure
 */
export async function getInventoryPricing(req: Request, res: Response): Promise<void> {
  try {
    const catalog = await KioskService.getCatalog();
    /** Commercial pricing summary projections for all active kiosk catalog items. */
    const pricing = catalog.map(c => ({
      sku: c.sku,
      modelName: c.modelName,
      mrp: c.mrpPrice,
      discount: c.discountAmount,
      bankCashback: c.bankCashbackAmount,
      tradeinBonus: c.tradeinBonusAmount,
      netTakeawayPrice: c.effectivePrice,
      monthlyEmi: c.monthlyEmiAmount,
      colorSwatches: c.colorSwatches
    }));
    res.json({ success: true, data: pricing });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Starts a new interactive kiosk touch session.
 *
 * @param req - Express request with `body.kioskId`, `body.branchId`, and optional `walkinSessionId`
 * @param res - Express response object
 * @returns JSON `{ success: true, sessionId }`
 * @throws {400} When `kioskId` or `branchId` is missing
 * @throws {500} On database failure
 */
export async function startSession(req: Request, res: Response): Promise<void> {
  try {
    const { kioskId, branchId, walkinSessionId } = req.body;
    if (!kioskId || !branchId) {
      res.status(400).json({ success: false, error: 'kioskId and branchId are required.' });
      return;
    }
    const sessionId = await KioskService.startSession(kioskId, branchId, walkinSessionId);
    res.json({ success: true, sessionId });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Updates an interactive kiosk session with dwell duration, phone, browsed category, or touch increments.
 *
 * @param req - Express request with `params.id` and session telemetry fields
 * @param res - Express response object
 * @returns JSON `{ success: true, message }`
 * @throws {500} On database failure
 */
export async function updateSession(req: Request, res: Response): Promise<void> {
  try {
    const sessionId = String(req.params.id);
    await KioskService.updateSession(sessionId, req.body);
    res.json({ success: true, message: 'Session updated' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Logs a side-by-side comparison telemetry event between two SKUs.
 *
 * @param req - Express request with `sessionId`, `skuA`, `skuB`, and `durationSeconds`
 * @param res - Express response object
 * @returns JSON `{ success: true }`
 * @throws {500} On database failure
 */
export async function logComparisonTelemetry(req: Request, res: Response): Promise<void> {
  try {
    const { sessionId, skuA, skuB, durationSeconds } = req.body;
    await KioskService.logComparisonTelemetry(sessionId, skuA, skuB, Number(durationSeconds || 0));
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Pages an on-duty floor associate for a live product demo at a kiosk.
 *
 * @param req - Express request with `kioskId`, `requestedSku`, and optional `sessionId`, `branchId`, `brandId`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }` with assigned associate and ETA
 * @throws {400} When `kioskId` or `requestedSku` is missing
 * @throws {500} On database failure
 */
export async function requestAssistance(req: Request, res: Response): Promise<void> {
  try {
    const { sessionId, kioskId, branchId, requestedSku, brandId } = req.body;
    if (!kioskId || !requestedSku) {
      res.status(400).json({ success: false, error: 'kioskId and requestedSku are required.' });
      return;
    }
    const result = await KioskService.requestAssistance({
      sessionId: sessionId || 'sess-anon',
      kioskId,
      branchId: branchId || 'c9832255-2791-401d-88b5-a3d2c870c533',
      requestedSku,
      brandId
    });
    res.json({ success: true, data: result });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Authenticates a floor associate for Kiosk Co-Pilot mode using their 4-digit PIN.
 *
 * @param req - Express request with `body.pin` and optional `body.branchId`
 * @param res - Express response object
 * @returns JSON `{ success, authenticated, employee?, error? }`
 * @throws {400} When `pin` is missing
 * @throws {500} On authentication error
 */
export async function authenticateCopilot(req: Request, res: Response): Promise<void> {
  try {
    const { pin, branchId } = req.body;
    if (!pin) {
      res.status(400).json({ success: false, error: '4-digit PIN is required.' });
      return;
    }
    const authResult = await CopilotService.authenticateAssociate(String(pin), branchId);
    res.json({ success: authResult.authenticated, ...authResult });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Returns a tailored Co-Pilot sales playbook and objection cheatsheets for a buyer archetype.
 *
 * @param req - Express request with optional `query.archetype` and `query.category`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {500} On playbook retrieval error
 */
export async function getCopilotPlaybook(req: Request, res: Response): Promise<void> {
  try {
    const archetype = String(req.query.archetype || 'VALUE_LONGEVITY');
    const category = String(req.query.category || 'Smartphones');
    const playbook = CopilotService.getArchetypePlaybook(archetype, category);
    res.json({ success: true, data: playbook });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Logs a Co-Pilot consultation session telemetry record.
 *
 * @param req - Express request carrying `CopilotService.logSession` payload
 * @param res - Express response object
 * @returns JSON `{ success: true, sessionId }`
 * @throws {500} On database failure
 */
export async function logCopilotSession(req: Request, res: Response): Promise<void> {
  try {
    const sessionId = await CopilotService.logSession(req.body);
    res.json({ success: true, sessionId });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Creates a 30-minute `CART-XXXX` handoff token to transfer a configured kiosk item to POS billing.
 *
 * @param req - Express request with `kioskId`, `selectedSku`, `selectedColor`, `selectedStorage`, and pricing fields
 * @param res - Express response object
 * @returns JSON `{ success: true, data: CartTransferRecord }`
 * @throws {400} When required configuration fields are missing
 * @throws {500} On database failure
 */
export async function transferCartToPos(req: Request, res: Response): Promise<void> {
  try {
    const { kioskId, branchId, selectedSku, selectedColor, selectedStorage, mrpPrice, discountAmount, bankCashbackAmount, tradeinBonusAmount, employeeId, customerPhone } = req.body;
    if (!kioskId || !selectedSku || !selectedColor || !selectedStorage) {
      res.status(400).json({ success: false, error: 'kioskId, selectedSku, selectedColor and selectedStorage are required.' });
      return;
    }
    const transfer = await CartTransferService.createCartTransfer({
      kioskId,
      branchId: branchId || 'c9832255-2791-401d-88b5-a3d2c870c533',
      selectedSku,
      selectedColor,
      selectedStorage,
      mrpPrice: Number(mrpPrice || 144900),
      discountAmount: Number(discountAmount || 0),
      bankCashbackAmount: Number(bankCashbackAmount || 0),
      tradeinBonusAmount: Number(tradeinBonusAmount || 0),
      employeeId,
      customerPhone
    });
    res.json({ success: true, data: transfer });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Looks up a `CART-XXXX` cart transfer token at the POS billing counter.
 *
 * @param req - Express request with `params.token`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {404} When token is not found or expired
 * @throws {500} On database failure
 */
export async function getCartTransferToken(req: Request, res: Response): Promise<void> {
  try {
    const token = String(req.params.token);
    const transfer = await CartTransferService.getTransferByToken(token);
    if (!transfer) {
      res.status(404).json({ success: false, error: `Transfer token ${token} not found or expired.` });
      return;
    }
    res.json({ success: true, data: transfer });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Records and dispatches an omnichannel WhatsApp EMI/price quotation to the shopper's phone.
 *
 * @param req - Express request with `customerPhone`, `quotedSkus`, and optional EMI/finance fields
 * @param res - Express response object
 * @returns JSON `{ success: true, quoteId, message }`
 * @throws {400} When `customerPhone` or `quotedSkus` is missing
 * @throws {500} On database failure
 */
export async function sendWhatsAppQuotation(req: Request, res: Response): Promise<void> {
  try {
    const { sessionId, branchId, customerPhone, quotedSkus, downPaymentAmount, monthlyEmiAmount, financePartnerName } = req.body;
    if (!customerPhone || !quotedSkus) {
      res.status(400).json({ success: false, error: 'customerPhone and quotedSkus are required.' });
      return;
    }
    const quoteId = await KioskService.sendWhatsAppQuotation({
      sessionId: sessionId || 'sess-anon',
      branchId: branchId || 'c9832255-2791-401d-88b5-a3d2c870c533',
      customerPhone,
      quotedSkus,
      downPaymentAmount,
      monthlyEmiAmount,
      financePartnerName
    });
    res.json({
      success: true,
      quoteId,
      message: `Quotation sent successfully to WhatsApp (${customerPhone}).`
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Lists active Head Office (HO) kiosk promotional campaigns.
 *
 * @param req - Express request
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {500} On database failure
 */
export async function getHoCampaigns(req: Request, res: Response): Promise<void> {
  try {
    const campaigns = await KioskService.getHoCampaigns();
    res.json({ success: true, data: campaigns });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Lists all kiosk terminals with live heartbeat status for HO fleet management.
 *
 * @param req - Express request with optional `query.branch_id`
 * @param res - Express response object
 * @returns JSON `{ success: true, count, data }`
 * @throws {500} On database failure
 */
export async function getFleetOverview(req: Request, res: Response): Promise<void> {
  try {
    const branchId = req.query.branch_id as string | undefined;
    const fleet = await KioskService.getFleetOverview(branchId);
    res.json({ success: true, count: fleet.length, data: fleet });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Queues a remote fleet command for a specific kiosk terminal.
 *
 * @param req - Express request with `body.kioskId`, `body.commandType`, and optional `body.payload`
 * @param res - Express response object
 * @returns JSON `{ success: true, commandId, message }`
 * @throws {400} When `kioskId` or `commandType` is missing
 * @throws {500} On database failure
 */
export async function dispatchRemoteCommand(req: Request, res: Response): Promise<void> {
  try {
    const { kioskId, commandType, payload } = req.body;
    if (!kioskId || !commandType) {
      res.status(400).json({ success: false, error: 'kioskId and commandType are required.' });
      return;
    }
    const cmdId = await KioskService.dispatchRemoteCommand(kioskId, commandType, payload);
    res.json({ success: true, commandId: cmdId, message: `Command ${commandType} queued for dispatch.` });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Records a kiosk terminal heartbeat and updates its `last_heartbeat_at` and IP address.
 *
 * @param req - Express request with `params.code` (or `body.kioskCode`)
 * @param res - Express response object
 * @returns JSON `{ success: true, timestamp }`
 * @throws {500} On database failure
 */
export async function recordTerminalHeartbeat(req: Request, res: Response): Promise<void> {
  try {
    const kioskCode = String(req.params.code || req.body.kioskCode);
    const ip = req.ip || req.body.ip;
    await KioskService.recordHeartbeat(kioskCode, ip);
    res.json({ success: true, timestamp: new Date().toISOString() });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

// ── Product Master & Specs Governance CRUD Controllers ─────────

/**
 * Lists all kiosk products for governance/admin management with optional category, brand, search,
 * inactive inclusion, and branch stock enrichment.
 *
 * @param req - Express request with filter query parameters
 * @param res - Express response object
 * @returns JSON `{ success: true, count, data, timestamp }`
 * @throws {500} On database failure
 */
export async function getAllProductsController(req: Request, res: Response): Promise<void> {
  try {
    const category = req.query.category as string | undefined;
    const brand = req.query.brand as string | undefined;
    const search = req.query.search as string | undefined;
    const includeInactive = req.query.includeInactive === 'true' || req.query.include_inactive === 'true';
    const branchId = (req.query.branch_id || req.query.branchId) as string | undefined;

    const products = await KioskService.getAllProducts({ category, brand, search, includeInactive, branchId });
    res.json({
      success: true,
      count: products.length,
      data: products,
      timestamp: new Date().toISOString()
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Fetches a single kiosk product and its technical specs by SKU.
 *
 * @param req - Express request with `params.sku`
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {404} When product is not found
 * @throws {500} On database failure
 */
export async function getProductBySkuController(req: Request, res: Response): Promise<void> {
  try {
    const sku = String(req.params.sku);
    const product = await KioskService.getProductBySku(sku);
    if (!product) {
      res.status(404).json({ success: false, error: `Product with SKU ${sku} not found.` });
      return;
    }
    res.json({ success: true, data: product });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Creates a new kiosk 3D asset and technical spec record linked to canonical SKU Master codes.
 *
 * @param req - Express request with `modelName`, `sku`/`linkedSkuCodes`, pricing, and specs
 * @param res - Express response object
 * @returns HTTP 201 with created `ProductCatalogItem`
 * @throws {400} When `modelName` is missing
 * @throws {500} On validation or database failure
 */
export async function createProductController(req: Request, res: Response): Promise<void> {
  try {
    if (!req.body.modelName && !req.body.model_name) {
      res.status(400).json({ success: false, error: 'Product modelName is required.' });
      return;
    }
    const created = await KioskService.createProduct(req.body);
    res.status(201).json({
      success: true,
      message: `Product ${created.modelName} (${created.sku}) successfully registered into showroom catalog.`,
      data: created
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Updates an existing kiosk 3D asset, technical specs, and SKU links by SKU.
 *
 * @param req - Express request with `params.sku` and updatable fields
 * @param res - Express response object
 * @returns JSON `{ success: true, message, data }`
 * @throws {500} When product is not found or database update fails
 */
export async function updateProductController(req: Request, res: Response): Promise<void> {
  try {
    const sku = String(req.params.sku);
    const updated = await KioskService.updateProduct(sku, req.body);
    res.json({
      success: true,
      message: `Product ${updated.modelName} specifications and commercial pricing updated.`,
      data: updated
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Soft-deactivates or permanently deletes a kiosk product by SKU.
 *
 * @param req - Express request with `params.sku` and optional `query.hardDelete`
 * @param res - Express response object
 * @returns JSON confirmation message
 * @throws {404} When product is not found or already deactivated
 * @throws {500} On database failure
 */
export async function deleteProductController(req: Request, res: Response): Promise<void> {
  try {
    const sku = String(req.params.sku);
    const hardDelete = req.query.hardDelete === 'true';
    const deleted = await KioskService.deleteProduct(sku, hardDelete);
    if (!deleted) {
      res.status(404).json({ success: false, error: `Product with SKU ${sku} not found or already deactivated.` });
      return;
    }
    res.json({
      success: true,
      message: hardDelete ? `Product ${sku} permanently purged.` : `Product ${sku} deactivated from kiosk showroom display.`
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Lists active retail categories authorized for display on showroom kiosks.
 *
 * @param req - Express request
 * @param res - Express response object
 * @returns JSON `{ success: true, data }`
 * @throws {500} On database failure
 */
export async function getKioskCategoriesController(req: Request, res: Response): Promise<void> {
  try {
    const categories = await KioskService.getKioskCategories();
    res.json({
      success: true,
      data: categories
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
}


