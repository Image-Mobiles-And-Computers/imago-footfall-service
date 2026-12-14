import express, { Request, Response } from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { testConnection, pool } from './config/db';
import catalogRoutes from './modules/catalog/catalog.routes';
import walkinRoutes from './modules/walkin/walkin.routes';
import webhookRoutes from './modules/webhook/pos-webhook.routes';
import analyticsRoutes from './modules/analytics/analytics.routes';
import greetingRoutes from './modules/greeting/greeting.routes';
import kioskRoutes from './modules/kiosk/kiosk.routes';
import salesRoutes from './modules/sales-command/sales.routes';
import { ensureWalkinEnhancements } from './database/ensureWalkinEnhancements';
import { runMigrations } from './database/migrate';
import { reconcileCatalogColorsAndParity } from './database/reconcile-kiosk-colors';
import { KioskService } from './modules/kiosk/kiosk.service';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 4006;

app.use(cors({ origin: process.env.CORS_ORIGIN || '*' }));
app.use(express.json());

// Health Check probes
app.get('/health', async (req: Request, res: Response) => {
  try {
    const [rows]: any = await pool.query('SELECT 1 as healthy');
    res.json({
      status: 'UP',
      service: 'imago-footfall-service',
      port: PORT,
      database: 'imago_footfall_db',
      dbConnected: Boolean(rows[0]?.healthy),
      uptime: Math.round(process.uptime()),
      memoryRssMb: Math.round((process.memoryUsage().rss / 1048576) * 10) / 10,
      timestamp: new Date().toISOString()
    });
  } catch (error: any) {
    res.status(503).json({
      status: 'DOWN',
      service: 'imago-footfall-service',
      error: error.message,
      timestamp: new Date().toISOString()
    });
  }
});

// Domain Routes
app.use('/api/catalog', catalogRoutes);
app.use('/api/footfall', catalogRoutes);
app.use('/api/footfall', walkinRoutes);
app.use('/api/footfall', webhookRoutes);
app.use('/api/footfall', analyticsRoutes);
app.use('/api/footfall', greetingRoutes);
app.use('/api/footfall', kioskRoutes);
app.use('/api', kioskRoutes);

// Head Office Commercial Sales Command (Domain 9)
app.use('/api/footfall/sales', salesRoutes);
app.use('/api/sales', salesRoutes);
app.use('/api/ho/sales', salesRoutes);


const server = app.listen(PORT, async () => {
  console.log(`=======================================================`);
  console.log(`🛍️  IMAGO Footfall & Conversion Service Active on Port ${PORT}`);
  console.log(`📡 Database: imago_footfall_db`);
  console.log(`=======================================================`);
  await testConnection();
  await runMigrations().catch((err) => console.warn('[Footfall Migration Warning]', err?.message || err));
  await ensureWalkinEnhancements();
  await reconcileCatalogColorsAndParity().catch((err) => console.warn('[Footfall Parity Warning]', err?.message || err));
  try {
    const { getEventBus } = require('@image-mobiles-and-computers/event-bus');
    const bus = getEventBus();
    if (typeof bus?.subscribe === 'function') {
      const invalidationTopics = [
        'CATALOG_SKU_CREATED',
        'CATALOG_SKU_UPDATED',
        'catalog.sku.upserted',
        'INVENTORY_STOCK_ADJUSTED',
        'POS_INVOICE_COMPLETED',
        'pos.sale.completed',
        'TRANSFER_RECEIVED'
      ];
      for (const topic of invalidationTopics) {
        void bus.subscribe(topic, () => {
          KioskService.invalidateCaches();
        });
      }
    }
  } catch {
    // Event bus subscription optional if Redis is unavailable
  }
});

export default app;
