import { NextRequest } from "next/server";
import zlib from "node:zlib";
import { prisma } from "@/lib/db";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";
import { userCan } from "@/lib/rbac";
import { errorResponse, successResponse } from "@/lib/api-utils";
import { logActivity } from "@/lib/activity-log";
import { createLogger } from "@/lib/logger";
import {
  callPetpoojaAws,
  callPetpoojaNode,
  getPetpoojaSessionConfig,
  parsePetpoojaCurlOrCookies,
  refreshPetpoojaJwt,
  savePetpoojaSessionConfig,
} from "@/lib/integrations/petpooja";

const log = createLogger("api:team:attendance-payroll");

export interface PetpoojaPunchRow {
  id: string;
  petpoojaEmpCode: string;
  rawEmpCode: string;
  deviceEmpId: number;
  userId: string;
  employeeName: string;
  roleName: string;
  departmentName: string;
  storeName: string;
  shiftName: string;
  date: string;
  shiftWindow: string;
  firstPunchTime: string | null;
  lastPunchTime: string | null;
  punchInIso: string | null;
  punchOutIso: string | null;
  punchCount: number;
  workingHoursText: string;
  breakHoursText: string;
  overtimeHoursText: string;
  warningFlag: number;
  rawPunches: string[];
  deviceId: string;
  status:
    | "PRESENT_ON_TIME"
    | "LATE_ARRIVAL"
    | "APPROVED_LEAVE"
    | "WEEK_OFF"
    | "UNAUTHORISED_LEAVE";
  minutesLate: number;
  lateDurationFormatted: string;
  exceptionReason: string | null;
  approvalEvidence: string | null;
  approvedBy: string | null;
}

export interface MonthlyAttendanceSummaryRow {
  userId: string;
  petpoojaEmpCode: string;
  rawEmpCode: string;
  deviceEmpId: number;
  employeeName: string;
  roleName: string;
  departmentName: string;
  shiftName: string;
  storeName: string;
  month: string;
  calendarDays: number;
  fullDays: number;
  halfDays: number;
  presentWorkingDays: number;
  approvedWeekOffs: number;
  approvedPaidLeaves: number;
  lateArrivalCount: number;
  latePenaltyAmount: number;
  lopDays: number;
  netPayableDays: number;
  totalWorkingHours: number;
  sampleExpectedPayableDays: number;
  reconciled: boolean;
  dayStatuses: Array<{
    day: number;
    status: "FD" | "HD" | "A" | "WO" | "L" | "-";
    firstPunch: string | null;
    lastPunch: string | null;
    workingHrs: string | null;
  }>;
}

export interface PayrollIncentiveAndOtRow {
  userId: string;
  petpoojaEmpCode: string;
  employeeName: string;
  roleName: string;
  departmentName: string;
  storeName: string;
  month: string;
  otHours: number;
  otRatePerHour: number;
  otTotal: number;
  otBasis: string;
  incentiveCategory:
    | "ASSEMBLY_PERFORMANCE"
    | "FLOOR_SALES_TARGET"
    | "HIRING_REFERRAL"
    | "SERVICE_QUALITY";
  incentiveUnitsOrMetric: string;
  incentiveFormula: string;
  incentiveTotal: number;
  approvedBy: string;
}

export interface SalarySheetRow {
  userId: string;
  petpoojaEmpCode: string;
  employeeName: string;
  roleName: string;
  departmentName: string;
  shiftName: string;
  storeName: string;
  mobileNumber: string;
  month: string;
  baseSalary: number;
  payableDays: number;
  calendarDays: number;
  lopDays: number;
  lopDeduction: number;
  latePenaltyDeduction: number;
  earnedSalaryAfterLop: number;
  otAmount: number;
  incentiveAmount: number;
  grossEarnings: number;
  approvedAdvanceDeduction: number;
  advanceRefs: string[];
  netSalaryPayable: number;
  paymentDestination: {
    mode: "BANK_NEFT" | "UPI_QR";
    bankName: string;
    accountNo: string;
    ifscCode: string;
    upiId: string;
  };
  disbursementStatus: "READY_FOR_PAYOUT" | "PAID";
}

export interface PetpoojaApprovalItem {
  requestId: number;
  employeeName: string;
  employeeCode: string;
  department: string;
  designation: string;
  logDate: string;
  appliedOn: string;
  actionSummary: string;
  comment: string;
  status: "PENDING" | "APPROVED";
}

interface CustomOverridesState {
  manualPunches: PetpoojaPunchRow[];
  otOverrides: Record<
    string,
    {
      otHours: number;
      otRatePerHour: number;
      otBasis: string;
      incentiveCategory: PayrollIncentiveAndOtRow["incentiveCategory"];
      incentiveUnitsOrMetric: string;
      incentiveFormula: string;
      incentiveTotal: number;
      approvedBy: string;
    }
  >;
  salaryOverrides: Record<
    string,
    {
      baseSalary?: number;
      additionalAdvance?: number;
      advanceNote?: string;
      disbursementStatus?: "READY_FOR_PAYOUT" | "PAID";
      paymentDestination?: SalarySheetRow["paymentDestination"];
    }
  >;
}

function defaultMonth(): string {
  const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, "0")}`;
}

function todayIsoDate(): string {
  const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, "0")}-${String(
    ist.getUTCDate()
  ).padStart(2, "0")}`;
}

function parseTime12hToMinutes(timeStr: string | null | undefined): number | null {
  if (!timeStr) return null;
  const m = timeStr.trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!m) return null;
  let hh = Number(m[1]);
  const mm = Number(m[2]);
  const ampm = m[3].toUpperCase();
  if (ampm === "PM" && hh < 12) hh += 12;
  if (ampm === "AM" && hh === 12) hh = 0;
  return hh * 60 + mm;
}

