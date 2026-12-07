import { pool } from '../config/db';

/**
 * Ensures retail_walkin_sessions has columns required for direct SKU tagging,
 * salesperson acceptance tracking, and per-stage elapsed duration timing.
 */
export async function ensureWalkinEnhancements(): Promise<void> {
  try {
    const [cols]: any = await pool.query(`
      SELECT COLUMN_NAME
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'retail_walkin_sessions'
    `);
    const existing = new Set((cols || []).map((c: any) => String(c.COLUMN_NAME).toLowerCase()));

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
