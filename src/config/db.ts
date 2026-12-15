/**
 * @module config/db
 * @description
 * MySQL connection pool configuration and startup connectivity probe for the
 * IMAGO Footfall & Conversion Service (`imago_footfall_db`).
 *
 * Key exports:
 * - `pool`: Shared `mysql2/promise` connection pool used across all footfall modules,
 *   migrations, and seed scripts.
 * - `testConnection`: Startup health check that verifies MySQL reachability and exits
 *   the process if the database cannot be reached.
 *
 * Database schemas touched:
 * - `imago_footfall_db` (default target schema configured via `DB_NAME`).
 *
 * Service dependencies:
 * - MySQL server (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`,
 *   `DB_CONNECTION_LIMIT`).
 */
import mysql from 'mysql2/promise';
import dotenv from 'dotenv';

dotenv.config();

/**
 * Shared MySQL promise connection pool for `imago_footfall_db`.
 * Uses keep-alive and unbounded queue (`queueLimit: 0`) to absorb bursty
 * walk-in, kiosk, and webhook traffic.
 */
export const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: parseInt(process.env.DB_PORT || '3306', 10),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || 'IMAGE@Local!2026',
  database: process.env.DB_NAME || 'imago_footfall_db',
  waitForConnections: true,
  connectionLimit: parseInt(process.env.DB_CONNECTION_LIMIT || '20', 10),
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 0
});

/**
 * Verifies database connectivity on service startup by acquiring a pooled
 * connection and querying `SELECT VERSION()`.
 *
 * @returns Resolves once the MySQL server responds and the connection is released.
 * @throws Terminates the Node.js process with exit code `1` if the connection fails.
 */
export async function testConnection(): Promise<void> {
  try {
    // Acquire a connection from the pool to validate credentials and network reachability
    const connection = await pool.getConnection();
    const [rows] = await connection.query('SELECT VERSION() as version');
    const version = (rows as any[])[0]?.version;
    console.log(`[Footfall DB] Connected to MySQL successfully. Server Version: ${version}`);
    // Always release the test connection back to the pool
    connection.release();
  } catch (error) {
    console.error('[Footfall DB] Error connecting to MySQL:', error);
    // Fail fast so orchestrators (Docker/PM2) can restart the service cleanly
    process.exit(1);
  }
}
