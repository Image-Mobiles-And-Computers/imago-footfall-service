/**
 * @module utils/serviceClients
 * @description
 * Resilient HTTP client wrappers, short-TTL in-memory caching, and event-bus
 * publisher helpers for cross-service communication from `imago-footfall-service`.
 *
 * Key exports:
 * - Service base URL constants (`ORG_SERVICE_URL`, `INVENTORY_SERVICE_URL`,
 *   `HR_SERVICE_URL`, `POS_SERVICE_URL`, `NPL_SERVICE_URL`, `IAM_SERVICE_URL`)
 * - `extractAuthHeader`: Extracts `Authorization` header for downstream propagation
 * - Org & IAM fetchers: `fetchOrgBranches`, `findBranchInList`, `fetchOrgUsers`,
 *   `findUserInList`, `fetchIamRolePermissions`
 * - Inventory fetchers: `fetchInventorySkus`, `fetchInventorySerializedItems`,
 *   `fetchInventoryWarehouses`, `fetchInventoryPurchaseOrders`
 * - HR fetchers: `fetchHrEmployees`, `fetchHrBrands`, `fetchHrShifts`
 * - POS fetchers: `fetchPosTransactions`, `fetchPosRegisters`, `fetchPosShifts`
 * - NPL fetchers: `fetchNplVipClients`
 * - `emitDomainEvent`: Best-effort Redis event-bus publisher
 *
 * Database tables touched: None (pure HTTP + event-bus integration layer).
 *
 * Service dependencies:
 * - `imago-org-service` (port 4002)
 * - `imago-inventory-service` (port 4013)
 * - `imago-hr-service` (port 4007)
 * - `imago-pos-service` (port 4008)
 * - `imago-npl-service` (port 4010)
 * - `imago-iam-service` (port 4001)
 * - `@image-mobiles-and-computers/event-bus`
 */
import { Request } from 'express';

export const ORG_SERVICE_URL = process.env.ORG_SERVICE_URL || 'http://127.0.0.1:4002';
export const INVENTORY_SERVICE_URL = process.env.INVENTORY_SERVICE_URL || 'http://127.0.0.1:4013';
export const HR_SERVICE_URL = process.env.HR_SERVICE_URL || 'http://127.0.0.1:4007';
export const POS_SERVICE_URL = process.env.POS_SERVICE_URL || 'http://127.0.0.1:4008';
export const NPL_SERVICE_URL = process.env.NPL_SERVICE_URL || 'http://127.0.0.1:4010';
export const IAM_SERVICE_URL = process.env.IAM_SERVICE_URL || 'http://127.0.0.1:4001';

const INTERNAL_SERVICE_KEY = process.env.IMAGO_INTERNAL_SERVICE_KEY || 'imago_internal_service_key_2026';
const CACHE_TTL_MS = 60_000;

/**
 * In-memory cache entry storing a typed payload and its expiration timestamp.
 */
interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry<any>>();

/**
 * Retrieves a non-expired value from the local in-memory cache.
 *
 * @param key - Cache key.
 * @returns Cached payload if present and unexpired; otherwise `null`.
 */
function getCached<T>(key: string): T | null {
  const entry = cache.get(key);
  if (!entry) return null;
  // Evict expired entries lazily on read
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.data as T;
}

/**
 * Stores a value in the local in-memory cache with a configurable TTL.
 * Empty arrays are intentionally not cached so transient downstream failures do
 * not poison subsequent lookups.
 *
 * @param key - Cache key.
 * @param data - Payload to cache.
 * @param ttlMs - Time-to-live in milliseconds (defaults to `CACHE_TTL_MS`).
 * @returns The original `data` value.
 */
function setCached<T>(key: string, data: T, ttlMs: number = CACHE_TTL_MS): T {
  // Avoid caching empty arrays from transient downstream errors or cold starts
  if (Array.isArray(data) && data.length === 0) return data;
  cache.set(key, { data, expiresAt: Date.now() + ttlMs });
  return data;
}

