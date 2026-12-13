import { Request } from 'express';

export const ORG_SERVICE_URL = process.env.ORG_SERVICE_URL || 'http://127.0.0.1:4002';
export const INVENTORY_SERVICE_URL = process.env.INVENTORY_SERVICE_URL || 'http://127.0.0.1:4013';
export const HR_SERVICE_URL = process.env.HR_SERVICE_URL || 'http://127.0.0.1:4007';
export const POS_SERVICE_URL = process.env.POS_SERVICE_URL || 'http://127.0.0.1:4008';
export const NPL_SERVICE_URL = process.env.NPL_SERVICE_URL || 'http://127.0.0.1:4010';
export const IAM_SERVICE_URL = process.env.IAM_SERVICE_URL || 'http://127.0.0.1:4001';

const INTERNAL_SERVICE_KEY = process.env.IMAGO_INTERNAL_SERVICE_KEY || 'imago_internal_service_key_2026';
const CACHE_TTL_MS = 60_000;

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry<any>>();

function getCached<T>(key: string): T | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.data as T;
}

function setCached<T>(key: string, data: T, ttlMs: number = CACHE_TTL_MS): T {
  if (Array.isArray(data) && data.length === 0) return data;
  cache.set(key, { data, expiresAt: Date.now() + ttlMs });
  return data;
}

export function extractAuthHeader(req?: Request): string | undefined {
  const auth = req?.headers?.authorization;
  return typeof auth === 'string' && auth.trim() ? auth.trim() : undefined;
}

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

export async function fetchIamRolePermissions(roles: string[]): Promise<string[]> {
  if (!roles.length) return [];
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

export async function fetchInventorySkus(q?: string, authHeader?: string): Promise<any[]> {
  const cacheKey = `inv:skus:${q || ''}`;
  const cached = getCached<any[]>(cacheKey);
  if (cached) return cached;
  const qs = q ? `?q=${encodeURIComponent(q)}` : '';
  const res = await fetchJson<any>(`${INVENTORY_SERVICE_URL}/api/inventory/internal/skus${qs}`, { authHeader });
  const rows = extractArray(res);
  return setCached(cacheKey, rows, CACHE_TTL_MS);
}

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

export async function fetchInventoryWarehouses(authHeader?: string): Promise<any[]> {
  const cached = getCached<any[]>('inv:warehouses');
  if (cached) return cached;
  const res = await fetchJson<any>(`${INVENTORY_SERVICE_URL}/api/inventory/internal/warehouses`, { authHeader });
  const rows = extractArray(res);
  return setCached('inv:warehouses', rows, CACHE_TTL_MS);
}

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

export async function fetchHrEmployees(authHeader?: string): Promise<any[]> {
  const cached = getCached<any[]>('hr:employees');
  if (cached) return cached;
  const res = await fetchJson<any>(`${HR_SERVICE_URL}/api/hr/employees`, { authHeader });
  const rows = extractArray(res);
  return setCached('hr:employees', rows, CACHE_TTL_MS);
}

export async function fetchHrBrands(authHeader?: string): Promise<any[]> {
  const cached = getCached<any[]>('hr:brands');
  if (cached) return cached;
  const res = await fetchJson<any>(`${HR_SERVICE_URL}/api/hr/brands`, { authHeader });
  const rows = extractArray(res);
  return setCached('hr:brands', rows, CACHE_TTL_MS);
}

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

export async function fetchPosRegisters(authHeader?: string): Promise<any[]> {
  const cached = getCached<any[]>('pos:registers');
  if (cached) return cached;
  const res = await fetchJson<any>(`${POS_SERVICE_URL}/api/pos/registers`, { authHeader });
  const rows = extractArray(res);
  return setCached('pos:registers', rows, CACHE_TTL_MS);
}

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
  const rows = Array.isArray(res?.data) ? res.data : res?.data ? [res.data] : extractArray(res);
  return setCached(cacheKey, rows, CACHE_TTL_MS);
}

// ============================================================================
// EVENT BUS (Cross-Service Domain Events)
// ============================================================================

export function emitDomainEvent(eventKey: string, payload: Record<string, any>): void {
  try {
    const { getEventBus } = require('@image-mobiles-and-computers/event-bus');
    void getEventBus().publish(eventKey, payload);
  } catch (err: any) {
    console.warn(`[ServiceClients] emitDomainEvent(${eventKey}) skipped:`, err?.message || err);
  }
}
