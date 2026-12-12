import { Request, Response, NextFunction } from 'express';
import { verifyImagoToken } from '@image-mobiles-and-computers/auth-sdk';
import { fetchIamRolePermissions } from '../utils/serviceClients';

function parseHeaderList(val: string | string[] | undefined): string[] {
  if (!val) return [];
  const raw = Array.isArray(val) ? val.join(',') : val;
  return raw
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

function buildUserFromGatewayHeaders(req: Request): AuthenticatedUser | null {
  const userId = req.headers['x-user-id'];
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
    roles: roles.length > 0 ? roles : ['STAFF'],
    role_scopes: parseHeaderList(req.headers['x-user-role-scopes']) || ['BRANCH'],
    permissions
  };
}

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

export interface AuthRequest extends Request {
  user?: AuthenticatedUser;
}

export const authenticateJwt = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    const gatewayUser = buildUserFromGatewayHeaders(req);
    if (gatewayUser) {
      req.user = gatewayUser;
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
      permissions: (decoded.permissions && decoded.permissions.length > 0) ? decoded.permissions : headerPerms
    };

    if (req.user.permissions.length === 0 && req.user.roles.length > 0 && !req.user.roles.includes('SUPER_ADMIN')) {
      req.user.permissions = await fetchIamRolePermissions(req.user.roles);
    }

    next();
  } catch (error) {
    res.status(401).json({ success: false, message: 'Invalid or expired session token.' });
  }
};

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

export const requireAnyPermission = (permissionCodes: string[]) => {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, message: 'Unauthenticated.' });
      return;
    }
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