/**
 * Extracts a trimmed `Authorization` header string from an Express request.
 *
 * @param req - Optional Express `Request`.
 * @returns Trimmed `Authorization` header value, or `undefined` if absent/empty.
 */
export function extractAuthHeader(req?: Request): string | undefined {
  const auth = req?.headers?.authorization;
  return typeof auth === 'string' && auth.trim() ? auth.trim() : undefined;
}

/**
 * Executes an internal service-to-service JSON HTTP request with timeout and
 * `X-Imago-Service-Key` authentication.
 *
 * @param url - Full target endpoint URL.
 * @param options - Optional HTTP method, JSON body, `Authorization` header, and timeout.
 * @returns Parsed JSON response payload, or `null` on non-2xx status or network/timeout error.
 */
async function fetchJson<T = any>(
  url: string,
  options: {
    method?: string;
    body?: any;
    authHeader?: string;
    timeoutMs?: number;
  } = {}
): Promise<T | null> {
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Imago-Service-Key': INTERNAL_SERVICE_KEY
    };
    if (options.authHeader) {
      headers['Authorization'] = options.authHeader;
    }

    const res = await fetch(url, {
      method: options.method || 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(options.timeoutMs ?? 4000)
    });

    if (!res.ok) {
      return null;
    }
    return (await res.json()) as T;
  } catch (err: any) {
    console.warn(`[ServiceClients] HTTP ${options.method || 'GET'} ${url} failed:`, err?.message || err);
    return null;
  }
}

/**
 * Normalizes heterogeneous API envelope shapes (`data`, `items`, `rows`,
 * `transactions`, `employees`, or bare array) into a flat array.
 *
 * @param payload - Raw JSON response from a sibling microservice.
 * @returns Extracted array, or `[]` if no array property is present.
 */
function extractArray(payload: any): any[] {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload.data)) return payload.data;
  if (Array.isArray(payload.items)) return payload.items;
  if (Array.isArray(payload.rows)) return payload.rows;
  if (Array.isArray(payload.transactions)) return payload.transactions;
  if (Array.isArray(payload.employees)) return payload.employees;
  return [];
}

// ============================================================================
// ORG & IAM SERVICES (Branches, Users, RBAC Permissions)
// ============================================================================

/**
 * Fetches the organization's branch directory from `imago-org-service`.
 *
 * @param authHeader - Optional `Authorization` header to forward.
 * @param forceRefresh - When `true`, bypasses the 60s local cache.
 * @returns Array of branch records.
 */
export async function fetchOrgBranches(authHeader?: string, forceRefresh: boolean = false): Promise<any[]> {
  if (!forceRefresh) {
    const cached = getCached<any[]>('org:branches');
    if (cached && cached.length > 0) return cached;
  }
  const res = await fetchJson<any>(`${ORG_SERVICE_URL}/api/org/internal/branches`, { authHeader });
  const rows = extractArray(res);
  if (rows.length > 0) {
    return setCached('org:branches', rows, CACHE_TTL_MS);
  }
  return rows;
}

/**
 * Case-insensitively matches a branch by its UUID `id` or short `code`.
 *
 * @param branches - Branch directory array returned by `fetchOrgBranches`.
 * @param branchIdOrCode - Branch UUID or branch code (e.g. `'DXB-MALL'`).
 * @returns Matching branch object, or `null` if not found.
 */
export function findBranchInList(branches: any[], branchIdOrCode: string | null | undefined): any | null {
  if (!branchIdOrCode) return null;
  const needle = String(branchIdOrCode).trim().toUpperCase();
  return (
    branches.find(
      (b) =>
        String(b.id || '').toUpperCase() === needle ||
        String(b.code || '').toUpperCase() === needle
    ) || null
  );
}

