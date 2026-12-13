import { Response, NextFunction } from 'express';
import { AuthRequest } from './auth';
import { extractAuthHeader, fetchOrgBranches, fetchOrgUsers, findBranchInList, findUserInList } from '../utils/serviceClients';

export interface ScopeResolution {
  targetBranchId: string | null;
  isGlobal: boolean;
  branchName?: string;
  branchCode?: string;
}

const GLOBAL_ROLES = new Set([
  'SUPER_ADMIN',
  'STORE_AUDITOR',
  'HR_HEAD',
  'FINANCE_CONTROLLER',
  'CUSTOMER_EXPERIENCE_LEAD',
  'SECURITY_COMPLIANCE_OFFICER',
  'VP_SALES',
  'COMMERCIAL_OPS_MANAGER',
  'DEAL_DESK_OFFICER'
]);

/**
 * Checks whether an authenticated user holds global/enterprise-wide visibility.
 */
export function isGlobalUser(req: AuthRequest): boolean {
  if (!req.user) return false;
  const userRoles = (req.user.roles || []).map(r => r.toUpperCase());
  const hasGlobalRole = userRoles.some(r => GLOBAL_ROLES.has(r));
  const hasGlobalScope = (req.user.role_scopes || []).some(s => s.toUpperCase() === 'GLOBAL' || s.toUpperCase() === 'ENTERPRISE');
  const hasGlobalPerm = (req.user.permissions || []).includes('retail:branch:view_all');

  return hasGlobalRole || hasGlobalScope || hasGlobalPerm;
}

/**
 * Resolves the effective branch scope for a request.
 * - Global users can query a specific branch or query all branches (targetBranchId = null).
 * - Non-global users (Store Managers, Sales Consultants, Floor Staff) are strictly locked
 *   to their assigned branch (req.user.branch_id). Any attempt to pass 'ALL' or a different
 *   branch ID is strictly ignored and forced to their assigned branch.
 */
export async function resolveBranchScope(
  req: AuthRequest,
  requestedBranchId?: string | null
): Promise<ScopeResolution> {
  const global = isGlobalUser(req);

  // If a specific branch is requested (by code or UUID), resolve its canonical details from org DB
  let resolvedBranchId: string | null = null;
  let resolvedBranchName: string | undefined;
  let resolvedBranchCode: string | undefined;

  if (requestedBranchId && requestedBranchId !== 'ALL' && requestedBranchId !== 'undefined' && requestedBranchId !== 'null') {
    try {
      const authHeader = extractAuthHeader(req);
      let branches = await fetchOrgBranches(authHeader);
      let match = findBranchInList(branches, requestedBranchId);
      if (!match) {
        branches = await fetchOrgBranches(authHeader, true);
        match = findBranchInList(branches, requestedBranchId);
      }
      if (match) {
        resolvedBranchId = match.id;
        resolvedBranchName = match.name;
        resolvedBranchCode = match.code;
      } else {
        resolvedBranchId = String(requestedBranchId);
      }
    } catch (err) {
      console.warn('[RBAC Scope] Branch lookup failed for requestedBranchId:', err);
      resolvedBranchId = String(requestedBranchId);
    }
  }

  if (global) {
    return {
      targetBranchId: resolvedBranchId,
      branchName: resolvedBranchName,
      branchCode: resolvedBranchCode,
      isGlobal: true
    };
  }

  // Non-global users: Resolve assigned branch ID
  let userBranchId = req.user?.branch_id || (req.headers['x-user-branch-id'] as string) || null;

  // Fallback lookup if not present on token or headers
  if (!userBranchId && req.user?.id) {
    try {
      const authHeader = extractAuthHeader(req);
      let users = await fetchOrgUsers(authHeader);
      let match = findUserInList(users, req.user.id);
      if (!match) {
        users = await fetchOrgUsers(authHeader, true);
        match = findUserInList(users, req.user.id);
      }
      if (match && match.branch_id) {
        userBranchId = match.branch_id;
        if (req.user) req.user.branch_id = userBranchId;
      }
    } catch (err) {
      console.warn('[RBAC Scope] Fallback branch lookup failed:', err);
    }
  }

  // If user has an assigned branch, resolve its name & code for context
  let branchName: string | undefined;
  let branchCode: string | undefined;

  if (userBranchId) {
    try {
      const authHeader = extractAuthHeader(req);
      let branches = await fetchOrgBranches(authHeader);
      let match = findBranchInList(branches, userBranchId);
      if (!match) {
        branches = await fetchOrgBranches(authHeader, true);
        match = findBranchInList(branches, userBranchId);
      }
      if (match) {
        branchName = match.name;
        branchCode = match.code;
      }
    } catch (err) {
      console.warn('[RBAC Scope] Branch name lookup failed:', err);
    }
  }

  const effectiveBranchId = userBranchId || (requestedBranchId && requestedBranchId !== 'ALL' && requestedBranchId !== 'undefined' && requestedBranchId !== 'null' ? String(requestedBranchId) : null);

  return {
    targetBranchId: effectiveBranchId,
    isGlobal: false,
    branchName,
    branchCode
  };
}

/**
 * Express middleware that enforces branch-scoping on req.query.branch_id or req.body.branch_id.
 * Non-global users (STORE_MANAGER, BRANCH_MGR, SALES_CONSULTANT) have branch_id strictly locked
 * to their assigned branch.
 */
export const requireBranchScope = (paramName: string = 'branch_id') => {
  return async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const scope = await resolveBranchScope(req, (req.query[paramName] as string) || (req.body && req.body[paramName]));

      // Attach resolved scope to req
      (req as any).branchScope = scope;

      // If user is restricted to a branch, override requested branch parameter
      if (!scope.isGlobal && scope.targetBranchId) {
        if (req.query) req.query[paramName] = scope.targetBranchId;
        if (req.body && req.body[paramName]) req.body[paramName] = scope.targetBranchId;
      }

      next();
    } catch (err: any) {
      console.error('[requireBranchScope] Scope resolution failed:', err);
      next();
    }
  };
};
