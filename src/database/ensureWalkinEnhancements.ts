/**
 * @module database/ensureWalkinEnhancements
 * @description
 * Idempotent startup schema-guard for `retail_walkin_sessions` in `imago_footfall_db`.
 *
 * Inspects `INFORMATION_SCHEMA.COLUMNS` and dynamically adds missing columns
 * required for direct SKU tagging, salesperson acceptance/rejection tracking,
 * checkout initiation timestamps, and per-stage elapsed dwell timing. Also
 * backfills `stage_changed_at` for legacy rows.
 *
 * Key exports:
 * - `ensureWalkinEnhancements`: Startup DDL/backfill helper invoked from `server.ts`.
 *
 * Database tables touched:
 * - `imago_footfall_db.retail_walkin_sessions`
 * - `INFORMATION_SCHEMA.COLUMNS`
 *
 * Service dependencies: None (uses local MySQL `pool`).
 */
import { pool } from '../config/db';

/**
 * Ensures `retail_walkin_sessions` has columns required for direct SKU tagging,
 * salesperson acceptance/rejection tracking, and per-stage elapsed duration timing.
 *
 * Safe to run on every service boot; missing columns are added in a single `ALTER TABLE`
 * statement and failures are logged as non-fatal warnings.
 *
 * @returns Promise that resolves once schema verification and backfill complete.
 */
export async function ensureWalkinEnhancements(): Promise<void> {
  try {
    // Query current column inventory for retail_walkin_sessions in the active schema
    const [cols]: any = await pool.query(`
      SELECT COLUMN_NAME
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'retail_walkin_sessions'
    `);
    const existing = new Set((cols || []).map((c: any) => String(c.COLUMN_NAME).toLowerCase()));

    // Accumulate ADD COLUMN clauses only for columns not yet present
    const statements: string[] = [];
    if (!existing.has('requested_sku_code')) {
      statements.push('ADD COLUMN `requested_sku_code` VARCHAR(80) NULL AFTER `requested_product_id`');
    }
    if (!existing.has('accepted_at')) {
      statements.push('ADD COLUMN `accepted_at` TIMESTAMP NULL AFTER `engaged_at`');
    }
    if (!existing.has('accepted_by_employee_id')) {
      statements.push('ADD COLUMN `accepted_by_employee_id` VARCHAR(36) NULL AFTER `accepted_at`');
    }
    if (!existing.has('checkout_initiated_at')) {
      statements.push('ADD COLUMN `checkout_initiated_at` TIMESTAMP NULL AFTER `accepted_by_employee_id`');
    }
    if (!existing.has('stage_changed_at')) {
      statements.push('ADD COLUMN `stage_changed_at` TIMESTAMP NULL AFTER `checkout_initiated_at`');
    }
    if (!existing.has('rejected_at')) {
      statements.push('ADD COLUMN `rejected_at` TIMESTAMP NULL AFTER `stage_changed_at`');
    }
    if (!existing.has('rejected_by_employee_id')) {
      statements.push('ADD COLUMN `rejected_by_employee_id` VARCHAR(36) NULL AFTER `rejected_at`');
    }
    if (!existing.has('rejection_reason')) {
      statements.push('ADD COLUMN `rejection_reason` VARCHAR(255) NULL AFTER `rejected_by_employee_id`');
    }

    if (statements.length > 0) {
      await pool.query(`ALTER TABLE \`retail_walkin_sessions\` ${statements.join(', ')}`);
      console.log(`[Footfall Schema] Added columns: ${statements.length}`);
    }

    // Backfill stage_changed_at once for rows where it is NULL
    await pool.query(`
      UPDATE \`retail_walkin_sessions\`
      SET \`stage_changed_at\` = COALESCE(\`accepted_at\`, \`engaged_at\`, \`entered_at\`, \`created_at\`)
      WHERE \`stage_changed_at\` IS NULL
    `);
  } catch (err: any) {
    console.warn('[Footfall Schema] ensureWalkinEnhancements notice:', err?.message || err);
  }
}