/**
 * Fetches internal user directory records from `imago-org-service`.
 *
 * @param authHeader - Optional `Authorization` header to forward.
 * @param forceRefresh - When `true`, bypasses the 60s local cache.
 * @returns Array of user records.
 */
export async function fetchOrgUsers(authHeader?: string, forceRefresh: boolean = false): Promise<any[]> {
  if (!forceRefresh) {
    const cached = getCached<any[]>('org:users');
    if (cached && cached.length > 0) return cached;
  }
  const res = await fetchJson<any>(`${ORG_SERVICE_URL}/api/org/internal/users`, { authHeader });
  const rows = extractArray(res);
  if (rows.length > 0) {
    return setCached('org:users', rows, CACHE_TTL_MS);
  }
  return rows;
}

/**
 * Case-insensitively matches a user by UUID `id` or `employee_code`.
 *
 * @param users - User directory array returned by `fetchOrgUsers`.
 * @param userIdOrCode - User UUID or employee code.
 * @returns Matching user object, or `null` if not found.
 */
export function findUserInList(users: any[], userIdOrCode: string | null | undefined): any | null {
  if (!userIdOrCode) return null;
  const needle = String(userIdOrCode).trim().toUpperCase();
  return (
    users.find(
      (u) =>
        String(u.id || '').toUpperCase() === needle ||
        String(u.employee_code || '').toUpperCase() === needle
    ) || null
  );
}

/**
 * Resolves RBAC permission codes for a set of role names via `imago-iam-service`.
 *
 * @param roles - Array of role identifiers assigned to the user.
 * @returns Array of permission code strings (cached for 60s per sorted role set).
 */
export async function fetchIamRolePermissions(roles: string[]): Promise<string[]> {
  if (!roles.length) return [];
  // Normalize key order so identical role sets share a single cache entry
  const cacheKey = `iam:perms:${roles.slice().sort().join(',')}`;
  const cached = getCached<string[]>(cacheKey);
  if (cached) return cached;
  const res = await fetchJson<any>(
    `${IAM_SERVICE_URL}/api/rbac/permissions?roles=${encodeURIComponent(roles.join(','))}`,
    { timeoutMs: 2500 }
  );
  const perms = Array.isArray(res?.data)
    ? res.data.map((p: any) => (typeof p === 'string' ? p : p.code)).filter(Boolean)
    : [];
  return setCached(cacheKey, perms, CACHE_TTL_MS);
}

// ============================================================================
// INVENTORY SERVICE (SKUs, Serialized Items, Warehouses, Purchase Orders)
// ============================================================================

/**
 * Fetches SKU catalog records from `imago-inventory-service`, optionally filtered
 * by a search query string.
 *
 * @param q - Optional search term forwarded as `?q=...`.
 * @param authHeader - Optional `Authorization` header to forward.
 * @returns Array of SKU objects.
 */
export async function fetchInventorySkus(q?: string, authHeader?: string): Promise<any[]> {
  const cacheKey = `inv:skus:${q || ''}`;
  const cached = getCached<any[]>(cacheKey);
  if (cached) return cached;
  const qs = q ? `?q=${encodeURIComponent(q)}` : '';
  const res = await fetchJson<any>(`${INVENTORY_SERVICE_URL}/api/inventory/internal/skus${qs}`, { authHeader });
  const rows = extractArray(res);
  return setCached(cacheKey, rows, CACHE_TTL_MS);
}

/**
 * Fetches serialized inventory items (IMEI/serial-tracked units) from `imago-inventory-service`.
 *
 * @param params - Optional filter by `serial` and/or `branchId`.
 * @param authHeader - Optional `Authorization` header to forward.
 * @returns Array of serialized item records.
 */
