/**
 * @module middleware/auth
 * @description
 * Authentication and RBAC permission-enforcement Express middleware for the
 * IMAGO Footfall & Conversion Service.
 *
 * Supports dual authentication modes:
 * 1. Direct Bearer JWT verification via `@image-mobiles-and-computers/auth-sdk` (`verifyImagoToken`).
 * 2. Trusted API-gateway forwarded identity headers (`x-user-id`, `x-user-roles`,
 *    `x-user-permissions`, `x-user-branch-id`, etc.) when requests arrive through
 *    the IMAGO gateway without a raw Bearer header.
 *
 * Key exports:
 * - `AuthenticatedUser`, `AuthRequest` interfaces
 * - `authenticateJwt`: Strict authentication middleware (401 on missing/invalid auth)
 * - `optionalAuthenticateJwt`: Non-blocking middleware for public/kiosk endpoints
 * - `requirePermission`: Single permission guard (401/403)
 * - `requireAnyPermission`: Any-of permission guard (401/403)
 *
 * Database tables touched: None directly.
 *
 * Service dependencies:
 * - `@image-mobiles-and-computers/auth-sdk` for JWT signature/claim verification
 * - `imago-iam-service` (via `fetchIamRolePermissions` in `utils/serviceClients`)
 *   to hydrate role permissions when omitted from the JWT/gateway headers.
 */
import { Request, Response, NextFunction } from 'express';
import { verifyImagoToken } from '@image-mobiles-and-computers/auth-sdk';
import { fetchIamRolePermissions } from '../utils/serviceClients';

/**
 * Parses a comma-separated HTTP header value (or array of header values) into
 * a trimmed, non-empty string array.
 *
 * @param val - Raw header value from `req.headers`.
 * @returns Array of trimmed non-empty strings.
 */
function parseHeaderList(val: string | string[] | undefined): string[] {
  if (!val) return [];
  const raw = Array.isArray(val) ? val.join(',') : val;
  return raw
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

/**
 * Constructs an `AuthenticatedUser` object from trusted API-gateway headers
 * (`x-user-id`, `x-user-roles`, `x-user-permissions`, etc.).
 *
 * @param req - Incoming Express request.
 * @returns Populated `AuthenticatedUser` if `x-user-id` is a valid string; otherwise `null`.
 */
function buildUserFromGatewayHeaders(req: Request): AuthenticatedUser | null {
  const userId = req.headers['x-user-id'];
  // Require a scalar string x-user-id header before trusting gateway context
  if (!userId || typeof userId !== 'string') return null;
  const roles = parseHeaderList(req.headers['x-user-roles'] || req.headers['x-user-role']);
  const permissions = parseHeaderList(req.headers['x-user-permissions'] || req.headers['x-permissions']);
  return {
    id: userId,
    employee_code: (req.headers['x-user-employee-code'] as string) || '',
    full_name: (req.headers['x-user-name'] as string) || '',
    email: (req.headers['x-user-email'] as string) || '',
    department_id: (req.headers['x-user-dept-id'] as string) || null,
    branch_id: (req.headers['x-user-branch-id'] as string) || null,
    // Default to STAFF if gateway did not forward explicit role names
    roles: roles.length > 0 ? roles : ['STAFF'],
    role_scopes: parseHeaderList(req.headers['x-user-role-scopes']) || ['BRANCH'],
    permissions
  };
}

/**
 * Normalized user identity attached to `req.user` after authentication.
 */
export interface AuthenticatedUser {
  id: string;
  employee_code?: string;
  full_name?: string;
  email: string;
  department_id?: string | null;
  branch_id?: string | null;
  roles: string[];
  role_scopes?: string[];
  permissions: string[];
}

/**
 * Express `Request` extended with an optional `user` property populated by
 * `authenticateJwt` or `optionalAuthenticateJwt`.
 */
export interface AuthRequest extends Request {
  user?: AuthenticatedUser;
}

/**
 * Strict JWT / gateway-header authentication middleware.
 *
 * Populates `req.user` from either a `Bearer` JWT or trusted gateway headers,
 * and hydrates missing role permissions from IAM for non-`SUPER_ADMIN` users.
 *
 * @param req - Incoming Express `AuthRequest`.
 * @param res - Express `Response` (sends `401` if unauthenticated or token invalid).
 * @param next - Express `NextFunction` invoked on successful authentication.
 * @returns Promise that resolves once authentication succeeds or a `401` response is sent.
 */
export const authenticateJwt = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    // Fall back to API-gateway forwarded identity headers when Bearer token is absent
    const gatewayUser = buildUserFromGatewayHeaders(req);
    if (gatewayUser) {
      req.user = gatewayUser;
      // Hydrate permissions from IAM if the gateway omitted them (SUPER_ADMIN bypasses)
      if (req.user.permissions.length === 0 && req.user.roles.length > 0 && !req.user.roles.includes('SUPER_ADMIN')) {
        req.user.permissions = await fetchIamRolePermissions(req.user.roles);
      }
      next();
      return;
    }
    res.status(401).json({ success: false, message: 'Authentication required. Missing Bearer token.' });
    return;
  }

  const token = authHeader.split(' ')[1];
  try {
    // Verify JWT signature and decode claims via shared IMAGO Auth SDK
    const decoded = await verifyImagoToken(token);
    const headerPerms = parseHeaderList(req.headers['x-user-permissions'] || req.headers['x-permissions']);
    const headerBranchId = (req.headers['x-user-branch-id'] as string) || undefined;

    req.user = {
      id: decoded.userId || decoded.id,
      employee_code: decoded.employeeCode || decoded.employee_code || '',
      full_name: decoded.fullName || decoded.full_name || decoded.name || '',
      email: decoded.email,
      department_id: decoded.departmentId || decoded.department_id,
      branch_id: decoded.branchId || decoded.branch_id || headerBranchId,
      roles: decoded.roles || ['STAFF'],
      role_scopes: decoded.role_scopes || ['BRANCH'],
      // Prefer token permissions, falling back to gateway-forwarded permissions
      permissions: (decoded.permissions && decoded.permissions.length > 0) ? decoded.permissions : headerPerms
    };

    // Hydrate permissions from IAM if token/headers did not supply any
    if (req.user.permissions.length === 0 && req.user.roles.length > 0 && !req.user.roles.includes('SUPER_ADMIN')) {
      req.user.permissions = await fetchIamRolePermissions(req.user.roles);
    }

    next();
  } catch (error) {
    res.status(401).json({ success: false, message: 'Invalid or expired session token.' });
  }
};

