/**
 * @module PresenceService
 * @description Synthesizes real-time showroom floor staff presence by combining HR employee
 * rosters, brand-specialist assignments, local floor status (`retail_staff_floor_status`),
 * and active `ENGAGED` walk-in sessions.
 *
 * Key Exports:
 * - `FloorStaffStatus` interface
 * - `PresenceSummary` interface
 * - `PresenceService` class (`getBranchFloorPresence`, `updateStaffStatus`)
 *
 * DB Tables / Schemas Touched:
 * - `retail_brand_specialist_assignments`, `retail_staff_floor_status`, `retail_walkin_sessions`
 *
 * Service Dependencies:
 * - `fetchHrEmployees`, `fetchHrBrands`, `fetchOrgUsers`, `fetchOrgBranches`, `findBranchInList`, `findUserInList`
 */
import { pool } from '../../config/db';
import {
  fetchHrEmployees,
  fetchHrBrands,
  fetchOrgUsers,
  fetchOrgBranches,
  findBranchInList,
  findUserInList
} from '../../utils/serviceClients';

/** Real-time floor presence record for a single showroom staff member. */
export interface FloorStaffStatus {
  employee_id: string;
  employee_code: string;
  branch_id: string;
  branch_name?: string;
  full_name: string;
  designation: string;
  employment_type: string;
  brand_partner_id: string | null;
  brand_name: string | null;
  current_status: 'AVAILABLE' | 'ENGAGED' | 'ON_BREAK' | 'LOGGED_OUT';
  floor_zone: string | null;
  current_walkin_session_id: string | null;
  active_customer_name: string | null;
  active_session_number: string | null;
  status_updated_at: string;
  elapsed_minutes: number;
}

/** Aggregated branch-level floor presence summary with availability counts by role/zone. */
export interface PresenceSummary {
  branch_id: string;
  branch_name?: string;
  total_on_duty: number;
  available_count: number;
  engaged_count: number;
  on_break_count: number;
  logged_out_count: number;
  smartphone_promoters_available: number;
  laptop_specialists_available: number;
  audio_reps_available: number;
  service_techs_available: number;
  staff: FloorStaffStatus[];
}

