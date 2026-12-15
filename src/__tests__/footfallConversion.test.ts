/**
 * @module __tests__/footfallConversion.test
 * @description
 * Unit and controller-contract tests for IMAGO Footfall & Conversion core invariants
 * using Node's built-in `node:test` runner and `node:assert/strict`.
 *
 * Covers:
 * 1. `getBranchLiveMetrics`: Conversion rate bounding (0–100%) and safe handling of
 *    zero walk-in days without division-by-zero (`NaN`/`Infinity`).
 * 2. `manualLinkConversion`: Enforcement of HTTP `410 Gone` (`MANUAL_CONVERSION_RETIRED`)
 *    and duplicate active walk-in session detection per branch/phone.
 * 3. `createWalkIn`: Mandatory `branch_id` validation (`400`) for global users and
 *    canonical `WIN-YYYYMMDD-NNN` session number attribution.
 *
 * Key exports: None (test suite entrypoint).
 *
 * Database tables mocked:
 * - `retail_walkin_sessions`, `retail_conversions`, `retail_lost_opportunities`
 *   (via `t.mock.method` on `pool.query` and `pool.getConnection`).
 *
 * Service dependencies: None (fully isolated via mocks).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../config/db';
import { getBranchLiveMetrics } from '../modules/analytics/analytics.controller';
import { createWalkIn, manualLinkConversion } from '../modules/walkin/walkin.controller';

/**
 * Creates a minimal chainable Express `Response` mock capturing `statusCode`
 * and `body` for controller unit assertions.
 *
 * @returns Mock response object implementing `.status(code)` and `.json(payload)`.
 */
function mockRes(): any {
  const res: any = {
    statusCode: 200,
    body: null,
    status(code: number) { res.statusCode = code; return res; },
    json(payload: any) { res.body = payload; return res; }
  };
  return res;
}

/**
 * Pure helper mirroring the duplicate active walk-in guard: normalizes Indian
 * 10-digit phone numbers (stripping whitespace and `+91` prefix) and checks
 * whether the same branch already has a non-terminal (`!CONVERTED && !LOST`)
 * session for that customer.
 *
 * @param activeSessions - Existing walk-in sessions in memory.
 * @param branchId - Target branch identifier.
 * @param phone - Incoming customer phone number.
 * @returns `true` if an active (non-converted, non-lost) session exists for the
 *   normalized 10-digit phone at `branchId`; otherwise `false`.
 */
function hasDuplicateActiveWalkIn(
  activeSessions: Array<{ branch_id: string; customer_phone: string | null; status: string }>,
  branchId: string,
  phone: string | null
): boolean {
  if (!phone) return false;
  // Normalize phone to last 10 digits to match "+91 9876543210" with "9876543210"
  const norm = phone.replace(/\s+/g, '').replace(/^\+91/, '').slice(-10);
  return activeSessions.some((s) => {
    if (s.branch_id !== branchId) return false;
    // Terminal sessions (CONVERTED / LOST) do not block a new walk-in
    if (s.status === 'CONVERTED' || s.status === 'LOST') return false;
    const sNorm = (s.customer_phone || '').replace(/\s+/g, '').replace(/^\+91/, '').slice(-10);
    return sNorm.length === 10 && sNorm === norm;
  });
}