/**
 * Non-blocking authentication middleware for public or kiosk-facing endpoints.
 *
 * Attempts to populate `req.user` from a `Bearer` token or gateway headers,
 * but allows the request to proceed even if authentication is absent or invalid.
 *
 * @param req - Incoming Express `AuthRequest`.
 * @param res - Express `Response`.
 * @param next - Express `NextFunction` always invoked regardless of auth outcome.
 * @returns Promise that resolves after calling `next()`.
 */
export const optionalAuthenticateJwt = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    const gatewayUser = buildUserFromGatewayHeaders(req);
    if (gatewayUser) {
      req.user = gatewayUser;
    }
    return next();
  }

  const token = authHeader.split(' ')[1];
  try {
    const decoded = await verifyImagoToken(token);

    req.user = {
      id: decoded.userId || decoded.id,
      employee_code: decoded.employeeCode || decoded.employee_code || '',
      full_name: decoded.fullName || decoded.full_name || decoded.name || '',
      email: decoded.email,
      department_id: decoded.departmentId || decoded.department_id,
      branch_id: decoded.branchId || decoded.branch_id,
      roles: decoded.roles || ['STAFF'],
      role_scopes: decoded.role_scopes || ['BRANCH'],
      permissions: decoded.permissions || []
    };
  } catch (error) {
    // Non-blocking for public or kiosk terminals
  }
  next();
};

/**
 * Middleware factory enforcing that the authenticated user possesses a specific
 * RBAC permission code (or holds the `SUPER_ADMIN` role).
 *
 * @param permissionCode - Required permission identifier (e.g. `'footfall:walkin:write'`).
 * @returns Express middleware that responds with `401` if unauthenticated or `403`
 *   if the permission is missing.
 */
export const requirePermission = (permissionCode: string) => {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, message: 'Unauthenticated.' });
      return;
    }

    // Super Admin global privilege bypass
    if (req.user.roles.includes('SUPER_ADMIN')) {
      next();
      return;
    }

    if (req.user.permissions && req.user.permissions.includes(permissionCode)) {
      next();
      return;
    }

    res.status(403).json({
      success: false,
      message: `Forbidden. Missing required privilege: [${permissionCode}]`
    });
  };
};

/**
 * Middleware factory enforcing that the authenticated user possesses at least one
 * of the supplied RBAC permission codes (or holds the `SUPER_ADMIN` role).
 *
 * @param permissionCodes - List of acceptable permission identifiers.
 * @returns Express middleware that responds with `401` if unauthenticated or `403`
 *   if none of the permissions are present.
 */
export const requireAnyPermission = (permissionCodes: string[]) => {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, message: 'Unauthenticated.' });
      return;
    }
    // Super Admin global privilege bypass
    if (req.user.roles.includes('SUPER_ADMIN')) {
      next();
      return;
    }
    const perms = req.user.permissions || [];
    if (permissionCodes.some(code => perms.includes(code))) {
      next();
      return;
    }
    res.status(403).json({
      success: false,
      message: `Forbidden. Requires one of: [${permissionCodes.join(', ')}]`
    });
  };
};