export async function fetchInventorySerializedItems(
  params: { serial?: string; branchId?: string } = {},
  authHeader?: string
): Promise<any[]> {
  const sp = new URLSearchParams();
  if (params.serial) sp.set('serial', params.serial);
  if (params.branchId) sp.set('branchId', params.branchId);
  const qs = sp.toString() ? `?${sp.toString()}` : '';
  const cacheKey = `inv:serials:${qs}`;
  const cached = getCached<any[]>(cacheKey);
  if (cached) return cached;
  const res = await fetchJson<any>(`${INVENTORY_SERVICE_URL}/api/inventory/internal/serialized-items${qs}`, { authHeader });
  const rows = extractArray(res);
  return setCached(cacheKey, rows, CACHE_TTL_MS);
}

/**
 * Fetches warehouse definitions from `imago-inventory-service`.
 *
 * @param authHeader - Optional `Authorization` header to forward.
 * @returns Array of warehouse objects.
 */
export async function fetchInventoryWarehouses(authHeader?: string): Promise<any[]> {
  const cached = getCached<any[]>('inv:warehouses');
  if (cached) return cached;
  const res = await fetchJson<any>(`${INVENTORY_SERVICE_URL}/api/inventory/internal/warehouses`, { authHeader });
  const rows = extractArray(res);
  return setCached('inv:warehouses', rows, CACHE_TTL_MS);
}

/**
 * Fetches purchase orders from `imago-inventory-service`.
 *
 * @param authHeader - Optional `Authorization` header to forward.
 * @returns Array of purchase order records.
 */
export async function fetchInventoryPurchaseOrders(authHeader?: string): Promise<any[]> {
  const cached = getCached<any[]>('inv:pos');
  if (cached) return cached;
  const res = await fetchJson<any>(`${INVENTORY_SERVICE_URL}/api/inventory/purchase-orders`, { authHeader });
  const rows = extractArray(res);
  return setCached('inv:pos', rows, CACHE_TTL_MS);
}

// ============================================================================
// HR SERVICE (Employees, Brand Partners, Shifts)
// ============================================================================

/**
 * Fetches employee records from `imago-hr-service`.
 *
 * @param authHeader - Optional `Authorization` header to forward.
 * @returns Array of employee records.
 */
export async function fetchHrEmployees(authHeader?: string): Promise<any[]> {
  const cached = getCached<any[]>('hr:employees');
  if (cached) return cached;
  const res = await fetchJson<any>(`${HR_SERVICE_URL}/api/hr/employees`, { authHeader });
  const rows = extractArray(res);
  return setCached('hr:employees', rows, CACHE_TTL_MS);
}

/**
 * Fetches brand partner records from `imago-hr-service`.
 *
 * @param authHeader - Optional `Authorization` header to forward.
 * @returns Array of brand partner records.
 */
export async function fetchHrBrands(authHeader?: string): Promise<any[]> {
  const cached = getCached<any[]>('hr:brands');
  if (cached) return cached;
  const res = await fetchJson<any>(`${HR_SERVICE_URL}/api/hr/brands`, { authHeader });
  const rows = extractArray(res);
  return setCached('hr:brands', rows, CACHE_TTL_MS);
}

/**
 * Fetches staff shift schedules from `imago-hr-service`.
 *
 * @param authHeader - Optional `Authorization` header to forward.
 * @returns Array of shift records.
 */
export async function fetchHrShifts(authHeader?: string): Promise<any[]> {
  const cached = getCached<any[]>('hr:shifts');
  if (cached) return cached;
  const res = await fetchJson<any>(`${HR_SERVICE_URL}/api/hr/shifts`, { authHeader });
  const rows = extractArray(res);
  return setCached('hr:shifts', rows, CACHE_TTL_MS);
}

// ============================================================================
// POS SERVICE (Transactions, Registers, Shifts)
// ============================================================================

/**
 * Fetches POS transaction/event records from `imago-pos-service`.
 *
 * @param params - Key-value query parameters forwarded to `/api/pos/events`.
 * @param authHeader - Optional `Authorization` header to forward.
 * @returns Array of POS transaction/event records.
 */