/** Service for querying and updating live showroom floor staff presence. */
export class PresenceService {
  /**
   * Retrieves real-time floor staff presence for a branch (or all branches) by synthesizing
   * HR on-duty records with footfall floor status and active walk-in sessions.
   *
   * @param branchId - Optional branch UUID or `'ALL'` for network-wide presence
   * @returns `PresenceSummary` with per-staff status sorted by branch, role rank, and name
   */
  public static async getBranchFloorPresence(branchId?: string | null): Promise<PresenceSummary> {
    const connection = await pool.getConnection();
    try {
      const isSpecificBranch = branchId && branchId !== 'ALL' && branchId !== 'undefined' && branchId !== 'null';

      // 1. Fetch retail employees from HR service + user identity + branch + local floor status
      const [allEmployees, brands, users, branches, [saRows], [sfsRows], [wsRows]]: any = await Promise.all([
        fetchHrEmployees(),
        fetchHrBrands(),
        fetchOrgUsers(),
        fetchOrgBranches(),
        connection.query('SELECT employee_id, brand_id, brand_name FROM retail_brand_specialist_assignments WHERE is_active = 1'),
        connection.query('SELECT employee_id, current_status, floor_zone, current_walkin_session_id, status_updated_at FROM retail_staff_floor_status'),
        connection.query("SELECT id, customer_name, session_number, engaged_at FROM retail_walkin_sessions WHERE status = 'ENGAGED'")
      ]);

      const brandMap = new Map<string, string>(brands.map((b: any) => [b.id, b.brand_name || b.name]));
      const saMap = new Map<string, any>(saRows.map((sa: any) => [sa.employee_id, sa]));
      const sfsMap = new Map<string, any>(sfsRows.map((sfs: any) => [sfs.employee_id, sfs]));
      const wsMap = new Map<string, any>(wsRows.map((ws: any) => [ws.id, ws]));

      /** Active retail HR employee rows enriched with branch, brand, floor status, and active session elapsed time. */
      const hrRows = allEmployees
        .filter((e: any) => {
          if (e.division && e.division !== 'RETAIL') return false;
          if (e.status && e.status !== 'ACTIVE') return false;
          if (isSpecificBranch && e.branch_id !== branchId) return false;
          return true;
        })
        .map((e: any) => {
          const user = findUserInList(users, e.user_id);
          const branch = findBranchInList(branches, e.branch_id);
          const sa = saMap.get(e.user_id);
          const sfs = sfsMap.get(e.id);
          const ws = sfs?.current_walkin_session_id ? wsMap.get(sfs.current_walkin_session_id) : null;
          const refTime = ws?.engaged_at || sfs?.status_updated_at;
          const elapsedMinutes = refTime ? Math.floor((Date.now() - new Date(refTime).getTime()) / 60000) : 0;

          return {
            employee_id: e.id,
            employee_code: e.employee_code,
            branch_id: e.branch_id,
            branch_name: branch?.name || 'Showroom Branch',
            designation: e.designation,
            employment_type: e.employment_type,
            brand_partner_id: sa?.brand_id || e.brand_partner_id,
            brand_name: sa?.brand_name || brandMap.get(e.brand_partner_id) || null,
            full_name: user?.full_name || e.full_name,
            user_email: user?.email || e.email,
            current_status: sfs?.current_status || 'AVAILABLE',
            floor_zone: sfs?.floor_zone || 'Main Showroom Floor',
            current_walkin_session_id: sfs?.current_walkin_session_id || null,
            status_updated_at: sfs?.status_updated_at || null,
            active_customer_name: ws?.customer_name || null,
            active_session_number: ws?.session_number || null,
            elapsed_minutes: elapsedMinutes
          };
        })
        .sort((a: any, b: any) => {
          const bCmp = String(a.branch_name).localeCompare(String(b.branch_name));
          if (bCmp !== 0) return bCmp;
          /**
           * Assigns a display sort rank by staff role (1 = brand promoter, 2 = sales, 3 = technician, 4 = other).
           *
           * @param r - Enriched staff row
           * @returns Numeric sort priority
           */
          const rank = (r: any) =>
            r.employment_type === 'BRAND_PROMOTER' ? 1 :
            String(r.designation || '').includes('Sales') ? 2 :
            String(r.designation || '').includes('Technician') ? 3 : 4;
          const rCmp = rank(a) - rank(b);
          if (rCmp !== 0) return rCmp;
          return String(a.full_name || '').localeCompare(String(b.full_name || ''));
        });

      /** Normalized `FloorStaffStatus` list with active walk-in sessions reflected as `ENGAGED`. */
      const staffList: FloorStaffStatus[] = hrRows.map((r: any) => {
        let status = r.current_status || 'AVAILABLE';
        // If an active session is linked and status is not ON_BREAK, mark as ENGAGED
        if (r.current_walkin_session_id && r.active_session_number && status !== 'ON_BREAK') {
          status = 'ENGAGED';
        }

        return {
          employee_id: r.employee_id,
          employee_code: r.employee_code || 'EMP',
          branch_id: r.branch_id,
          branch_name: r.branch_name,
          full_name: r.full_name || 'Staff Member',
          designation: r.designation || 'Sales Associate',
          employment_type: r.employment_type || 'FULL_TIME_INTERNAL',
          brand_partner_id: r.brand_partner_id || null,
          brand_name: r.brand_name || null,
          current_status: status,
          floor_zone: r.floor_zone || 'Floor Aisle',
          current_walkin_session_id: r.current_walkin_session_id || null,
          active_customer_name: r.active_customer_name || null,
          active_session_number: r.active_session_number || null,
          status_updated_at: r.status_updated_at || new Date().toISOString(),
          elapsed_minutes: Math.max(0, Number(r.elapsed_minutes) || 0)
        };
      });

      // 2. Compute aggregate metrics
      /** Staff members currently marked as `AVAILABLE` on the floor. */
      const available = staffList.filter(s => s.current_status === 'AVAILABLE');
      /** Staff members currently `ENGAGED` with a walk-in shopper. */
      const engaged = staffList.filter(s => s.current_status === 'ENGAGED');
      /** Staff members currently `ON_BREAK`. */
      const onBreak = staffList.filter(s => s.current_status === 'ON_BREAK');
      /** Staff members currently `LOGGED_OUT`. */
      const loggedOut = staffList.filter(s => s.current_status === 'LOGGED_OUT');

      const smartphonePromotersAvailable = available.filter(s => 
        s.employment_type === 'BRAND_PROMOTER' || s.floor_zone?.toLowerCase().includes('phone')
      ).length;

      const laptopSpecialistsAvailable = available.filter(s => 
        s.floor_zone?.toLowerCase().includes('laptop') || s.designation.toLowerCase().includes('laptop')
      ).length;

      const audioRepsAvailable = available.filter(s => 
        s.floor_zone?.toLowerCase().includes('audio')
      ).length;

      const serviceTechsAvailable = available.filter(s => 
        s.designation.toLowerCase().includes('technician') || s.floor_zone?.toLowerCase().includes('service')
      ).length;

      return {
        branch_id: branchId || 'ALL',
        branch_name: isSpecificBranch ? (staffList[0]?.branch_name || 'Showroom Branch') : 'All Showrooms',
        total_on_duty: staffList.length,
        available_count: available.length,
        engaged_count: engaged.length,
        on_break_count: onBreak.length,
        logged_out_count: loggedOut.length,
        smartphone_promoters_available: smartphonePromotersAvailable,
        laptop_specialists_available: laptopSpecialistsAvailable,
        audio_reps_available: audioRepsAvailable,
        service_techs_available: serviceTechsAvailable,
        staff: staffList
      };
    } finally {
      connection.release();
    }
  }

  /**
   * Manually updates (upserts) the floor presence status of a staff member in `retail_staff_floor_status`.
   *
   * @param employeeId - HR employee UUID
   * @param branchId - Showroom branch UUID
   * @param status - Target floor status (`AVAILABLE`, `ENGAGED`, `ON_BREAK`, or `LOGGED_OUT`)
   * @param walkinSessionId - Optional active walk-in session UUID when `ENGAGED`
   * @param floorZone - Optional showroom zone label
   */
  public static async updateStaffStatus(
    employeeId: string,
    branchId: string,
    status: 'AVAILABLE' | 'ENGAGED' | 'ON_BREAK' | 'LOGGED_OUT',
    walkinSessionId?: string | null,
    floorZone?: string | null
  ): Promise<void> {
    const connection = await pool.getConnection();
    try {
      await connection.query(`
        INSERT INTO retail_staff_floor_status (
          employee_id, branch_id, current_status, current_walkin_session_id, floor_zone
        ) VALUES (?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          current_status = VALUES(current_status),
          current_walkin_session_id = VALUES(current_walkin_session_id),
          floor_zone = COALESCE(VALUES(floor_zone), floor_zone),
          status_updated_at = NOW()
      `, [
        employeeId,
        branchId,
        status,
        walkinSessionId || null,
        floorZone || null
      ]);
    } finally {
      connection.release();
    }
  }
}
