/**
 * @module database/migrate
 * @description
 * Ordered SQL migration runner for `imago_footfall_db`.
 *
 * Reads `.sql` files from `src/database/migrations` in lexicographical order,
 * executes each unapplied migration inside a MySQL transaction, and records
 * applied filenames in `schema_migrations`. Can be imported by `server.ts` on
 * startup or executed directly as a CLI script (`ts-node src/database/migrate.ts`).
 *
 * Key exports:
 * - `runMigrations`: Executes pending `.sql` migrations idempotently.
 *
 * Database tables touched:
 * - `imago_footfall_db.schema_migrations` (created if absent)
 * - All tables defined in `src/database/migrations/*.sql`
 *
 * Service dependencies: None (uses local MySQL `pool`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { pool } from '../config/db';

/**
 * Discovers and applies any pending `.sql` migrations in `src/database/migrations`.
 *
 * Each migration runs inside its own transaction; duplicate-column (`ER_DUP_FIELDNAME`)
 * and existing-table (`ER_TABLE_EXISTS_ERROR`) errors are treated as already-applied
 * so re-runs against pre-seeded schemas succeed cleanly.
 *
 * @returns Promise that resolves once all pending migrations are applied.
 * @throws Re-throws filesystem or unexpected SQL errors after rolling back the active migration.
 */
export async function runMigrations(): Promise<void> {
  const connection = await pool.getConnection();

  try {
    console.log('[Footfall Migration] Checking migration status...');

    // 1. Create schema_migrations tracking table if not exists
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`schema_migrations\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`migration_name\` VARCHAR(255) NOT NULL UNIQUE,
        \`applied_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 2. Fetch already executed migrations
    const [rows] = await connection.query('SELECT migration_name FROM `schema_migrations`');
    const applied = new Set((rows as any[]).map(r => r.migration_name));

    // 3. Read migration files
    const migrationsDir = path.join(__dirname, 'migrations');
    if (!fs.existsSync(migrationsDir)) {
      throw new Error(`[Footfall Migration] Migrations directory missing at ${migrationsDir}`);
    }

    const files = fs.readdirSync(migrationsDir)
      .filter(f => f.endsWith('.sql'))
      .sort();

    let count = 0;
    for (const file of files) {
      if (!applied.has(file)) {
        console.log(`[Footfall Migration] Applying migration: ${file}...`);
        const filePath = path.join(migrationsDir, file);
        const sql = fs.readFileSync(filePath, 'utf-8');

        await connection.beginTransaction();
        try {
          // Strip comments and split by semicolon at line end
          const cleanedSql = sql.replace(/--.*$/gm, '');
          /** SQL statements extracted from the migration file after stripping comments and splitting by semicolon. */
          const statements = cleanedSql
            .split(/;\s*$/m)
            .map(s => s.trim())
            .filter(s => s.length > 0);

          for (const stmt of statements) {
            await connection.query(stmt);
          }

          await connection.query(
            'INSERT INTO `schema_migrations` (migration_name) VALUES (?)',
            [file]
          );

          await connection.commit();
          console.log(`[Footfall Migration] ✅ Successfully applied: ${file}`);
          count++;
        } catch (err: any) {
          // Idempotency guard: if column/table already exists, record migration as applied
          if (err && (err.code === 'ER_DUP_FIELDNAME' || err.code === 'ER_TABLE_EXISTS_ERROR')) {
            console.log(`[Footfall Migration] ⚠️ Schema already up-to-date for ${file}, marking as applied.`);
            await connection.query(
              'INSERT IGNORE INTO `schema_migrations` (migration_name) VALUES (?)',
              [file]
            );
            await connection.commit();
            count++;
            continue;
          }
          await connection.rollback();
          console.error(`[Footfall Migration] ❌ Failed to apply ${file}:`, err);
          throw err;
        }
      }
    }

    if (count === 0) {
      console.log('[Footfall Migration] All migrations are already up to date.');
    } else {
      console.log(`[Footfall Migration] Successfully applied ${count} new migration(s).`);
    }
  } finally {
    connection.release();
  }
}

if (require.main === module) {
  runMigrations()
    .then(() => {
      console.log('[Footfall Migration] Database migration complete.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('[Footfall Migration] Migration failed:', err);
      process.exit(1);
    });
}