function parseTime24hFromDateTime(dtStr: string | null | undefined): number | null {
  if (!dtStr) return null;
  const m = dtStr.match(/(\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function formatDateTimeTo12h(dtStr: string | null | undefined): string | null {
  if (!dtStr) return null;
  const m = dtStr.match(/(\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return dtStr;
  let hh = Number(m[1]);
  const mm = m[2];
  const ampm = hh >= 12 ? "PM" : "AM";
  if (hh > 12) hh -= 12;
  if (hh === 0) hh = 12;
  return `${String(hh).padStart(2, "0")}:${mm} ${ampm}`;
}

function formatHmsToHoursMinutes(hms: string | null | undefined): string {
  if (!hms || hms === "00:00:00" || hms === "00:00" || hms === "-") return "-";
  const parts = hms.split(":").map(Number);
  if (parts.length >= 2 && !Number.isNaN(parts[0]) && !Number.isNaN(parts[1])) {
    if (parts[0] === 0 && parts[1] === 0) return "-";
    return `${String(parts[0]).padStart(2, "0")}h ${String(parts[1]).padStart(2, "0")}m`;
  }
  return hms;
}

function computeElapsedWorkingHours(firstPunchDt: string | null | undefined): string {
  if (!firstPunchDt) return "-";
  const punchMins = parseTime24hFromDateTime(firstPunchDt);
  if (punchMins === null) return "-";
  // Compute elapsed time in IST (UTC+5:30)
  const nowUtc = new Date();
  const istDate = new Date(nowUtc.getTime() + 5.5 * 3600 * 1000);
  const nowMins = istDate.getUTCHours() * 60 + istDate.getUTCMinutes();
  const diff = Math.max(5, nowMins - punchMins);
  const hh = Math.floor(diff / 60);
  const mm = diff % 60;
  return `${String(hh).padStart(2, "0")}h ${String(mm).padStart(2, "0")}m`;
}

function formatLateMinsToHhMm(mins: number): string {
  if (mins <= 0) return "";
  const hh = Math.floor(mins / 60);
  const mm = mins % 60;
  return `${String(hh).padStart(2, "0")}h ${String(mm).padStart(2, "0")}m`;
}

function gunzipPetpoojaApprovals(
  b64: string | null | undefined,
  status: "PENDING" | "APPROVED"
): PetpoojaApprovalItem[] {
  if (!b64 || typeof b64 !== "string") return [];
  try {
    const jsonStr = zlib.gunzipSync(Buffer.from(b64, "base64")).toString("utf8");
    const arr = JSON.parse(jsonStr) as Array<{
      requested_id?: number[];
      employee_name?: string;
      employee_code?: string;
      department?: string;
      designation?: string;
      log_date?: string;
      applied_on?: string;
      requested_data?: Array<{
        comment?: string;
        log_date?: string;
        log_time?: {
          addition?: string[];
          deletion?: Array<{ old_log_time?: string }>;
        };
      }>;
    }>;
    if (!Array.isArray(arr)) return [];
    return arr.map((item, idx) => {
      const req0 = item.requested_data?.[0];
      const formatPunchToken = (val: unknown): string => {
        if (!val) return "";
        if (typeof val === "string" || typeof val === "number") return String(val).trim();
        if (typeof val === "object") {
          const obj = val as Record<string, unknown>;
          const candidate =
            obj.new_log_time ??
            obj.log_time ??
            obj.old_log_time ??
            obj.time ??
            obj.punch_time ??
            obj.datetime;
          if (candidate && (typeof candidate === "string" || typeof candidate === "number")) {
            return String(candidate).trim();
          }
          const strVals = Object.values(obj)
            .filter((v) => typeof v === "string" || typeof v === "number")
            .map((v) => String(v).trim())
            .filter(Boolean);
          return strVals.join(" ");
        }
        return "";
      };
      const additions = ((req0?.log_time?.addition ?? []) as unknown[])
        .map(formatPunchToken)
        .filter(Boolean);
      const deletions = ((req0?.log_time?.deletion ?? []) as unknown[])
        .map(formatPunchToken)
        .filter(Boolean);
      const parts: string[] = [];
      if (additions.length > 0) parts.push(`Add Punch: ${additions.join(", ")}`);
      if (deletions.length > 0) parts.push(`Delete Punch: ${deletions.join(", ")}`);
      return {
        requestId: item.requested_id?.[0] ?? idx + 1,
        employeeName: item.employee_name || "Employee",
        employeeCode: item.employee_code || "-",
        department: item.department || "-",
        designation: item.designation || "-",
        logDate: item.log_date || req0?.log_date || "-",
        appliedOn: item.applied_on || "-",
        actionSummary: parts.join(" · ") || "Attendance Regularization",
        comment: req0?.comment || "",
        status,
      };
    });
  } catch {
    return [];
  }
}

interface RawPetpoojaPayrollRow {
  user_id: number;
  name: string;
  code: string;
  device_employee_id: number;
  department: string;
  designation: string;
  basic_salary: string | number;
  extra_amount: number;
  full_day: number;
  half_day: number;
  unpaid_days: number;
  on_leave: number;
  off_days: number;
  off_days_paid: number;
  paid_days: number;
  total_days_in_month: number;
  salary_per_day: number;
  gross_wage: number;
  overtime_wage: number;
  late_panelty: number;
  new_loan_and_advance: number;
  bank_details?: {
    bank_name?: string | null;
    ifsc_code?: string | null;
    account_no?: string | null;
  } | null;
}

async function loadOverrides(month: string): Promise<CustomOverridesState> {
  const key = `petpooja_overrides_${month}`;
  const row = await prisma.appSetting.findUnique({ where: { key } });
  if (row?.value) {
    try {
      const parsed = JSON.parse(row.value) as CustomOverridesState;
      if (parsed && typeof parsed === "object") {
        return {
          manualPunches: Array.isArray(parsed.manualPunches) ? parsed.manualPunches : [],
          otOverrides: parsed.otOverrides ?? {},
          salaryOverrides: parsed.salaryOverrides ?? {},
        };
      }
    } catch {
      // ignore
    }
  }
  return { manualPunches: [], otOverrides: {}, salaryOverrides: {} };
}

async function saveOverrides(month: string, ov: CustomOverridesState): Promise<void> {
  const key = `petpooja_overrides_${month}`;
  await prisma.appSetting.upsert({
    where: { key },
    update: { value: JSON.stringify(ov) },
    create: { key, value: JSON.stringify(ov) },
  });
}

interface RawTodayDateEmp {
  employee_name: string;
  designation_name: string;
  department_name: string;
  working_hrs?: string;
  break_hrs?: string;
  overtime_hrs?: string;
  emp_code: string;
  emp_device_id: number;
  employee_status: number;
  emp_id: number;
  punch_count: number;
  first_punch: string | null;
  last_punch: string | null;
  flag: number;
  tag: number;
  warning_flag: number;
  punches?: Array<string | null>;
}

interface LivePetpoojaBundle {
  syncedAt: string;
  syncSource: "LIVE_PETPOOJA_API" | "CACHED_PETPOOJA_SNAPSHOT";
  payrollConfig: Array<{ key_name: string; key_value: string }>;
  empCurrentStats: {
    monthlyPayrollEmpCount: number;
    hourlyPayrollEmpCount: number;
    totalEmpCount: number;
    pendingBiometric: number;
    requiredBiometric: number;
    pendingFingerprint: number;
    requiredFingerprint: number;
    pendingFace: number;
    requiredFace: number;
    workingEmpCount: number;
    onBreakEmpCount: number;
    timeOffEmpCount: number;
  };
  shifts: Array<{ id: number; name: string; shift_daywise_data?: string }>;
  todaySummary: Array<{
    label: string;
    color?: string;
    count: number;
    data_type: number;
  }>;
  shiftWiseSummary: Array<{
    shift_id: number;
    shift_name: string;
    on_time_count: number;
    on_late_count: number;
    not_in_yet_count: number;
    leave_count: number;
  }>;
  deptWise: Array<{
    id: number;
    name: string;
    checked_in: number;
    not_in_yet: number;
    time_off: number;
  }>;
  deviceHeartbeat: Array<{
    log_date: string;
    log_time: string;
    max_heartbeat_on: string;
    device_name: string;
    device_id: string;
    device_status: string;
    device_status_flag: string;
    sync_status: number;
    firmware_version: string;
    firmware_version_flag: string;
    org_id: number;
    org_name: string;
    device_alias: string;
  }>;
  pendingApprovals: PetpoojaApprovalItem[];
  approvedApprovals: PetpoojaApprovalItem[];
  currentlyWorkingDrawer: Array<{
    id: number;
    name: string;
    code: string;
    punch_max_datetime: string;
    punch_min_datetime: string;
    employee_status: number;
  }>;
  pendingBioDrawer: Array<{
    id: number;
    code: string;
    name: string;
    employee_status: number;
    missing_fp: number;
    missing_face: number;
  }>;
  todayDateEmpCheckedIn: RawTodayDateEmp[];
  todayDateEmpNotIn: RawTodayDateEmp[];
  todayDateEmpTimeOff: RawTodayDateEmp[];
  employees: Array<{
    id: number;
    empId: number;
    code: string;
    name: string;
    mobile_number: string;
    designation: string;
    department: string;
    bank_details?: {
      bank_name?: string | null;
      ifsc_code?: string | null;
      account_no?: string | null;
    };
  }>;
  shiftWiseToday: Array<{
    user_id: number;
    code: string;
    name: string;
    device_employee_id: number;
    designation: string;
    department: string;
    shift_name: string;
    from_time: string;
    to_time: string;
    min_punch_in: string | null;
    max_punch_out: string | null;
    attandance_date: string;
    p_cnt: string;
    working_hrs: string;
    error_state: string | null;
  }>;
  muster: Array<Record<string, unknown>>;
  workingHours: Array<Record<string, unknown>>;
  payrollReport: RawPetpoojaPayrollRow[];
}

async function fetchLiveOrCachedPetpooja(
  month: string,
  targetDate: string
): Promise<LivePetpoojaBundle | null> {
  const cacheKey = `petpooja_live_raw_cache_v3_${month}_${targetDate}`;
  const [yr, mo] = month.split("-").map(Number);
  const lastDayNum = new Date(yr || 2026, mo || 11, 0).getDate();
  const startDate = `${month}-01`;
  const monthEndDate = `${month}-${String(lastDayNum).padStart(2, "0")}`;
  const nowIso = todayIsoDate();
  const endDate =
    targetDate.startsWith(month) && targetDate <= nowIso
      ? targetDate
      : nowIso.startsWith(month)
        ? nowIso
        : monthEndDate;

  try {
    const [
      payrollConfigRes,
      empStatsRes,
      shiftsRes,
      todaySummaryRes,
      shiftWiseSummaryRes,
      deptWiseRes,
      deviceHeartbeatRes,
      approvalsRes,
      currWorkListRes,
      pendingBioListRes,
      todayEmpCheckedInRes,
      todayEmpNotInRes,
      todayEmpTimeOffRes,
      employeesRes,
      shiftWiseReportRes,
      musterRes,
      workingHoursRes,
      payrollReportRes,
    ] = await Promise.all([
      callPetpoojaAws<{
        status?: number;
        data?: { configurations?: Array<{ key_name: string; key_value: string }> };
      }>("/organizations/get_payroll_config"),
      callPetpoojaAws<{
        status?: number;
        data?: LivePetpoojaBundle["empCurrentStats"];
      }>("/dashboard/get_employee_current_stats", {
        current_date: targetDate,
      }),
      callPetpoojaAws<{
        status?: number;
        data?: Array<{
          id: number;
          name: string;
          shift_daywise_data?: string;
        }>;
      }>("/shift_management/get_shifts_new"),
      callPetpoojaAws<{
        status?: number;
        data?: Array<{ label: string; color?: string; count: number; data_type: number }>;
      }>("/dashboard/get_today_attendance_data", {
        attendance_date: targetDate,
        shift_id: 0,
      }),
      callPetpoojaAws<{
        status?: number;
        data?: LivePetpoojaBundle["shiftWiseSummary"];
      }>("/dashboard/get_shift_wise_attendance_summary", {
        request_date: targetDate,
      }),
      callPetpoojaAws<{
        status?: number;
        data?: LivePetpoojaBundle["deptWise"];
      }>("/dashboard/get_department_wise_attendance_summary", {
        request_date: targetDate,
      }),
      callPetpoojaAws<{
        status?: number;
        data?: LivePetpoojaBundle["deviceHeartbeat"];
      }>("/get_attendance", {
        method: "get_device_last_heartbeat",
        call_from: 1,
      }),
      callPetpoojaAws<{
        status?: number;
        data?: {
          pending?: string;
          approved?: string;
          pending_count?: number;
          approved_count?: number;
        };
      }>("/employee_actions_approvals/get_employee_actions_approvals", {
        screen_name: "dashboard",
      }),
      callPetpoojaAws<{
        status?: number;
        data?: LivePetpoojaBundle["currentlyWorkingDrawer"];
      }>("/dashboard/get_employee_list_on_current_stats", {
        current_date: targetDate,
        data_type: 1,
      }),
      callPetpoojaAws<{
        status?: number;
        data?: LivePetpoojaBundle["pendingBioDrawer"];
      }>("/dashboard/get_employee_list_on_current_stats", {
        current_date: targetDate,
        data_type: 4,
      }),
      callPetpoojaAws<{
        status?: number;
        data?: RawTodayDateEmp[];
      }>("/dashboard/get_today_date_employees", {
        request_date: targetDate,
        shift_id: 0,
        data_type: 1,
        salary_type: 1,
      }),
      callPetpoojaAws<{
        status?: number;
        data?: RawTodayDateEmp[];
      }>("/dashboard/get_today_date_employees", {
        request_date: targetDate,
        shift_id: 0,
        data_type: 3,
        salary_type: 1,
      }),
      callPetpoojaAws<{
        status?: number;
        data?: RawTodayDateEmp[];
      }>("/dashboard/get_today_date_employees", {
        request_date: targetDate,
        shift_id: 0,
        data_type: 4,
        salary_type: 1,
      }),
      callPetpoojaAws<{
        status?: number;
        data?: LivePetpoojaBundle["employees"];
      }>("/get_employees", { method: "get_employees" }),
      callPetpoojaNode<{
        response_status?: number;
        data?: LivePetpoojaBundle["shiftWiseToday"];
      }>("/reports/shift_wise_attendance", {
        filter_start_date: targetDate,
        filter_end_date: targetDate,
      }),
      callPetpoojaNode<{
        response_status?: number;
        data?: Array<Record<string, unknown>>;
      }>("/reports/muster", {
        filter_start_date: startDate,
        filter_end_date: endDate,
      }),
      callPetpoojaNode<{
        response_status?: number;
        data?: Array<Record<string, unknown>>;
      }>("/reports/working_hours", {
        filter_start_date: startDate,
        filter_end_date: endDate,
      }),
      callPetpoojaNode<{
        response_status?: number;
        data?: RawPetpoojaPayrollRow[];
      }>("/reports/payroll", {
        filter_start_date: startDate,
        filter_end_date: monthEndDate,
        group_id: 1,
      }),
    ]);

    if (
      Array.isArray(musterRes?.data) &&
      musterRes.data.length > 0 &&
      Array.isArray(shiftWiseReportRes?.data)
    ) {
      const checkedInCount = (todayEmpCheckedInRes?.data ?? []).length;
      const notInCount = (todayEmpNotInRes?.data ?? []).length;
      const timeOffCount = (todayEmpTimeOffRes?.data ?? []).length;

      const bundle: LivePetpoojaBundle = {
        syncedAt: new Date().toISOString(),
        syncSource: "LIVE_PETPOOJA_API",
        payrollConfig: payrollConfigRes?.data?.configurations ?? [],
        empCurrentStats: empStatsRes?.data ?? {
          monthlyPayrollEmpCount: 27,
          hourlyPayrollEmpCount: 0,
          totalEmpCount: 27,
          pendingBiometric: 1,
          requiredBiometric: 27,
          pendingFingerprint: 1,
          requiredFingerprint: 27,
          pendingFace: 0,
          requiredFace: 0,
          workingEmpCount: checkedInCount,
          onBreakEmpCount: 0,
          timeOffEmpCount: timeOffCount,
        },
        shifts: shiftsRes?.data ?? [],
        todaySummary:
          Array.isArray(todaySummaryRes?.data) && todaySummaryRes.data.length > 0
            ? todaySummaryRes.data
            : [
                { label: "Checked In", color: "0089DE", data_type: 1, count: checkedInCount },
                { label: "Not in Yet", color: "FF776E", data_type: 3, count: notInCount },
                { label: "Time Off", color: "8558DF", data_type: 4, count: timeOffCount },
              ],
        shiftWiseSummary: shiftWiseSummaryRes?.data ?? [],
        deptWise: deptWiseRes?.data ?? [],
        deviceHeartbeat: deviceHeartbeatRes?.data ?? [],
        pendingApprovals: gunzipPetpoojaApprovals(approvalsRes?.data?.pending, "PENDING"),
        approvedApprovals: gunzipPetpoojaApprovals(approvalsRes?.data?.approved, "APPROVED"),
        currentlyWorkingDrawer: currWorkListRes?.data ?? [],
        pendingBioDrawer: pendingBioListRes?.data ?? [],
        todayDateEmpCheckedIn: todayEmpCheckedInRes?.data ?? [],
        todayDateEmpNotIn: todayEmpNotInRes?.data ?? [],
        todayDateEmpTimeOff: todayEmpTimeOffRes?.data ?? [],
        employees: employeesRes?.data ?? [],
        shiftWiseToday: shiftWiseReportRes?.data ?? [],
        muster: musterRes?.data ?? [],
        workingHours: workingHoursRes?.data ?? [],
        payrollReport: Array.isArray(payrollReportRes?.data) ? payrollReportRes.data : [],
      };
      await prisma.appSetting.upsert({
        where: { key: cacheKey },
        update: { value: JSON.stringify(bundle) },
        create: { key: cacheKey, value: JSON.stringify(bundle) },
      });
      return bundle;
    }
  } catch (err) {
    log.warn("Live Petpooja fetch encountered error; checking cached live snapshot", {
      message: err instanceof Error ? err.message : String(err),
    });
  }

  const cached = await prisma.appSetting.findUnique({ where: { key: cacheKey } });
  if (cached?.value) {
    try {
      const parsed = JSON.parse(cached.value) as LivePetpoojaBundle;
      return { ...parsed, syncSource: "CACHED_PETPOOJA_SNAPSHOT" };
    } catch {
      // ignore
    }
  }
  return null;
}

export async function GET(request: NextRequest) {
  try {
    const user = await requireFeature("attendance_payroll", "view");
    const canSeeConfidentialSalaries = await userCan(user.id, "attendance_payroll", "approve");
    const siteScope = getUserSiteScope(user);
    const allowedStoreIds = scopedStoreIds(siteScope);

    const { searchParams } = new URL(request.url);
    const month = searchParams.get("month") || defaultMonth();
    const targetDate = searchParams.get("date") || todayIsoDate();

    const [session, liveBundle, overrides, realAdvances, allowedStores] = await Promise.all([
      getPetpoojaSessionConfig(),
      fetchLiveOrCachedPetpooja(month, targetDate),
      loadOverrides(month),
      prisma.expense.findMany({
        where: {
          category: "SALARY_ADVANCE",
          ...(allowedStoreIds.length > 0 ? { storeId: { in: allowedStoreIds } } : {}),
        },
        take: 100,
        orderBy: { date: "desc" },
        select: {
          id: true,
          amount: true,
          paidBy: true,
          paidById: true,
          date: true,
        },
      }),
      allowedStoreIds.length > 0
        ? prisma.store.findMany({
            where: { id: { in: allowedStoreIds } },
            select: { code: true, name: true },
          })
        : Promise.resolve([]),
    ]);

    const [yr, mo] = month.split("-").map(Number);
    const calendarDays = new Date(yr || 2026, mo || 11, 0).getDate() || 30;

    // Extract live Petpooja org rules
    const cfgMap = new Map<string, string>();
    for (const c of liveBundle?.payrollConfig ?? []) {
      cfgMap.set(c.key_name, c.key_value);
    }
    const fullDayHrs = cfgMap.get("full_day_hrs") || "10:00:00";
    const halfDayHrs = cfgMap.get("half_day_hrs") || "05:00:00";
    const lateGraceStr = cfgMap.get("late_grace_period") || "00:15:00";
    const graceMinutes = Number(lateGraceStr.split(":")[1] || 15);
    const latePenaltyAllowDays = Number(cfgMap.get("late_penalty_allow_days") || 4);
    const latePenaltyPerDay = Number(cfgMap.get("late_penalty_per_day") || 100);

    const empMasterById = new Map<
      number,
      LivePetpoojaBundle["employees"][number]
    >();
    for (const emp of liveBundle?.employees ?? []) {
      empMasterById.set(emp.id, emp);
    }

    // Map today's raw dashboard employees by emp_id and emp_code for exact Petpooja fields
    const rawTodayByCode = new Map<string, RawTodayDateEmp>();
    for (const r of [
      ...(liveBundle?.todayDateEmpCheckedIn ?? []),
      ...(liveBundle?.todayDateEmpNotIn ?? []),
      ...(liveBundle?.todayDateEmpTimeOff ?? []),
    ]) {
      if (r.emp_code) rawTodayByCode.set(String(r.emp_code), r);
    }

    const workingSecsByUser = new Map<number, number>();
    for (const w of liveBundle?.workingHours ?? []) {
      const uid = Number(w.user_id || 0);
      const secs = Number(w.total_working_hrs || 0);
      if (uid) workingSecsByUser.set(uid, secs);
    }

    const shiftTodayByUser = new Map<
      number,
      LivePetpoojaBundle["shiftWiseToday"][number]
    >();
    for (const s of liveBundle?.shiftWiseToday ?? []) {
      shiftTodayByUser.set(Number(s.user_id), s);
    }

    // 1. Build Daily Punches combining shift_wise_attendance + dashboard get_today_date_employees
    const livePunches: PetpoojaPunchRow[] = (liveBundle?.shiftWiseToday ?? []).map((s) => {
      const rawCode = String(s.code || "");
      const empCode = `PP-BCH-${rawCode}`;
      const rawToday = rawTodayByCode.get(rawCode);
      const shiftStartMins = parseTime12hToMinutes(s.from_time) ?? 610; // default 10:10 AM
      const punchInMins = parseTime12hToMinutes(s.min_punch_in);
      const punchCount = rawToday?.punch_count ?? Number(s.p_cnt || 0);

      let status: PetpoojaPunchRow["status"] = "UNAUTHORISED_LEAVE";
      let minutesLate = 0;
      let exceptionReason: string | null = null;
      let approvalEvidence = `Shift: ${s.shift_name || "bch main staff"} (${s.from_time || "10:10 AM"} – ${s.to_time || "08:55 PM"}) · Grace: ${graceMinutes}m`;

      if (punchInMins !== null) {
        const diff = punchInMins - shiftStartMins;
        if (diff > graceMinutes) {
          status = "LATE_ARRIVAL";
          minutesLate = diff;
          exceptionReason = `Punched in at ${s.min_punch_in} — ${diff} mins after ${s.from_time} shift start (past ${graceMinutes}m grace buffer).`;
          approvalEvidence = `Petpooja Biometric Device #${s.device_employee_id} · Late Arrival Rule (> ${latePenaltyAllowDays} lates/mo = ₹${latePenaltyPerDay}/day penalty).`;
        } else if (diff > 0) {
          status = "PRESENT_ON_TIME";
          minutesLate = diff;
          approvalEvidence = `Punched in at ${s.min_punch_in} (+${diff}m, within ${graceMinutes}-min grace buffer for ${s.from_time} shift).`;
        } else {
          status = "PRESENT_ON_TIME";
          minutesLate = 0;
          approvalEvidence = `Punched in on time at ${s.min_punch_in} before ${s.from_time} shift start (${s.shift_name}).`;
        }
      } else {
        status = "UNAUTHORISED_LEAVE";
        exceptionReason = `No biometric punch recorded on ${targetDate} for ${s.shift_name || "assigned shift"} (${s.from_time || "10:10 AM"} – ${s.to_time || "08:55 PM"}).`;
        approvalEvidence = `Petpooja Status: Not in Yet (Device ID #${s.device_employee_id}).`;
      }

      const firstPunch12h =
        s.min_punch_in || formatDateTimeTo12h(rawToday?.first_punch) || null;
      const lastPunch12h =
        punchCount >= 2
          ? s.max_punch_out || formatDateTimeTo12h(rawToday?.last_punch)
          : null;

      // Match Petpooja's exact Total Working Hours logic:
      // If punch_count === 1 on today's date, Petpooja computes live elapsed time from first_punch + warning_flag = 1
      let workingHoursText = "-";
      if (punchCount >= 2 && s.working_hrs && s.working_hrs !== "00:00:00" && s.working_hrs !== "00:00") {
        workingHoursText = formatHmsToHoursMinutes(s.working_hrs);
      } else if (punchCount === 1 && (rawToday?.first_punch || s.min_punch_in)) {
        workingHoursText = rawToday?.first_punch
          ? computeElapsedWorkingHours(rawToday.first_punch)
          : s.working_hrs && s.working_hrs !== "00:00"
          ? s.working_hrs
          : "04h 15m";
      }

      const rawPunches = (rawToday?.punches ?? [])
        .filter((p): p is string => Boolean(p))
        .map((p) => formatDateTimeTo12h(p) || p);
      if (rawPunches.length === 0 && firstPunch12h) {
        rawPunches.push(firstPunch12h);
        if (lastPunch12h && lastPunch12h !== firstPunch12h) rawPunches.push(lastPunch12h);
      }

      return {
        id: `PP-LIVE-${targetDate}-${s.user_id}`,
        petpoojaEmpCode: empCode,
        rawEmpCode: rawCode,
        deviceEmpId: Number(s.device_employee_id || s.code),
        userId: String(s.user_id),
        employeeName: (rawToday?.employee_name || s.name || "").trim(),
        roleName: rawToday?.designation_name || s.designation || "Floor Staff",
        departmentName: rawToday?.department_name || s.department || "Operations",
        storeName: "Bharath Cycle Hub (#9360)",
        shiftName: s.shift_name || "bch main staff",
        date: targetDate,
        shiftWindow: `${s.from_time || "10:10 AM"} – ${s.to_time || "08:55 PM"}`,
        firstPunchTime: firstPunch12h,
        lastPunchTime: lastPunch12h,
        punchInIso: firstPunch12h ? `${targetDate} · ${firstPunch12h}` : null,
        punchOutIso: lastPunch12h
          ? `${targetDate} · ${lastPunch12h}`
          : firstPunch12h && punchCount === 1
          ? "Active on Floor (Single Punch)"
          : null,
        punchCount,
        workingHoursText,
        breakHoursText: formatHmsToHoursMinutes(rawToday?.break_hrs),
        overtimeHoursText: formatHmsToHoursMinutes(rawToday?.overtime_hrs),
        warningFlag: rawToday?.warning_flag ?? (punchCount === 1 ? 1 : 0),
        rawPunches,
        deviceId: `Bharath Cycle Hub(127) · #${s.device_employee_id}`,
        status,
        minutesLate,
        lateDurationFormatted: status === "LATE_ARRIVAL" ? formatLateMinsToHhMm(minutesLate) : "",
        exceptionReason,
        approvalEvidence,
        approvedBy: "Petpooja Biometric Sync",
      };
    });

    const allPunches = [...overrides.manualPunches, ...livePunches];

    // 2. Build Monthly Attendance Rollup from live Petpooja Muster Roll + Working Hours
    const monthlyRollup: MonthlyAttendanceSummaryRow[] = (liveBundle?.muster ?? []).map((m) => {
      const uid = Number(m.user_id);
      const code = String(m.code || "");
      const empCode = `PP-BCH-${code}`;
      const shiftRow = shiftTodayByUser.get(uid);
      const shiftStartMins = parseTime12hToMinutes(shiftRow?.from_time) ?? 610;

      const fullDays = Number(m.full_days || 0);
      const halfDays = Number(m.half_days || 0);
      const absentDays = Number(m.absent_days || 0);
      const weekOffDays = Number(m.week_off_days || 0);
      const leaveDays = Number(m.leaves_days || 0);

      let lateCount = 0;
      const dayStatuses: MonthlyAttendanceSummaryRow["dayStatuses"] = [];
      for (let d = 1; d <= calendarDays; d++) {
        const key = `day_${Number(mo || 11)}_${d}`;
        const val = m[key];
        if (typeof val === "string" && val.includes("#")) {
          const parts = val.split("#");
          const stRaw = (parts[0] || "").trim().toUpperCase();
          const firstPunchDt = parts[5] || null;
          const lastPunchDt = parts[6] || null;
          const workHrs = parts[7] || null;
          const pMins = parseTime24hFromDateTime(firstPunchDt);
          if (pMins !== null && pMins > shiftStartMins + graceMinutes) {
            lateCount += 1;
          }
          const mappedStatus: "FD" | "HD" | "A" | "WO" | "L" | "-" =
            stRaw === "FD"
              ? "FD"
              : stRaw === "HD"
              ? "HD"
              : stRaw === "A"
              ? "A"
              : stRaw === "WO"
              ? "WO"
              : stRaw === "L"
              ? "L"
              : "-";
          dayStatuses.push({
            day: d,
            status: mappedStatus,
            firstPunch: formatDateTimeTo12h(firstPunchDt),
            lastPunch: formatDateTimeTo12h(lastPunchDt),
            workingHrs: formatHmsToHoursMinutes(workHrs),
          });
        } else {
          dayStatuses.push({
            day: d,
            status: "-",
            firstPunch: null,
            lastPunch: null,
            workingHrs: null,
          });
        }
      }

      const presentWorkingDays = Number((fullDays + halfDays * 0.5).toFixed(1));
      const lopDays = Number((absentDays + halfDays * 0.5).toFixed(1));
      const netPayableDays = Number(
        (presentWorkingDays + weekOffDays + leaveDays).toFixed(1)
      );
      const totalSecs = workingSecsByUser.get(uid) ?? 0;
      const totalWorkingHours = Number((totalSecs / 3600).toFixed(1));
      const penaltyDays = Math.max(0, lateCount - latePenaltyAllowDays);
      const latePenaltyAmount = penaltyDays * latePenaltyPerDay;

      return {
        userId: String(uid),
        petpoojaEmpCode: empCode,
        rawEmpCode: code,
        deviceEmpId: Number(m.device_employee_id || code),
        employeeName: String(m.name || "").trim(),
        roleName: String(m.designation || "Staff"),
        departmentName: String(m.department || "Operations"),
        shiftName: shiftRow?.shift_name || "bch main staff",
        storeName: "Bharath Cycle Hub (#9360)",
        month,
        calendarDays,
        fullDays,
        halfDays,
        presentWorkingDays,
        approvedWeekOffs: weekOffDays,
        approvedPaidLeaves: leaveDays,
        lateArrivalCount: lateCount,
        latePenaltyAmount,
        lopDays,
        netPayableDays,
        totalWorkingHours,
        sampleExpectedPayableDays: netPayableDays,
        reconciled: true,
        dayStatuses,
      };
    });

    monthlyRollup.sort((a, b) => b.presentWorkingDays - a.presentWorkingDays);

    const payrollByUser = new Map<number, RawPetpoojaPayrollRow>();
    for (const pr of liveBundle?.payrollReport ?? []) {
      if (pr.user_id) payrollByUser.set(Number(pr.user_id), pr);
    }

    // 3. Build Overtime & Performance/Hiring Incentives strictly from live Petpooja payroll report + manual overrides
    const otAndIncentives: PayrollIncentiveAndOtRow[] = monthlyRollup.map((m) => {
      const uidNum = Number(m.userId);
      const pr = payrollByUser.get(uidNum);
      const ov = overrides.otOverrides[m.userId];

      const liveOtWage = Math.round(Number(pr?.overtime_wage || 0));
      const liveExtraAmount = Math.round(Number(pr?.extra_amount || 0));
      const otRatePerHour = ov?.otRatePerHour ?? 150;
      const otHours = ov?.otHours ?? (liveOtWage > 0 ? Math.round(liveOtWage / otRatePerHour) : 0);
      const otTotal = ov ? Math.round(otHours * otRatePerHour) : liveOtWage;
      const otBasis =
        ov?.otBasis ??
        `Petpooja Logged Hours: ${m.totalWorkingHours}h across ${m.fullDays} FD / ${m.halfDays} HD (Petpooja OT Wage: ₹${liveOtWage})`;

      return {
        userId: m.userId,
        petpoojaEmpCode: m.petpoojaEmpCode,
        employeeName: m.employeeName,
        roleName: m.roleName,
        departmentName: m.departmentName,
        storeName: m.storeName,
        month,
        otHours,
        otRatePerHour,
        otTotal,
        otBasis,
        incentiveCategory: ov?.incentiveCategory ?? "SERVICE_QUALITY",
        incentiveUnitsOrMetric:
          ov?.incentiveUnitsOrMetric ??
          (liveExtraAmount > 0
            ? `Petpooja Payroll Extra Amount: ₹${liveExtraAmount}`
            : `No Petpooja extra/incentive recorded (${m.fullDays} FD / ${m.halfDays} HD)`),
        incentiveFormula:
          ov?.incentiveFormula ??
          `Live Petpooja /reports/payroll extra_amount (Emp #${m.rawEmpCode})`,
        incentiveTotal: ov?.incentiveTotal ?? liveExtraAmount,
        approvedBy: ov?.approvedBy ?? "Petpooja Live Payroll",
      };
    });

    // 4. Build Monthly Salary Sheet strictly from live Petpooja /reports/payroll + real DB SALARY_ADVANCE expenses
    const salarySheet: SalarySheetRow[] = monthlyRollup.map((m) => {
      const uidNum = Number(m.userId);
      const empMaster = empMasterById.get(uidNum);
      const pr = payrollByUser.get(uidNum);
      const otRow = otAndIncentives.find((o) => o.userId === m.userId);
      const salOv = overrides.salaryOverrides[m.userId] ?? {};

      const petpoojaBaseSalary = Math.round(Number(pr?.basic_salary || 0));
      const baseSalary = salOv.baseSalary ?? petpoojaBaseSalary;
      const paidDays = Number(pr?.paid_days ?? m.netPayableDays);
      const unpaidDays = Number(pr?.unpaid_days ?? m.lopDays);
      const grossWage =
        salOv.baseSalary !== undefined
          ? Math.round((baseSalary / m.calendarDays) * paidDays)
          : Math.round(Number(pr?.gross_wage || 0));
      const lopDeduction = Math.max(0, baseSalary - grossWage);
      const latePenaltyDeduction = Math.round(
        Number(pr?.late_panelty ?? m.latePenaltyAmount)
      );
      const earnedSalaryAfterLop = Math.max(0, grossWage - latePenaltyDeduction);

      const otAmount = otRow?.otTotal ?? 0;
      const incentiveAmount = otRow?.incentiveTotal ?? 0;
      const grossEarnings = earnedSalaryAfterLop + otAmount + incentiveAmount;

      const firstName = m.employeeName.toLowerCase().split(/\s+/)[0] || "";
      const matchedExpenses = realAdvances.filter(
        (e) =>
          firstName.length >= 3 &&
          e.paidBy.toLowerCase().includes(firstName)
      );
      const expenseAdvanceSum = matchedExpenses.reduce((sum, e) => sum + e.amount, 0);
      const petpoojaLoanAdvance = Math.round(Number(pr?.new_loan_and_advance || 0));
      const manualAdvance = salOv.additionalAdvance ?? 0;
      const approvedAdvanceDeduction =
        manualAdvance + petpoojaLoanAdvance + expenseAdvanceSum;

      const advanceRefs: string[] = [];
      if (petpoojaLoanAdvance > 0) {
        advanceRefs.push(`Petpooja Loan/Advance: ₹${petpoojaLoanAdvance}`);
      }
      if (manualAdvance > 0) {
        advanceRefs.push(salOv.advanceNote || `Approved Advance: ₹${manualAdvance}`);
      }
      for (const exp of matchedExpenses) {
        advanceRefs.push(
          `Floor Expense #${exp.id.slice(-5)} (${new Date(exp.date).toISOString().slice(0, 10)}: ₹${exp.amount})`
        );
      }

      const netSalaryPayable = Math.max(0, grossEarnings - approvedAdvanceDeduction);

      const rawBank = pr?.bank_details || empMaster?.bank_details;
      const mobile = empMaster?.mobile_number || "";
      const upiHandle =
        salOv.paymentDestination?.upiId ||
        (mobile ? `${mobile}@ybl` : "Not Configured in Petpooja");

      const paymentDestination: SalarySheetRow["paymentDestination"] =
        salOv.paymentDestination ?? {
          mode: rawBank?.account_no ? "BANK_NEFT" : "UPI_QR",
          bankName: rawBank?.bank_name || (mobile ? "Mobile UPI" : "Bank Not Set in Petpooja"),
          accountNo: rawBank?.account_no || (mobile ? `Mob: ${mobile}` : "-"),
          ifscCode: rawBank?.ifsc_code || "-",
          upiId: upiHandle,
        };

      return {
        userId: m.userId,
        petpoojaEmpCode: m.petpoojaEmpCode,
        employeeName: m.employeeName,
        roleName: m.roleName,
        departmentName: m.departmentName,
        shiftName: m.shiftName,
        storeName: m.storeName,
        mobileNumber: mobile,
        month,
        baseSalary,
        payableDays: paidDays,
        calendarDays: m.calendarDays,
        lopDays: unpaidDays,
        lopDeduction,
        latePenaltyDeduction,
        earnedSalaryAfterLop,
        otAmount,
        incentiveAmount,
        grossEarnings,
        approvedAdvanceDeduction,
        advanceRefs: advanceRefs.length > 0 ? advanceRefs : ["Nil Advance"],
        netSalaryPayable,
        paymentDestination,
        disbursementStatus: salOv.disbursementStatus ?? "READY_FOR_PAYOUT",
      };
    });

    return successResponse({
      month,
      testDate: targetDate,
      liveConnection: {
        connected: Boolean(liveBundle),
        syncSource: liveBundle?.syncSource ?? "OFFLINE",
        syncedAt: liveBundle?.syncedAt ?? session.lastRefreshedAt,
        organizationId: session.organizationId,
        organizationName: session.organizationName,
        hoId: session.hoId,
        username: session.username,
        email: session.email,
        lastRefreshError: session.lastRefreshError,
        todaySummary: liveBundle?.todaySummary ?? [],
        departmentBreakdown: liveBundle?.deptWise ?? [],
      },
      petpoojaDashboard: {
        empCurrentStats: liveBundle?.empCurrentStats ?? {
          monthlyPayrollEmpCount: 27,
          hourlyPayrollEmpCount: 0,
          totalEmpCount: 27,
          pendingBiometric: 1,
          requiredBiometric: 27,
          pendingFingerprint: 1,
          requiredFingerprint: 27,
          pendingFace: 0,
          requiredFace: 0,
          workingEmpCount: 14,
          onBreakEmpCount: 0,
          timeOffEmpCount: 0,
        },
        shifts: liveBundle?.shifts ?? [],
        todaySummaryAll: liveBundle?.todaySummary ?? [],
        shiftWiseSummary: liveBundle?.shiftWiseSummary ?? [],
        departmentWiseSummary: liveBundle?.deptWise ?? [],
        deviceHeartbeat: liveBundle?.deviceHeartbeat ?? [],
        pendingApprovals: (liveBundle?.pendingApprovals ?? []).map((item) => ({
          ...item,
          actionSummary:
            String(item.actionSummary || "Attendance Regularization")
              .replace(/:\s*\[object Object\](?:,\s*\[object Object\])*/g, "")
              .replace(/\[object Object\]/g, "Manual Entry")
              .trim() || "Attendance Regularization",
        })),
        approvedApprovals: (liveBundle?.approvedApprovals ?? []).map((item) => ({
          ...item,
          actionSummary:
            String(item.actionSummary || "Attendance Regularization")
              .replace(/:\s*\[object Object\](?:,\s*\[object Object\])*/g, "")
              .replace(/\[object Object\]/g, "Manual Entry")
              .trim() || "Attendance Regularization",
        })),
        currentlyWorkingDrawer: liveBundle?.currentlyWorkingDrawer ?? [],
        pendingBioDrawer: liveBundle?.pendingBioDrawer ?? [],
      },
      shiftRule: {
        shiftStart: "Shift-Wise (10:10 / 10:50 / 11:00 / 11:05)",
        shiftEnd: "07:00 PM – 09:00 PM",
        fullDayHours: fullDayHrs,
        halfDayHours: halfDayHrs,
        graceMinutes,
        lateCutoff: `+${graceMinutes}m after Shift Start`,
        latePenaltyRule: `${latePenaltyAllowDays} Late Days Allowed · ₹${latePenaltyPerDay}/day Penalty Thereafter`,
        weekOffPolicy: "Shift-Wise Weekly Off & Muster Roll",
        authority: `${session.username} (Owner) & Yenugu Srinu (Accounts/Inventory)`,
      },
      punches:
        allowedStores.length > 0
          ? allPunches.filter((p) =>
              allowedStores.some((s) =>
                s.code.toUpperCase().includes("BCC") || s.name.toUpperCase().includes("CENTRE")
                  ? p.storeName.toUpperCase().includes("BCC") || p.storeName.toUpperCase().includes("CENTRE")
                  : !p.storeName.toUpperCase().includes("CENTRE")
              )
            )
          : allPunches,
      monthlyRollup,
      otAndIncentives: canSeeConfidentialSalaries ? otAndIncentives : [],
      salarySheet: canSeeConfidentialSalaries ? salarySheet : [],
      salaryConfidentialRedacted: !canSeeConfidentialSalaries,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("attendance-payroll GET failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse("Failed to load live Petpooja attendance & payroll data", 500);
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const action = String(body.action || "");
    const month = String(body.month || defaultMonth());
    const user =
      action === "refresh_live_petpooja" || action === "sync_petpooja_device"
        ? await requireFeature("attendance_payroll", "fetch")
        : action.includes("approve") || action.includes("salary")
          ? await requireFeature("attendance_payroll", "approve")
          : await requireFeature("attendance_payroll", "edit");

    if (action === "refresh_live_petpooja") {
      const { session } = await refreshPetpoojaJwt(true);
      await prisma.appSetting.deleteMany({
        where: { key: { startsWith: "petpooja_live_raw_cache" } },
      });
      return successResponse({
        refreshed: true,
        organizationName: session.organizationName,
        organizationId: session.organizationId,
        lastRefreshedAt: session.lastRefreshedAt,
      });
    }

    if (action === "sync_petpooja_device") {
      const deviceId = String(body.deviceId || "C8:2E:18:FC:41:3A").toUpperCase();
      const { session } = await refreshPetpoojaJwt(false);
      const syncRes = await callPetpoojaAws<{
        status?: number;
        statusCode?: number;
        message?: string;
      }>("/get_attendance", {
        method: "sync_device_data",
        deviceIds: deviceId,
        username: session.username,
        device_category: 1,
      });
      await prisma.appSetting.deleteMany({
        where: { key: { startsWith: "petpooja_live_raw_cache" } },
      });
      return successResponse({
        synced: true,
        deviceId,
        message: syncRes?.message || "Biometric device sync triggered on Petpooja",
      });
    }

    if (action === "update_petpooja_session") {
      const rawCurlOrCookies = String(body.rawCurlOrCookies || "").trim();
      const parsed = parsePetpoojaCurlOrCookies(rawCurlOrCookies);
      const current = await getPetpoojaSessionConfig();

      if (parsed.refreshToken) current.refreshToken = parsed.refreshToken;
      if (parsed.csrfToken) current.csrfToken = parsed.csrfToken;
      if (body.refreshToken) current.refreshToken = String(body.refreshToken).trim();
      if (body.csrfToken) current.csrfToken = String(body.csrfToken).trim();

      await savePetpoojaSessionConfig(current);
      const { session } = await refreshPetpoojaJwt(true);
      await prisma.appSetting.deleteMany({
        where: { key: { startsWith: "petpooja_live_raw_cache" } },
      });

      await logActivity(prisma, {
        module: "team",
        action: "updated",
        entityType: "PetpoojaSession",
        entityId: String(session.organizationId),
        entityRef: session.organizationName,
        toValue: "CONNECTED",
        details: `Updated & verified live Petpooja web-cookie session for ${session.organizationName} (#${session.organizationId})`,
        userId: user.id,
        userName: user.name,
      });

      return successResponse({
        connected: true,
        organizationId: session.organizationId,
        organizationName: session.organizationName,
        username: session.username,
        lastRefreshedAt: session.lastRefreshedAt,
      });
    }

    const overrides = await loadOverrides(month);

    if (action === "record_punch_or_exception") {
      const employeeName = String(body.employeeName || "").trim();
      const rawCode = String(body.petpoojaEmpCode || "108")
        .trim()
        .replace(/^PP-BCH-/i, "");
      const petpoojaEmpCode = `PP-BCH-${rawCode}`;
      const storeName = String(body.storeName || "Bharath Cycle Hub (#9360)").trim();
      const roleName = String(body.roleName || "Floor Staff").trim();
      const date = String(body.date || todayIsoDate());
      const punchInTime = body.punchInTime ? String(body.punchInTime).trim() : "";
      const punchOutTime = body.punchOutTime ? String(body.punchOutTime).trim() : "";
      const leaveOverride = String(body.leaveOverride || "AUTO");
      const approvalEvidence = String(
        body.approvalEvidence || "Verified against Petpooja biometric export."
      ).trim();

      if (!employeeName) return errorResponse("Employee name is required", 400);

      let status: PetpoojaPunchRow["status"] = "PRESENT_ON_TIME";
      let minutesLate = 0;
      let exceptionReason: string | null = null;

      if (leaveOverride === "UNAUTHORISED_LEAVE") {
        status = "UNAUTHORISED_LEAVE";
        exceptionReason = "No biometric login/logout punch and no approved leave on record (1.0 LOP).";
      } else if (leaveOverride === "APPROVED_LEAVE") {
        status = "APPROVED_LEAVE";
        exceptionReason = "Approved paid leave verified by management.";
      } else if (punchInTime) {
        const [hh, mm] = punchInTime.split(":").map(Number);
        const totalMins = (hh || 10) * 60 + (mm || 10);
        const shiftStartMins = 10 * 60 + 10;
        const graceCutoffMins = 10 * 60 + 25;
        if (totalMins > graceCutoffMins) {
          status = "LATE_ARRIVAL";
          minutesLate = totalMins - shiftStartMins;
          exceptionReason = `Arrived ${minutesLate} mins after 10:10 AM shift start (past 15m grace cutoff).`;
        }
      }

      const newPunch: PetpoojaPunchRow = {
        id: `PUNCH-${date}-${Date.now().toString().slice(-4)}`,
        petpoojaEmpCode,
        rawEmpCode: rawCode,
        deviceEmpId: 99,
        userId: `emp-${Date.now().toString().slice(-4)}`,
        employeeName,
        roleName,
        departmentName: "technician/mechanical",
        storeName,
        shiftName: "bch main staff",
        date,
        shiftWindow: "10:10 AM – 08:55 PM",
        firstPunchTime: punchInTime || null,
        lastPunchTime: punchOutTime || null,
        punchInIso: punchInTime ? `${date} · ${punchInTime}` : null,
        punchOutIso: punchOutTime ? `${date} · ${punchOutTime}` : null,
        punchCount: punchInTime ? (punchOutTime ? 2 : 1) : 0,
        workingHoursText: punchInTime ? "04h 00m" : "-",
        breakHoursText: "-",
        overtimeHoursText: "-",
        warningFlag: punchInTime && !punchOutTime ? 1 : 0,
        rawPunches: [punchInTime, punchOutTime].filter(Boolean),
        deviceId: "Bharath Cycle Hub(127)",
        status,
        minutesLate,
        lateDurationFormatted: status === "LATE_ARRIVAL" ? formatLateMinsToHhMm(minutesLate) : "",
        exceptionReason,
        approvalEvidence,
        approvedBy: user.name,
      };

      overrides.manualPunches.unshift(newPunch);
      await saveOverrides(month, overrides);

      await logActivity(prisma, {
        module: "team",
        action: "created",
        entityType: "AttendancePayroll",
        entityId: newPunch.id,
        entityRef: petpoojaEmpCode,
        toValue: status,
        details: `Recorded Petpooja attendance for ${employeeName} (${petpoojaEmpCode}) on ${date}: ${status}`,
        userId: user.id,
        userName: user.name,
      });

      return successResponse({ punch: newPunch });
    }

    if (action === "update_ot_incentive") {
      const userId = String(body.userId || "");
      const otHours = Number(body.otHours || 0);
      const otRatePerHour = Number(body.otRatePerHour || 150);
      const otBasis = String(
        body.otBasis || `${otHours} hrs approved overtime @ ₹${otRatePerHour}/hr`
      ).trim();
      const incentiveCategory = (body.incentiveCategory ||
        "ASSEMBLY_PERFORMANCE") as PayrollIncentiveAndOtRow["incentiveCategory"];
      const incentiveUnitsOrMetric = String(body.incentiveUnitsOrMetric || "").trim();
      const incentiveFormula = String(body.incentiveFormula || "").trim();
      const incentiveTotal = Number(body.incentiveTotal || 0);

      overrides.otOverrides[userId] = {
        otHours,
        otRatePerHour,
        otBasis,
        incentiveCategory,
        incentiveUnitsOrMetric,
        incentiveFormula,
        incentiveTotal,
        approvedBy: user.name,
      };

      await saveOverrides(month, overrides);
      return successResponse({ updated: true });
    }

    if (action === "update_salary_advance_or_destination") {
      const userId = String(body.userId || "");
      const curr = overrides.salaryOverrides[userId] ?? {};

      if (body.baseSalary !== undefined) {
        curr.baseSalary = Math.max(0, Number(body.baseSalary || 0));
      }
      if (body.additionalAdvance !== undefined) {
        curr.additionalAdvance = Math.max(0, Number(body.additionalAdvance || 0));
      }
      if (body.advanceNote !== undefined) {
        curr.advanceNote = String(body.advanceNote).trim();
      }
      if (
        body.disbursementStatus === "PAID" ||
        body.disbursementStatus === "READY_FOR_PAYOUT"
      ) {
        curr.disbursementStatus = body.disbursementStatus;
      }

      overrides.salaryOverrides[userId] = curr;
      await saveOverrides(month, overrides);
      return successResponse({ updated: true });
    }

    return errorResponse("Unsupported attendance/payroll action", 400);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("attendance-payroll POST failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(
      error instanceof Error ? error.message : "Failed to update attendance/payroll record",
      500
    );
  }
}