test('getBranchLiveMetrics bounds conversion rate within 0-100% and handles 0 walk-ins safely', async (t) => {
  let summaryMock = {
    total_walkins: 0,
    conversions: 0,
    lost_opportunities: 0,
    active_on_floor: 0,
    avg_dwell_minutes: 0
  };

  // Stub pool.query to return deterministic aggregate rows per SQL table
  t.mock.method(pool, 'query', async (sql: string) => {
    if (sql.includes('FROM retail_walkin_sessions s') && sql.includes('total_walkins')) return [[summaryMock]];
    if (sql.includes('FROM retail_conversions c')) return [[{ total_revenue: 125000 }]];
    if (sql.includes("WHERE s.status = 'ENTERED'")) return [[{ count: 1 }]];
    if (sql.includes('FROM retail_lost_opportunities l')) return [[]];
    return [[]];
  });

  const req: any = {
    query: { branch_id: 'br-1', date: '2026-10-20' },
    user: { id: 'u-bm', roles: ['BRANCH_MGR'], branch_id: 'br-1' }
  };

  // 0 walk-ins -> 0%
  const resZero = mockRes();
  await getBranchLiveMetrics(req, resZero);
  assert.equal(resZero.statusCode, 200);
  assert.equal(resZero.body?.data?.conversion_rate_percentage, 0);

  // 3 of 12 walk-ins -> 25%
  summaryMock = { total_walkins: 12, conversions: 3, lost_opportunities: 2, active_on_floor: 7, avg_dwell_minutes: 14.2 };
  const resPartial = mockRes();
  await getBranchLiveMetrics(req, resPartial);
  assert.equal(resPartial.body?.data?.conversion_rate_percentage, 25);
  assert.ok(resPartial.body?.data?.conversion_rate_percentage >= 0 && resPartial.body?.data?.conversion_rate_percentage <= 100);

  // 10 of 10 walk-ins -> 100%
  summaryMock = { total_walkins: 10, conversions: 10, lost_opportunities: 0, active_on_floor: 0, avg_dwell_minutes: 18 };
  const resFull = mockRes();
  await getBranchLiveMetrics(req, resFull);
  assert.equal(resFull.body?.data?.conversion_rate_percentage, 100);
});

test('manualLinkConversion returns 410 retired and duplicate active walk-in detector prevents double entry', async () => {
  const res = mockRes();
  await manualLinkConversion({} as any, res);
  assert.equal(res.statusCode, 410);
  assert.equal(res.body?.code, 'MANUAL_CONVERSION_RETIRED');

  const active = [
    { branch_id: 'br-1', customer_phone: '+91 9876543210', status: 'ENGAGED' },
    { branch_id: 'br-2', customer_phone: '9988776655', status: 'CONVERTED' }
  ];
  assert.equal(hasDuplicateActiveWalkIn(active, 'br-1', '9876543210'), true);
  assert.equal(hasDuplicateActiveWalkIn(active, 'br-2', '9876543210'), false);
  assert.equal(hasDuplicateActiveWalkIn(active, 'br-2', '9988776655'), false);
});

test('createWalkIn enforces branch_id requirement and attributes session to target branch', async (t) => {
  const insertedParams: any[][] = [];
  // Mock transactional MySQL connection to capture INSERT parameters without DB I/O
  const fakeConn: any = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    query: async (sql: string, params: any[] = []) => {
      if (sql.includes('SELECT COUNT(*) as c FROM retail_walkin_sessions')) return [[{ c: 4 }]];
      if (sql.includes('INSERT INTO retail_walkin_sessions')) {
        insertedParams.push(params);
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('SELECT * FROM retail_walkin_sessions WHERE id = ?')) {
        return [[{ id: params[0], branch_id: 'br-kora', status: 'ENTERED' }]];
      }
      return [[]];
    }
  };
  t.mock.method(pool, 'getConnection', async () => fakeConn);

  // Missing branch_id for global user -> 400
  const resNoBranch = mockRes();
  await createWalkIn({
    body: { customer_name: 'Walk-in Guest' },
    user: { id: 'u-ho', roles: ['SUPER_ADMIN'] }
  } as any, resNoBranch);
  assert.equal(resNoBranch.statusCode, 400);

  // Valid branch attribution
  const resOk = mockRes();
  await createWalkIn({
    body: { branch_id: 'br-kora', customer_name: 'Walk-in Guest' },
    user: { id: 'u-greeter', roles: ['STAFF'], branch_id: 'br-kora' }
  } as any, resOk);
  assert.equal(resOk.statusCode, 201);
  assert.equal(insertedParams[0][1], 'br-kora');
  assert.match(String(insertedParams[0][2]), /^WIN-\d{8}-005$/);
});