export async function fetchPosTransactions(
  params: Record<string, string> = {},
  authHeader?: string
): Promise<any[]> {
  const sp = new URLSearchParams(params);
  const qs = sp.toString() ? `?${sp.toString()}` : '';
  const cacheKey = `pos:txns:${qs}`;
  const cached = getCached<any[]>(cacheKey);
  if (cached) return cached;
  const res = await fetchJson<any>(`${POS_SERVICE_URL}/api/pos/events${qs}`, { authHeader });
  const rows = extractArray(res);
  return setCached(cacheKey, rows, CACHE_TTL_MS);
}

/**
 * Fetches POS register definitions from `imago-pos-service`.
 *
 * @param authHeader - Optional `Authorization` header to forward.
 * @returns Array of register objects.
 */
export async function fetchPosRegisters(authHeader?: string): Promise<any[]> {
  const cached = getCached<any[]>('pos:registers');
  if (cached) return cached;
  const res = await fetchJson<any>(`${POS_SERVICE_URL}/api/pos/registers`, { authHeader });
  const rows = extractArray(res);
  return setCached('pos:registers', rows, CACHE_TTL_MS);
}

/**
 * Fetches POS shift records from `imago-pos-service`.
 *
 * @param authHeader - Optional `Authorization` header to forward.
 * @returns Array of POS shift objects.
 */
export async function fetchPosShifts(authHeader?: string): Promise<any[]> {
  const cached = getCached<any[]>('pos:shifts');
  if (cached) return cached;
  const res = await fetchJson<any>(`${POS_SERVICE_URL}/api/pos/shifts`, { authHeader });
  const rows = extractArray(res);
  return setCached('pos:shifts', rows, CACHE_TTL_MS);
}

// ============================================================================
// NPL SERVICE (VIP Clients)
// ============================================================================

/**
 * Fetches VIP / pre-order client profiles from `imago-npl-service`.
 * Routes to the phone lookup endpoint when `params.phone` is provided.
 *
 * @param params - Optional `branchId` and/or `phone` lookup filter.
 * @param authHeader - Optional `Authorization` header to forward.
 * @returns Array of matching VIP client records.
 */
export async function fetchNplVipClients(
  params: { branchId?: string; phone?: string } = {},
  authHeader?: string
): Promise<any[]> {
  const sp = new URLSearchParams();
  if (params.branchId) sp.set('branchId', params.branchId);
  if (params.phone) sp.set('phone', params.phone);
  const qs = sp.toString() ? `?${sp.toString()}` : '';
  const cacheKey = `npl:vips:${qs}`;
  const cached = getCached<any[]>(cacheKey);
  if (cached) return cached;
  const endpoint = params.phone
    ? `${NPL_SERVICE_URL}/api/npl/preorders/clients/lookup${qs}`
    : `${NPL_SERVICE_URL}/api/npl/preorders/clients${qs}`;
  const res = await fetchJson<any>(endpoint, { authHeader });
  // Lookup endpoint may return a single object in res.data rather than an array
  const rows = Array.isArray(res?.data) ? res.data : res?.data ? [res.data] : extractArray(res);
  return setCached(cacheKey, rows, CACHE_TTL_MS);
}

// ============================================================================
// EVENT BUS (Cross-Service Domain Events)
// ============================================================================

/**
 * Publishes a cross-service domain event on the shared IMAGO event bus.
 * Fails silently with a warning if Redis/event-bus is unavailable.
 *
 * @param eventKey - Domain event topic/key (e.g. `'WALKIN_CREATED'`).
 * @param payload - Serializable event payload.
 */
export function emitDomainEvent(eventKey: string, payload: Record<string, any>): void {
  try {
    const { getEventBus } = require('@image-mobiles-and-computers/event-bus');
    void getEventBus().publish(eventKey, payload);
  } catch (err: any) {
    console.warn(`[ServiceClients] emitDomainEvent(${eventKey}) skipped:`, err?.message || err);
  }
}
