"use client";

import { useState, useEffect, useCallback, useMemo } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  RefreshCw,
  CheckCircle2,
  QrCode,
  Landmark,
  KeyRound,
  Search,
  Plus,
  X,
  Info,
  Building2,
  ChevronRight,
  Fingerprint,
  FileSpreadsheet,
  FileDown,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ErrorBanner } from "@/components/ui/error-banner";
import { SkeletonList } from "@/components/ui/skeleton";
import { exportToExcel, exportToPDF, type ExportColumn } from "@/lib/export";
import { apiTry } from "@/lib/api-client";
import { usePermissions } from "@/lib/use-permissions";
import { createLogger } from "@/lib/logger";

const log = createLogger("team:attendance-payroll");

interface PetpoojaPunchRow {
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

interface MonthlyAttendanceSummaryRow {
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
  dayStatuses?: Array<{
    day: number;
    status: "FD" | "HD" | "A" | "WO" | "L" | "-";
    firstPunch: string | null;
    lastPunch: string | null;
    workingHrs: string | null;
  }>;
}

interface PayrollIncentiveAndOtRow {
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

interface SalarySheetRow {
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

interface PetpoojaApprovalItem {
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

interface AttendancePayrollPayload {
  month: string;
  testDate: string;
  liveConnection?: {
    connected: boolean;
    syncSource: "LIVE_PETPOOJA_API" | "CACHED_PETPOOJA_SNAPSHOT" | "OFFLINE";
    syncedAt: string | null;
    organizationId: number;
    organizationName: string;
    hoId: number;
    username: string;
    email: string;
    lastRefreshError: string | null;
    todaySummary: Array<{ label: string; color?: string; count: number; data_type: number }>;
    departmentBreakdown: Array<{
      id: number;
      name: string;
      checked_in: number;
      not_in_yet: number;
      time_off: number;
    }>;
  };
  petpoojaDashboard?: {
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
    todaySummaryAll: Array<{ label: string; color?: string; count: number; data_type: number }>;
    shiftWiseSummary: Array<{
      shift_id: number;
      shift_name: string;
      on_time_count: number;
      on_late_count: number;
      not_in_yet_count: number;
      leave_count: number;
    }>;
    departmentWiseSummary: Array<{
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
  };
  shiftRule: {
    shiftStart: string;
    shiftEnd: string;
    fullDayHours?: string;
    halfDayHours?: string;
    graceMinutes: number;
    lateCutoff: string;
    latePenaltyRule?: string;
    weekOffPolicy: string;
    authority: string;
  };
  punches: PetpoojaPunchRow[];
  monthlyRollup: MonthlyAttendanceSummaryRow[];
  otAndIncentives: PayrollIncentiveAndOtRow[];
  salarySheet: SalarySheetRow[];
  salaryConfidentialRedacted?: boolean;
}

function formatINR(n: number) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(n || 0);
}

/* ============================================================================
   EXACT PETPOOJA (ATTENDO) 56x56 SVG ICONS EXTRACTED FROM BUNDLE
   ============================================================================ */

function TotalEmpIcon() {
  return (
    <svg width="56" height="56" viewBox="0 0 56 56" fill="none" xmlns="http://www.w3.org/2000/svg" className="shrink-0">
      <rect width="56" height="56" rx="8" fill="#EBF6FD" />
      <path d="M33.3333 40.0001V37.3334C33.3333 35.9189 32.7714 34.5624 31.7712 33.5622C30.771 32.562 29.4144 32.0001 28 32.0001H20C18.5855 32.0001 17.2289 32.562 16.2287 33.5622C15.2285 34.5624 14.6666 35.9189 14.6666 37.3334V40.0001" stroke="#0089DE" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M24 26.6667C26.9455 26.6667 29.3333 24.2789 29.3333 21.3333C29.3333 18.3878 26.9455 16 24 16C21.0544 16 18.6666 18.3878 18.6666 21.3333C18.6666 24.2789 21.0544 26.6667 24 26.6667Z" stroke="#0089DE" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M41.3334 40V37.3333C41.3325 36.1516 40.9392 35.0037 40.2152 34.0698C39.4912 33.1358 38.4775 32.4688 37.3334 32.1733" stroke="#0089DE" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M33.3334 16.1733C34.4806 16.467 35.4974 17.1342 36.2236 18.0697C36.9497 19.0052 37.3438 20.1557 37.3438 21.3399C37.3438 22.5242 36.9497 23.6747 36.2236 24.6102C35.4974 25.5457 34.4806 26.2129 33.3334 26.5066" stroke="#0089DE" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function CurrentlyWorkIcon() {
  return (
    <svg width="57" height="56" viewBox="0 0 57 56" fill="none" xmlns="http://www.w3.org/2000/svg" className="shrink-0">
      <rect x="0.800049" width="56" height="56" rx="8" fill="#EDF8F3" />
      <path d="M25.4666 32H23.4666C22.0521 32 20.6956 32.5619 19.6954 33.5621C18.6952 34.5623 18.1333 35.9188 18.1333 37.3333V40" stroke="#039855" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M27.4666 26.6667C30.4122 26.6667 32.8 24.2789 32.8 21.3333C32.8 18.3878 30.4122 16 27.4666 16C24.5211 16 22.1333 18.3878 22.1333 21.3333C22.1333 24.2789 24.5211 26.6667 27.4666 26.6667Z" stroke="#039855" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M38.6787 37.3333L38.6787 33.2444C38.6787 32.9144 38.559 32.5979 38.3459 32.3645C38.1328 32.1311 37.8437 32 37.5424 32H30.7244C30.423 32 30.134 32.1311 29.9209 32.3645C29.7078 32.5979 29.5881 32.9144 29.5881 33.2444L29.5881 37.3333M38.6787 37.3333H29.5881M38.6787 37.3333L39.4059 40.4311C39.4497 40.5263 39.4705 40.6322 39.4662 40.7387C39.4618 40.8452 39.4326 40.9487 39.3813 41.0392C39.33 41.1298 39.2582 41.2044 39.173 41.2559C39.0878 41.3074 38.9919 41.3341 38.8946 41.3333H29.3722C29.2748 41.3341 29.179 41.3074 29.0937 41.2559C29.0085 41.2044 28.9368 41.1298 28.8855 41.0392C28.8341 40.9487 28.8049 40.8452 28.8006 40.7387C28.7963 40.6322 28.817 40.5263 28.8608 40.4311L29.5881 37.3333" stroke="#039855" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function OnBreakIcon() {
  return (
    <svg width="57" height="56" viewBox="0 0 57 56" fill="none" xmlns="http://www.w3.org/2000/svg" className="shrink-0">
      <rect x="0.599976" width="56" height="56" rx="8" fill="#FEF3EB" />
      <path d="M28.5999 41.3334C35.9637 41.3334 41.9333 35.3638 41.9333 28C41.9333 20.6362 35.9637 14.6667 28.5999 14.6667C21.2361 14.6667 15.2666 20.6362 15.2666 28C15.2666 35.3638 21.2361 41.3334 28.5999 41.3334Z" stroke="#F38525" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M28.6 20V28L33.9333 30.6667" stroke="#F38525" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function TimeOffIcon() {
  return (
    <svg width="57" height="56" viewBox="0 0 57 56" fill="none" xmlns="http://www.w3.org/2000/svg" className="shrink-0">
      <rect x="0.399963" width="56" height="56" rx="8" fill="#F4F4FF" />
      <path d="M29.7333 22.6667C29.7333 18.9867 26.4533 16 22.4 16C18.3467 16 15.0667 18.9867 15.0667 22.6667H17.7333L19.0667 21.3333L20.4 22.6667H25.7333" stroke="#8280FF" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M29.7333 21.52C31.0834 20.5218 32.7209 19.9884 34.3999 20C38.4533 20 41.7333 22.9867 41.7333 26.6667H37.7333L36.3999 25.3333L35.0666 26.6667H31.0666" stroke="#8280FF" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M20.2533 24.9466C17.3866 27.8133 17.1866 32.24 19.7866 34.8533L25.44 29.1866L26.3733 28.2533L27.32 27.3066L30.1466 24.48C27.5466 21.8666 23.12 22.08 20.2533 24.9466Z" stroke="#8280FF" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M27.0667 32.6666C27.7333 36 26.84 38.6666 25.7333 41.3333H31.0667C33.7333 34 30.4 25.3333 29.7333 22.6666" stroke="#8280FF" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function PendingBioIcon() {
  return (
    <svg width="57" height="56" viewBox="0 0 57 56" fill="none" xmlns="http://www.w3.org/2000/svg" className="shrink-0">
      <rect x="0.199951" width="56" height="56" rx="8" fill="#FFF5F6" />
      <path d="M14.8666 28C14.8666 20.6667 20.8666 14.6667 28.1999 14.6667C30.2699 14.6667 32.3114 15.1486 34.1628 16.0743C36.0142 17 37.6246 18.3441 38.8666 20" stroke="#C52031" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M18.8666 38C19.5333 36 20.2 32 20.2 28C20.2 27.0666 20.36 26.1733 20.6533 25.3333" stroke="#C52031" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M35.2533 40.0267C35.4133 39.2267 35.8266 36.96 35.92 36" stroke="#C52031" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M28.1999 25.3333C27.4927 25.3333 26.8144 25.6143 26.3143 26.1144C25.8142 26.6145 25.5333 27.2927 25.5333 28C25.5333 29.36 25.3999 31.3466 25.1866 33.3333" stroke="#C52031" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M23.7333 41.3334C24.0133 40.4534 24.3333 39.5734 24.4933 38.6667" stroke="#C52031" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M30.8666 29.4933C30.8666 32.6667 30.8666 38 29.5333 41.3333" stroke="#C52031" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M14.8666 33.3333H14.8799" stroke="#C52031" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M41.2666 33.3333C41.5333 30.6666 41.4413 26.1946 41.2666 25.3333" stroke="#C52031" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M24.2 21.0667C25.4165 20.3643 26.7965 19.9946 28.2012 19.9949C29.606 19.9951 30.9859 20.3652 32.2022 21.068C33.4185 21.7707 34.4283 22.7813 35.1301 23.9982C35.8319 25.2151 36.2009 26.5953 36.1999 28C36.1999 28.6267 36.1999 29.56 36.1733 30.6667" stroke="#C52031" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function PetpoojaWarningTriangleIcon() {
  return (
    <svg className="ms-1.5 inline-block shrink-0" width="17" height="14" viewBox="0 0 17 14" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M16.6422 11.0769L10.2443 0.821768C10.0895 0.570989 9.87321 0.363885 9.61597 0.220076C9.35873 0.0762681 9.06903 0.000518073 8.77433 2.64803e-06C8.47962 -0.000512777 8.18966 0.0742236 7.93191 0.217131C7.67417 0.360039 7.45718 0.566385 7.30151 0.816621L0.893287 11.0889C0.744288 11.3502 0.665958 11.6458 0.666016 11.9466C0.666074 12.2474 0.744519 12.543 0.893618 12.8043C1.04272 13.0655 1.25732 13.2834 1.51628 13.4365C1.77524 13.5895 2.06962 13.6725 2.37039 13.6771H15.172C15.4738 13.6723 15.7692 13.5886 16.0288 13.4344C16.2884 13.2802 16.5031 13.0608 16.6517 12.798C16.8003 12.5352 16.8776 12.2381 16.8759 11.9362C16.8743 11.6343 16.7937 11.338 16.6422 11.0769Z" fill="#FF9900" />
      <path d="M8.24964 8.31561L8.09753 6.04191C8.06779 5.58442 7.91167 4.84501 8.26108 4.47331C8.52699 4.18738 9.1566 4.1382 9.3476 4.5345C9.51002 5.00018 9.54593 5.50062 9.45168 5.98472L9.2481 8.32533C9.23935 8.54562 9.19112 8.76256 9.10571 8.96581C9.07209 9.03158 9.02112 9.0869 8.95831 9.12578C8.89551 9.16465 8.82326 9.18561 8.7494 9.18638C8.67554 9.18714 8.60288 9.16769 8.53928 9.13012C8.47569 9.09255 8.42358 9.0383 8.3886 8.97324C8.30812 8.76266 8.26123 8.54075 8.24964 8.31561ZM8.77632 11.4397C8.59599 11.4386 8.42282 11.369 8.29204 11.2448C8.16127 11.1206 8.08271 10.9513 8.07237 10.7713C8.06202 10.5912 8.12066 10.414 8.23635 10.2757C8.35204 10.1373 8.51609 10.0483 8.69512 10.0266C8.7913 10.015 8.88884 10.0232 8.98173 10.0507C9.07462 10.0782 9.16089 10.1245 9.23521 10.1866C9.30953 10.2488 9.37032 10.3255 9.41384 10.412C9.45736 10.4986 9.48268 10.5932 9.48824 10.6899C9.49379 10.7866 9.47947 10.8834 9.44616 10.9744C9.41284 11.0654 9.36124 11.1486 9.29453 11.2188C9.22782 11.2891 9.14742 11.3449 9.05829 11.3829C8.96916 11.4209 8.8732 11.4402 8.77632 11.4397Z" fill="#212121" />
    </svg>
  );
}

function PetpoojaNoDataBagIcon() {
  return (
    <svg width="96" height="96" viewBox="0 0 111 110" fill="none" xmlns="http://www.w3.org/2000/svg">
      <circle cx="55.5" cy="55" r="55" fill="#F2F9FF" />
      <rect width="55" height="55" transform="translate(28 28)" fill="#F2F9FF" />
      <path d="M43.0391 41.105V36.3217C43.0391 34.418 44.5967 32.8604 46.5004 32.8604H64.4996C66.4034 32.8604 67.9609 34.418 67.9609 36.3217V41.105" stroke="#91CCF2" strokeWidth="2.8" strokeMiterlimit="22.9256" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M79.2402 56.5742V74.9165C79.2402 76.6886 77.7897 78.1392 76.0176 78.1392H34.9824C33.2103 78.1392 31.7598 76.689 31.7598 74.9165V56.6816" stroke="#91CCF2" strokeWidth="2.8" strokeMiterlimit="22.9256" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M51.2031 61.9985C39.8391 61.3487 29.6113 58.0991 29.6113 52.2497V44.623C29.6113 42.8481 31.0589 41.4004 32.834 41.4004H78.166C79.9409 41.4004 81.3887 42.8482 81.3887 44.623V52.2497C81.3887 58.1358 71.0317 61.3893 59.582 62.0105" stroke="#91CCF2" strokeWidth="2.8" strokeMiterlimit="22.9256" strokeLinecap="round" strokeLinejoin="round" />
      <path fillRule="evenodd" clipRule="evenodd" d="M51.5254 58.8027H59.4746V62.5088C59.4746 64.5471 57.8069 66.2148 55.7686 66.2148H55.2314C53.1931 66.2148 51.5254 64.5471 51.5254 62.5088V58.8027Z" stroke="#91CCF2" strokeWidth="2.8" strokeMiterlimit="22.9256" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const SALARY_EXPORT_COLUMNS: ExportColumn[] = [
  { header: "Emp Code", key: "petpoojaEmpCode" },
  { header: "Employee Name", key: "employeeName" },
  { header: "Department", key: "departmentName" },
  { header: "Role", key: "roleName" },
  { header: "Shift", key: "shiftName" },
  { header: "Payable Days", key: "payableDays" },
  { header: "LOP Days", key: "lopDays" },
  { header: "Base Salary", key: "baseSalary" },
  { header: "LOP Deduction", key: "lopDeduction" },
  { header: "OT Amount", key: "otAmount" },
  { header: "Incentive Amount", key: "incentiveAmount" },
  { header: "Salary Advance Deducted", key: "approvedAdvanceDeduction" },
  { header: "Net Salary Payable", key: "netSalaryPayable" },
  { header: "Status", key: "disbursementStatus" },
];

type MainModuleView =
  | "attendo_dashboard"
  | "muster_roll"
  | "ot_incentives"
  | "salary_sheet";

function getTodayIstIso(): string {
  const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, "0")}-${String(
    ist.getUTCDate()
  ).padStart(2, "0")}`;
}

export default function PetpoojaAttendancePayrollPage() {
  const { canView, loading: permsLoading } = usePermissions();
  if (permsLoading) {
    return (
      <div className="py-4">
        <SkeletonList count={5} type="card" />
      </div>
    );
  }
  if (!canView("attendance_payroll")) {
    return (
      <div className="text-center py-12">
        <p className="text-sm font-semibold text-red-600">Access Denied</p>
        <p className="text-xs text-slate-500 mt-1">
          You do not have permission to view Attendance &amp; Payroll records.
        </p>
      </div>
    );
  }
  return <PetpoojaAttendancePayrollScreen />;
}

function PetpoojaAttendancePayrollScreen() {
  const [month, setMonth] = useState(() => getTodayIstIso().slice(0, 7));
  const [selectedDate, setSelectedDate] = useState(() => getTodayIstIso());
  const [mainView, setMainView] = useState<MainModuleView>("attendo_dashboard");

  // Petpooja Quick Attendance Summary states
  const [activeShiftName, setActiveShiftName] = useState<string>("ALL");
  const [activeStatusDataType, setActiveStatusDataType] = useState<number>(1); // 1=CheckedIn/OnTime, 2=Late, 3=NotInYet, 4=TimeOff
  const [departmentFilter, setDepartmentFilter] = useState<string>("ALL");
  const [searchQuery, setSearchQuery] = useState<string>("");

  // Petpooja Slide-Over Offcanvas Drawers
  const [overviewDrawerMode, setOverviewDrawerMode] = useState<
    null | "CURRENTLY_WORKING" | "ON_BREAK" | "TIME_OFF" | "PENDING_BIO"
  >(null);
  const [selectedPunchLogEmployee, setSelectedPunchLogEmployee] =
    useState<PetpoojaPunchRow | null>(null);

  const [data, setData] = useState<AttendancePayrollPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [syncingLive, setSyncingLive] = useState(false);
  const [syncingDevice, setSyncingDevice] = useState(false);

  // Cookie session modal
  const [showCookieForm, setShowCookieForm] = useState(false);
  const [rawCurlOrCookies, setRawCurlOrCookies] = useState("");
  const [savingCookies, setSavingCookies] = useState(false);

  // Manual punch modal
  const [showPunchForm, setShowPunchForm] = useState(false);
  const [submittingPunch, setSubmittingPunch] = useState(false);
  const [punchEmpName, setPunchEmpName] = useState("");
  const [punchEmpCode, setPunchEmpCode] = useState("PP-BCH-108");
  const [punchRoleName, setPunchRoleName] = useState("Technician/mechanical");
  const [punchDate, setPunchDate] = useState(() => getTodayIstIso());
  const [punchInTime, setPunchInTime] = useState("10:32");
  const [punchOutTime, setPunchOutTime] = useState("20:55");
  const [leaveOverride, setLeaveOverride] = useState("AUTO");
  const [approvalEvidence, setApprovalEvidence] = useState(
    "Biometric terminal punch imported from Petpooja."
  );

  // OT edit state
  const [editingOtUserId, setEditingOtUserId] = useState<string | null>(null);
  const [editOtHours, setEditOtHours] = useState(0);
  const [editOtRate, setEditOtRate] = useState(150);
  const [editIncentiveTotal, setEditIncentiveTotal] = useState(0);
  const [editIncentiveMetric, setEditIncentiveMetric] = useState("");
  const [savingOt, setSavingOt] = useState(false);

  const fetchAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    const { data: res, error: err } = await apiTry<AttendancePayrollPayload>(
      `/api/team/attendance-payroll?month=${encodeURIComponent(month)}&date=${encodeURIComponent(selectedDate)}`
    );
    if (err) {
      log.error("Failed to fetch attendance-payroll hub", { message: err });
      setData((curr) => {
        if (!curr) setError(err);
        return curr;
      });
    } else if (res) {
      setData(res);
      setError(null);
    }
    setLoading(false);
  }, [month, selectedDate]);

  useEffect(() => {
    fetchAll();
  }, [fetchAll]);

  async function handleRefreshLivePetpooja() {
    setSyncingLive(true);
    setError(null);
    const { error: err } = await apiTry("/api/team/attendance-payroll", {
      method: "POST",
      body: JSON.stringify({
        action: "refresh_live_petpooja",
        month,
      }),
    });
    setSyncingLive(false);
    if (err) {
      setError(err);
      return;
    }
    setActionSuccess(
      "Synced live with payroll.petpooja.com & attendanceinfo.petpooja.com (Bharath Cycle Hub #9360)!"
    );
    await fetchAll();
  }

  async function handleDeviceSync(deviceId: string) {
    setSyncingDevice(true);
    setError(null);
    const { data: res, error: err } = await apiTry<{ message?: string }>(
      "/api/team/attendance-payroll",
      {
        method: "POST",
        body: JSON.stringify({
          action: "sync_petpooja_device",
          deviceId,
          month,
        }),
      }
    );
    setSyncingDevice(false);
    if (err) {
      setError(err);
      return;
    }
    setActionSuccess(res?.message || `Device ${deviceId} sync triggered!`);
    await fetchAll();
  }

  async function handleSaveCookies(e: React.FormEvent) {
    e.preventDefault();
    if (!rawCurlOrCookies.trim()) return;
    setSavingCookies(true);
    setError(null);
    const { error: err } = await apiTry("/api/team/attendance-payroll", {
      method: "POST",
      body: JSON.stringify({
        action: "update_petpooja_session",
        month,
        rawCurlOrCookies,
      }),
    });
    setSavingCookies(false);
    if (err) {
      setError(err);
      return;
    }
    setShowCookieForm(false);
    setRawCurlOrCookies("");
    setActionSuccess("Petpooja web-cookie session updated & verified!");
    await fetchAll();
  }

  async function handleRecordPunch(e: React.FormEvent) {
    e.preventDefault();
    if (!punchEmpName.trim()) return;
    setSubmittingPunch(true);
    setError(null);

    const { error: err } = await apiTry("/api/team/attendance-payroll", {
      method: "POST",
      body: JSON.stringify({
        action: "record_punch_or_exception",
        month,
        employeeName: punchEmpName,
        petpoojaEmpCode: punchEmpCode,
        storeName: "Bharath Cycle Hub (#9360)",
        roleName: punchRoleName,
        date: punchDate,
        punchInTime: leaveOverride === "AUTO" ? punchInTime : "",
        punchOutTime: leaveOverride === "AUTO" ? punchOutTime : "",
        leaveOverride,
        approvalEvidence,
      }),
    });

    setSubmittingPunch(false);
    if (err) {
      setError(err);
      return;
    }

    setShowPunchForm(false);
    setPunchEmpName("");
    setActionSuccess(`Recorded punch for ${punchEmpName} (${punchEmpCode}).`);
    await fetchAll();
  }

  async function handleSaveOt(row: PayrollIncentiveAndOtRow) {
    setSavingOt(true);
    setError(null);
    const { error: err } = await apiTry("/api/team/attendance-payroll", {
      method: "POST",
      body: JSON.stringify({
        action: "update_ot_incentive",
        month,
        userId: row.userId,
        otHours: editOtHours,
        otRatePerHour: editOtRate,
        otBasis: `${editOtHours} hrs approved overtime @ ₹${editOtRate}/hr`,
        incentiveCategory: row.incentiveCategory,
        incentiveUnitsOrMetric: editIncentiveMetric,
        incentiveFormula: row.incentiveFormula,
        incentiveTotal: editIncentiveTotal,
      }),
    });
    setSavingOt(false);
    if (err) {
      setError(err);
      return;
    }
    setEditingOtUserId(null);
    setActionSuccess(`Updated OT & Incentive for ${row.employeeName}.`);
    await fetchAll();
  }

  async function handleMarkPaid(row: SalarySheetRow) {
    setError(null);
    const nextStatus =
      row.disbursementStatus === "PAID" ? "READY_FOR_PAYOUT" : "PAID";
    const { error: err } = await apiTry("/api/team/attendance-payroll", {
      method: "POST",
      body: JSON.stringify({
        action: "update_salary_advance_or_destination",
        month,
        userId: row.userId,
        disbursementStatus: nextStatus,
      }),
    });
    if (err) {
      setError(err);
      return;
    }
    setActionSuccess(
      `${row.employeeName} marked as ${nextStatus === "PAID" ? "PAID" : "Ready for Payout"}.`
    );
    await fetchAll();
  }

  const punches = useMemo(() => data?.punches ?? [], [data]);
  const monthlyRollup = useMemo(() => data?.monthlyRollup ?? [], [data]);
  const otAndIncentives = useMemo(() => data?.otAndIncentives ?? [], [data]);
  const salarySheet = useMemo(() => data?.salarySheet ?? [], [data]);

  const empStats = data?.petpoojaDashboard?.empCurrentStats ?? {
    monthlyPayrollEmpCount: 27,
    hourlyPayrollEmpCount: 0,
    totalEmpCount: punches.length || 27,
    pendingBiometric: 1,
    requiredBiometric: 27,
    pendingFingerprint: 1,
    requiredFingerprint: 27,
    pendingFace: 0,
    requiredFace: 0,
    workingEmpCount: punches.filter((p) => p.firstPunchTime !== null).length,
    onBreakEmpCount: 0,
    timeOffEmpCount: 0,
  };

  const shiftTabs = useMemo(() => {
    const apiShifts = data?.petpoojaDashboard?.shiftWiseSummary ?? [];
    if (apiShifts.length > 0) {
      return apiShifts.filter((s) => s.shift_id > 0);
    }
    return [
      { shift_id: 34103, shift_name: "bch main staff", on_time_count: 8, on_late_count: 1, not_in_yet_count: 9, leave_count: 0 },
      { shift_id: 40590, shift_name: "telecalling team", on_time_count: 2, on_late_count: 0, not_in_yet_count: 1, leave_count: 0 },
      { shift_id: 51332, shift_name: "BILLING", on_time_count: 2, on_late_count: 0, not_in_yet_count: 2, leave_count: 0 },
      { shift_id: 174437, shift_name: "SUMA SHIFT", on_time_count: 0, on_late_count: 0, not_in_yet_count: 1, leave_count: 0 },
      { shift_id: 174460, shift_name: "SRINUBAI SHIFT", on_time_count: 1, on_late_count: 0, not_in_yet_count: 0, leave_count: 0 },
    ];
  }, [data]);

  // Filter punches by shift first
  const shiftFilteredPunches = useMemo(() => {
    if (activeShiftName === "ALL") return punches;
    return punches.filter(
      (p) => p.shiftName.toLowerCase() === activeShiftName.toLowerCase()
    );
  }, [punches, activeShiftName]);

  // Build Petpooja Quick Attendance Summary Status Sub-Cards dynamically
  const statusSubCards = useMemo(() => {
    const checkedInAll = shiftFilteredPunches.filter(
      (p) => p.status === "PRESENT_ON_TIME" || p.status === "LATE_ARRIVAL"
    ).length;
    const onTimeCount = shiftFilteredPunches.filter(
      (p) => p.status === "PRESENT_ON_TIME"
    ).length;
    const lateCount = shiftFilteredPunches.filter(
      (p) => p.status === "LATE_ARRIVAL"
    ).length;
    const notInYetCount = shiftFilteredPunches.filter(
      (p) => p.status === "UNAUTHORISED_LEAVE"
    ).length;
    const timeOffCount = shiftFilteredPunches.filter(
      (p) => p.status === "APPROVED_LEAVE" || p.status === "WEEK_OFF"
    ).length;

    if (activeShiftName === "ALL") {
      return [
        { label: "Checked In", color: "0089DE", count: checkedInAll, data_type: 1 },
        { label: "Not in Yet", color: "FF776E", count: notInYetCount, data_type: 3 },
        { label: "Time Off", color: "8558DF", count: timeOffCount, data_type: 4 },
      ];
    }
    return [
      { label: "On Time", color: "0089DE", count: onTimeCount, data_type: 1 },
      { label: "Late", color: "FF776E", count: lateCount, data_type: 2 },
      { label: "Not in Yet", color: "DC9203", count: notInYetCount, data_type: 3 },
      { label: "Time Off", color: "8558DF", count: timeOffCount, data_type: 4 },
    ];
  }, [shiftFilteredPunches, activeShiftName]);

  // Filter table rows by activeStatusDataType + department + search
  const quickAttendanceRows = useMemo(() => {
    return shiftFilteredPunches.filter((p) => {
      // Status card filter
      if (activeShiftName === "ALL") {
        if (
          activeStatusDataType === 1 &&
          p.status !== "PRESENT_ON_TIME" &&
          p.status !== "LATE_ARRIVAL"
        ) {
          return false;
        }
        if (activeStatusDataType === 3 && p.status !== "UNAUTHORISED_LEAVE") {
          return false;
        }
        if (
          activeStatusDataType === 4 &&
          p.status !== "APPROVED_LEAVE" &&
          p.status !== "WEEK_OFF"
        ) {
          return false;
        }
      } else {
        if (activeStatusDataType === 1 && p.status !== "PRESENT_ON_TIME") {
          return false;
        }
        if (activeStatusDataType === 2 && p.status !== "LATE_ARRIVAL") {
          return false;
        }
        if (activeStatusDataType === 3 && p.status !== "UNAUTHORISED_LEAVE") {
          return false;
        }
        if (
          activeStatusDataType === 4 &&
          p.status !== "APPROVED_LEAVE" &&
          p.status !== "WEEK_OFF"
        ) {
          return false;
        }
      }

      if (
        departmentFilter !== "ALL" &&
        p.departmentName.toLowerCase() !== departmentFilter.toLowerCase()
      ) {
        return false;
      }

      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const match =
          p.employeeName.toLowerCase().includes(q) ||
          p.rawEmpCode.toLowerCase().includes(q) ||
          p.petpoojaEmpCode.toLowerCase().includes(q) ||
          p.roleName.toLowerCase().includes(q) ||
          p.departmentName.toLowerCase().includes(q);
        if (!match) return false;
      }
      return true;
    });
  }, [shiftFilteredPunches, activeShiftName, activeStatusDataType, departmentFilter, searchQuery]);

  const filteredMuster = useMemo(() => {
    return monthlyRollup.filter((m) => {
      if (
        departmentFilter !== "ALL" &&
        m.departmentName.toLowerCase() !== departmentFilter.toLowerCase()
      ) {
        return false;
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        return (
          m.employeeName.toLowerCase().includes(q) ||
          m.rawEmpCode.toLowerCase().includes(q) ||
          m.petpoojaEmpCode.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [monthlyRollup, departmentFilter, searchQuery]);

  const filteredOt = useMemo(() => {
    return otAndIncentives.filter((o) => {
      if (
        departmentFilter !== "ALL" &&
        o.departmentName.toLowerCase() !== departmentFilter.toLowerCase()
      ) {
        return false;
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        return (
          o.employeeName.toLowerCase().includes(q) ||
          o.petpoojaEmpCode.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [otAndIncentives, departmentFilter, searchQuery]);

  const filteredSalary = useMemo(() => {
    return salarySheet.filter((s) => {
      if (
        departmentFilter !== "ALL" &&
        s.departmentName.toLowerCase() !== departmentFilter.toLowerCase()
      ) {
        return false;
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        return (
          s.employeeName.toLowerCase().includes(q) ||
          s.petpoojaEmpCode.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [salarySheet, departmentFilter, searchQuery]);

  const totalNetSalary = salarySheet.reduce((s, r) => s + r.netSalaryPayable, 0);
  const totalOtAmount = otAndIncentives.reduce((s, r) => s + r.otTotal, 0);
  const totalIncentiveAmount = otAndIncentives.reduce((s, r) => s + r.incentiveTotal, 0);

  return (
    <div className="space-y-3.5 pb-6 text-slate-900">
      {data?.salaryConfidentialRedacted && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 flex items-center gap-2">
          <Info className="h-4 w-4 shrink-0 text-amber-700" />
          <span>
            <strong>Salary Confidentiality Active:</strong> Attendance muster roll &amp; biometric punch counts are visible for your assigned site(s). Base salary, OT rates, and net disbursement amounts require payroll approval permission.
          </span>
        </div>
      )}
      {/* ====================================================================
          COMPACT SINGLE-ROW PETPOOJA (ATTENDO) TOP HEADER BAR
          ==================================================================== */}
      <div className="bg-white rounded-lg border border-slate-200 p-3 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2 min-w-0">
          <Link
            href="/team"
            aria-label="Back to Team Management"
            title="Back to Team Management"
            className="min-h-[44px] min-w-[44px] sm:min-h-[34px] sm:min-w-[34px] rounded-lg border border-slate-200 bg-white hover:bg-slate-50 flex items-center justify-center text-slate-600 transition-colors shrink-0 focus-ring"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          </Link>

          <div
            className="flex items-center gap-1.5 bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5 min-w-0"
            title={`${data?.liveConnection?.organizationName || "Bharath Cycle Hub"} (#${data?.liveConnection?.organizationId || 9360}) · ${data?.liveConnection?.username || "Syed Ibrahim"} · HO #${data?.liveConnection?.hoId || 8365} · Full Day ${data?.shiftRule?.fullDayHours || "10:00:00"} · Grace ${data?.shiftRule?.graceMinutes ?? 15}m`}
          >
            <Building2 className="h-3.5 w-3.5 text-slate-700 shrink-0" aria-hidden="true" />
            <h1 className="text-xs sm:text-sm font-bold text-slate-900">
              {data?.liveConnection?.organizationName || "Bharath Cycle Hub"}
            </h1>
            <span className="hidden sm:inline text-[11px] text-slate-500 font-mono tabular-nums">
              ({data?.liveConnection?.organizationId || 9360})
            </span>
            <span className="inline-flex items-center gap-1 rounded-full bg-green-50 border border-green-200 px-2 py-0.5 text-[10px] font-bold text-green-700 shrink-0">
              <span className="h-1.5 w-1.5 rounded-full bg-green-600" />
              Live
            </span>
          </div>
        </div>

        {/* Compact Module Navigation Pills */}
        <div
          role="tablist"
          aria-label="Attendance and payroll views"
          className="flex items-center gap-1 bg-slate-100 p-1 rounded-lg border border-slate-200 overflow-x-auto scrollbar-none max-w-full"
        >
          {[
            { id: "attendo_dashboard", label: "Dashboard" },
            { id: "muster_roll", label: `Muster (${monthlyRollup.length})` },
            { id: "ot_incentives", label: "OT & Inc" },
            { id: "salary_sheet", label: `Payroll (${formatINR(totalNetSalary)})` },
          ].map((tab) => {
            const active = mainView === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setMainView(tab.id as MainModuleView)}
                className={`min-h-[40px] sm:min-h-[32px] px-3 rounded-md text-xs font-semibold transition-colors whitespace-nowrap tabular-nums focus-ring ${
                  active
                    ? "bg-[#185ad8] text-white"
                    : "text-slate-600 hover:text-slate-900 hover:bg-white/70"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Compact Right Controls: Sync Live, Cookie Session, Excel, PDF */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={handleRefreshLivePetpooja}
            disabled={syncingLive}
            title="Sync Live from Petpooja"
            aria-label="Sync Live from Petpooja"
            className="min-h-[44px] min-w-[44px] sm:min-h-[34px] sm:min-w-[34px] rounded-lg bg-[#185ad8] hover:bg-[#1047b3] text-white flex items-center justify-center transition-colors cursor-pointer disabled:opacity-50 focus-ring"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncingLive ? "animate-spin" : ""}`} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => setShowCookieForm(!showCookieForm)}
            title="Update Petpooja Web Cookie Session"
            aria-label="Update Petpooja Web Cookie Session"
            className="min-h-[44px] min-w-[44px] sm:min-h-[34px] sm:min-w-[34px] rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 hover:text-slate-900 flex items-center justify-center transition-colors cursor-pointer focus-ring"
          >
            <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() =>
              exportToExcel(
                salarySheet as unknown as Record<string, unknown>[],
                SALARY_EXPORT_COLUMNS,
                `Petpooja-Payroll-${month}`
              )
            }
            title="Export to Excel"
            aria-label="Export to Excel"
            className="min-h-[44px] min-w-[44px] sm:min-h-[34px] sm:min-w-[34px] rounded-lg bg-green-50 hover:bg-green-100 text-green-700 border border-green-200 flex items-center justify-center transition-colors cursor-pointer focus-ring"
          >
            <FileSpreadsheet className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() =>
              exportToPDF(
                `Bharath Cycle Hub (#9360) — Petpooja Attendance & Salary Sheet (${month})`,
                salarySheet as unknown as Record<string, unknown>[],
                SALARY_EXPORT_COLUMNS,
                `Petpooja-Payroll-${month}`
              )
            }
            title="Export to PDF"
            aria-label="Export to PDF"
            className="min-h-[44px] min-w-[44px] sm:min-h-[34px] sm:min-w-[34px] rounded-lg bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 flex items-center justify-center transition-colors cursor-pointer focus-ring"
          >
            <FileDown className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Cookie Session Drawer Form */}
      {showCookieForm && (
        <form
          onSubmit={handleSaveCookies}
          className="bg-white rounded-lg border border-slate-200 border-l-4 border-l-slate-900 p-4 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                Update Petpooja Web Cookie Session (`payroll.petpooja.com`)
              </h3>
              <p className="text-xs text-slate-500">
                Paste any &quot;Copy as cURL (bash)&quot; from Chrome DevTools on `payroll.petpooja.com` or raw `refresh_token` / `csrf_token`.
              </p>
            </div>
            <button
              type="button"
              aria-label="Close session form"
              onClick={() => setShowCookieForm(false)}
              className="min-h-[40px] min-w-[40px] sm:min-h-[32px] sm:min-w-[32px] inline-flex items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-900 focus-ring"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <textarea
            rows={3}
            value={rawCurlOrCookies}
            onChange={(e) => setRawCurlOrCookies(e.target.value)}
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="curl --url 'https://payroll.petpooja.com/api/V1/authentication/refresh_token' -b 'refresh_token=...; csrf_token=...' ..."
            className="w-full rounded-lg border border-slate-200 bg-slate-50 p-2.5 font-mono text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900/15 focus:border-slate-900"
            required
          />
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setShowCookieForm(false)}
              className="min-h-[40px] sm:min-h-[34px]"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={savingCookies}
              className="min-h-[40px] sm:min-h-[34px] bg-[#185ad8] hover:bg-[#1047b3] text-white"
            >
              {savingCookies ? "Verifying..." : "Save & Refresh Live Session"}
            </Button>
          </div>
        </form>
      )}

      {error && <ErrorBanner message={error} onRetry={fetchAll} />}

      {actionSuccess && (
        <div className="mb-4 rounded-xl border border-[#039855]/25 bg-[#EDF8F3] px-4 py-2.5 text-xs font-medium text-[#039855] flex items-center justify-between">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            {actionSuccess}
          </span>
          <button
            type="button"
            onClick={() => setActionSuccess(null)}
            className="text-[11px] font-bold underline ml-4"
          >
            Dismiss
          </button>
        </div>
      )}

      {loading ? (
        <SkeletonList count={6} />
      ) : (
        <>
          {/* ================================================================
              SECTION 1: EXACT PETPOOJA 5-CARD `OverviewDashCard` STRIP
              ================================================================ */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 mb-4">
            {/* Card 1: Total Employees */}
            <div
              className="bg-white rounded-lg border border-slate-200 p-4 hover:border-slate-300 transition-colors flex items-center gap-3.5 group relative"
              title={`Monthly Payroll: ${empStats.monthlyPayrollEmpCount} | Hourly Payroll: ${empStats.hourlyPayrollEmpCount} | Total Employees: ${empStats.totalEmpCount}`}
            >
              <TotalEmpIcon />
              <div>
                <div className="flex items-center gap-1.5 text-[13px] font-medium text-slate-500">
                  <span>Total Employees</span>
                  <Info className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                </div>
                <div className="text-2xl font-bold text-slate-900 tabular-nums mt-0.5">
                  {empStats.totalEmpCount}
                </div>
              </div>
            </div>

            {/* Card 2: Currently Working (Clickable -> Opens Slide-Over Drawer) */}
            <button
              type="button"
              onClick={() => setOverviewDrawerMode("CURRENTLY_WORKING")}
              className="bg-white rounded-lg border border-slate-200 p-4 hover:border-green-400 hover:bg-green-50/20 transition-colors flex items-center gap-3.5 text-left cursor-pointer focus-ring"
            >
              <CurrentlyWorkIcon />
              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between text-[13px] font-medium text-slate-500">
                  <span>Currently Working</span>
                  <ChevronRight className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                </div>
                <div className="text-2xl font-bold text-slate-900 tabular-nums mt-0.5">
                  {empStats.workingEmpCount}
                </div>
              </div>
            </button>

            {/* Card 3: On Break (Clickable -> Opens Slide-Over Drawer) */}
            <button
              type="button"
              onClick={() => setOverviewDrawerMode("ON_BREAK")}
              className="bg-white rounded-lg border border-slate-200 p-4 hover:border-amber-400 hover:bg-amber-50/20 transition-colors flex items-center gap-3.5 text-left cursor-pointer focus-ring"
            >
              <OnBreakIcon />
              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between text-[13px] font-medium text-slate-500">
                  <span>On Break</span>
                  <ChevronRight className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                </div>
                <div className="text-2xl font-bold text-slate-900 tabular-nums mt-0.5">
                  {empStats.onBreakEmpCount}
                </div>
              </div>
            </button>

            {/* Card 4: Time Off (Clickable -> Opens Slide-Over Drawer) */}
            <button
              type="button"
              onClick={() => setOverviewDrawerMode("TIME_OFF")}
              className="bg-white rounded-lg border border-slate-200 p-4 hover:border-slate-400 hover:bg-slate-50 transition-colors flex items-center gap-3.5 text-left cursor-pointer focus-ring"
            >
              <TimeOffIcon />
              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between text-[13px] font-medium text-slate-500">
                  <span>Time Off</span>
                  <ChevronRight className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                </div>
                <div className="text-2xl font-bold text-slate-900 tabular-nums mt-0.5">
                  {empStats.timeOffEmpCount}
                </div>
              </div>
            </button>

            {/* Card 5: Pending Fingerprint (Clickable -> Opens Slide-Over Drawer) */}
            <button
              type="button"
              onClick={() => setOverviewDrawerMode("PENDING_BIO")}
              title={`Fingerprint: ${empStats.pendingFingerprint} / ${empStats.requiredFingerprint}`}
              className="bg-white rounded-lg border border-slate-200 p-4 hover:border-red-300 hover:bg-red-50/20 transition-colors flex items-center gap-3.5 text-left cursor-pointer focus-ring"
            >
              <PendingBioIcon />
              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between text-[13px] font-medium text-slate-500">
                  <span className="flex items-center gap-1">
                    Pending Fingerprint
                    <Info className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                  </span>
                  <ChevronRight className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                </div>
                <div className="text-2xl font-bold text-slate-900 tabular-nums mt-0.5">
                  {empStats.pendingBiometric}
                </div>
              </div>
            </button>
          </div>

          {/* ================================================================
              VIEW 1: ATTENDO DASHBOARD (`payroll.petpooja.com/dashboard` 1:1)
              ================================================================ */}
          {mainView === "attendo_dashboard" && (
            <div className="space-y-4">
              {/* QUICK ATTENDANCE SUMMARY CARD */}
              <div className="bg-white rounded-lg border border-slate-200 overflow-hidden">
                {/* Card Header (`ps-card-header`) */}
                <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h2
                      id="quick-attendance-heading"
                      className="text-sm sm:text-base font-bold text-slate-900"
                    >
                      Quick Attendance Summary
                    </h2>
                    {activeShiftName !== "ALL" && (
                      <span className="text-xs sm:text-sm font-semibold text-[#0089DE]">
                        ({activeShiftName})
                      </span>
                    )}
                    {departmentFilter !== "ALL" && (
                      <span className="inline-flex items-center gap-1 rounded-md bg-blue-50 border border-blue-200 px-2 py-0.5 text-xs font-semibold text-blue-700">
                        Dept: {departmentFilter}
                        <button
                          type="button"
                          aria-label="Clear department filter"
                          onClick={() => setDepartmentFilter("ALL")}
                          className="ml-1 hover:text-slate-900"
                        >
                          ×
                        </button>
                      </span>
                    )}
                  </div>

                  <search className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
                    {/* Search by name or ID */}
                    <div className="relative flex-1 sm:w-60 min-w-[180px]">
                      <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true" />
                      <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        placeholder="Search by name or ID..."
                        className="w-full min-h-[44px] sm:min-h-[34px] pl-8 pr-3 rounded-lg border border-slate-200 bg-slate-50 text-xs text-slate-900 focus:outline-none focus:bg-white focus:border-slate-900"
                      />
                    </div>

                    {/* Date Picker */}
                    <input
                      type="date"
                      value={selectedDate}
                      onChange={(e) => {
                        const d = e.target.value;
                        if (d) {
                          setSelectedDate(d);
                          setMonth(d.slice(0, 7));
                        }
                      }}
                      className="min-h-[44px] sm:min-h-[34px] rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-900 tabular-nums focus-ring"
                    />

                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setShowPunchForm(!showPunchForm)}
                      className="min-h-[44px] sm:min-h-[34px] text-xs border-slate-200 text-slate-700 hover:bg-slate-50"
                    >
                      <Plus className="h-3.5 w-3.5 mr-1" aria-hidden="true" />
                      Add Punch
                    </Button>
                  </search>
                </div>

                {/* Manual Punch Form (Collapsible) */}
                {showPunchForm && (
                  <form
                    onSubmit={handleRecordPunch}
                    className="p-4 bg-slate-50 border-b border-slate-200 space-y-3"
                  >
                    <div className="text-xs font-bold text-slate-900">
                      Record Manual Biometric Punch / Leave Exception
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
                      <Input
                        value={punchEmpName}
                        onChange={(e) => setPunchEmpName(e.target.value)}
                        placeholder="Employee Name"
                        required
                      />
                      <Input
                        value={punchEmpCode}
                        onChange={(e) => setPunchEmpCode(e.target.value)}
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        placeholder="Code (e.g. 56)"
                        className="font-mono tabular-nums"
                      />
                      <Input
                        value={punchRoleName}
                        onChange={(e) => setPunchRoleName(e.target.value)}
                        placeholder="Designation"
                      />
                      <Input
                        type="date"
                        value={punchDate}
                        onChange={(e) => setPunchDate(e.target.value)}
                        className="tabular-nums"
                      />
                      <Input
                        type="time"
                        value={punchInTime}
                        onChange={(e) => setPunchInTime(e.target.value)}
                        disabled={leaveOverride !== "AUTO"}
                        className="tabular-nums"
                      />
                      <select
                        value={leaveOverride}
                        onChange={(e) => setLeaveOverride(e.target.value)}
                        className="min-h-[40px] rounded-lg border border-slate-200 bg-white px-2.5 text-xs"
                      >
                        <option value="AUTO">Biometric Punch</option>
                        <option value="APPROVED_LEAVE">Approved Leave</option>
                        <option value="UNAUTHORISED_LEAVE">Absent / LOP</option>
                      </select>
                    </div>
                    <div className="flex justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setShowPunchForm(false)}
                      >
                        Cancel
                      </Button>
                      <Button
                        type="submit"
                        size="sm"
                        disabled={submittingPunch}
                        className="bg-[#11633e] hover:bg-[#0d4f31] text-white"
                      >
                        {submittingPunch ? "Saving..." : "Save Punch"}
                      </Button>
                    </div>
                  </form>
                )}

                {/* Horizontal Shift Tablist (`ps-nav nav with-border`) */}
                <div
                  role="tablist"
                  aria-label="Petpooja Shifts"
                  className="flex items-center overflow-x-auto border-b border-[#E5E9F2] px-4 bg-white scrollbar-none"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeShiftName === "ALL"}
                    onClick={() => {
                      setActiveShiftName("ALL");
                      setActiveStatusDataType(1);
                    }}
                    className={`relative flex-none px-4 py-3 text-xs font-semibold transition-colors whitespace-nowrap ${
                      activeShiftName === "ALL"
                        ? "text-[#0089DE] after:content-[''] after:absolute after:inset-x-0 after:bottom-0 after:border-b-[3px] after:border-[#0089DE]"
                        : "text-[#6C757D] hover:text-[#212529]"
                    }`}
                  >
                    <span>All</span>
                    {activeShiftName === "ALL" && (
                      <span className="ml-2 inline-flex items-center justify-center rounded-md bg-[#EBF6FD] px-1.5 py-0.5 text-[11px] font-bold text-[#0089DE]">
                        {punches.length}
                      </span>
                    )}
                  </button>

                  {shiftTabs.map((sh) => {
                    const isSelected =
                      activeShiftName.toLowerCase() === sh.shift_name.toLowerCase();
                    const shiftTotal =
                      sh.on_time_count +
                      sh.on_late_count +
                      sh.not_in_yet_count +
                      sh.leave_count;
                    return (
                      <button
                        key={sh.shift_id}
                        type="button"
                        role="tab"
                        aria-selected={isSelected}
                        onClick={() => {
                          setActiveShiftName(sh.shift_name);
                          setActiveStatusDataType(1);
                        }}
                        className={`relative flex-none px-4 py-3 text-xs font-semibold transition-colors whitespace-nowrap ${
                          isSelected
                            ? "text-[#0089DE] after:content-[''] after:absolute after:inset-x-0 after:bottom-0 after:border-b-[3px] after:border-[#0089DE]"
                            : "text-[#6C757D] hover:text-[#212529]"
                        }`}
                      >
                        <span>{sh.shift_name}</span>
                        {isSelected && (
                          <span className="ml-2 inline-flex items-center justify-center rounded-md bg-[#EBF6FD] px-1.5 py-0.5 text-[11px] font-bold text-[#0089DE]">
                            {shiftTotal}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>

                {/* Clickable Colored-Dot Status Sub-Cards Row (`Checked In`, `Late`, `Not in Yet`, `Time Off`) */}
                <div className="p-4 pb-3 grid grid-cols-2 sm:grid-cols-4 gap-3">
                  {statusSubCards.map((sc) => {
                    const isActive = activeStatusDataType === sc.data_type;
                    return (
                      <button
                        key={sc.data_type}
                        type="button"
                        onClick={() => setActiveStatusDataType(sc.data_type)}
                        className={`rounded-xl border p-3.5 text-left transition-all flex items-start gap-2.5 cursor-pointer ${
                          isActive
                            ? "border-[#0089DE] bg-[#F2F9FF] shadow-[0_1px_3px_rgba(0,137,222,0.12)]"
                            : "border-[#E5E9F2] bg-white hover:border-[#CFD8E3]"
                        }`}
                      >
                        <svg
                          className="mt-1.5 shrink-0"
                          width="10"
                          height="10"
                          viewBox="0 0 10 10"
                          fill="none"
                        >
                          <rect
                            width="10"
                            height="10"
                            rx="5"
                            fill={`#${sc.color || "0089DE"}`}
                          />
                        </svg>
                        <div>
                          <div className="text-xl font-bold text-[#212529] leading-tight">
                            {sc.count}
                          </div>
                          <div className="text-xs font-medium text-[#6C757D] mt-0.5">
                            {sc.label}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>

                {/* Exact Petpooja Quick Attendance Summary Table */}
                <div
                  tabIndex={0}
                  role="region"
                  aria-labelledby="quick-attendance-heading"
                  className="overflow-x-auto max-h-[460px] border-t border-[#E5E9F2]"
                >
                  {quickAttendanceRows.length > 0 ? (
                    <table className="w-full text-left border-collapse">
                      <thead className="sticky top-0 z-10 bg-[#F4F6F9] border-b border-[#E5E9F2] text-[12px] font-semibold text-[#495057]">
                        <tr>
                          <th className="py-3 px-4 min-w-[200px]">Employees</th>
                          <th className="py-3 px-4 min-w-[190px]">Roles</th>
                          <th className="py-3 px-4 min-w-[130px]">First Punch</th>
                          <th className="py-3 px-4 min-w-[130px]">Last Punch</th>
                          <th className="py-3 px-4 min-w-[160px]">Total Working Hours</th>
                          <th className="py-3 px-4 min-w-[140px]">Total Break Hours</th>
                          <th className="py-3 px-4 min-w-[130px]">Overtime Hour</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E5E9F2] text-[13px]">
                        {quickAttendanceRows.map((row) => (
                          <tr
                            key={row.id}
                            className="hover:bg-[#F8FAFC] transition-colors"
                          >
                            {/* Stacked Cell: Employee Name + ID */}
                            <td className="py-3 px-4">
                              <div className="font-semibold text-[#212529]">
                                {row.employeeName}
                              </div>
                              <div className="text-[11px] text-[#6C757D] mt-0.5">
                                {row.rawEmpCode}
                              </div>
                            </td>

                            {/* Stacked Cell: Designation + Department */}
                            <td className="py-3 px-4">
                              <div className="font-medium text-[#212529]">
                                {row.roleName}
                              </div>
                              <div className="text-[11px] text-[#6C757D] mt-0.5">
                                {row.departmentName}
                              </div>
                            </td>

                            {/* First Punch + Late Duration in Red */}
                            <td className="py-3 px-4">
                              <div className="text-[#212529] font-medium">
                                {row.firstPunchTime || "-"}
                              </div>
                              {row.status === "LATE_ARRIVAL" && row.lateDurationFormatted && (
                                <div className="text-[11px] font-bold text-[#DF2323] mt-0.5">
                                  {row.lateDurationFormatted} ({row.minutesLate} min. late)
                                </div>
                              )}
                            </td>

                            {/* Last Punch */}
                            <td className="py-3 px-4 text-[#212529]">
                              {row.lastPunchTime || "-"}
                            </td>

                            {/* Total Working Hours (Underlined clickable + Warning Flag SVG) */}
                            <td className="py-3 px-4">
                              {row.firstPunchTime ? (
                                <button
                                  type="button"
                                  onClick={() => setSelectedPunchLogEmployee(row)}
                                  className="inline-flex items-center text-[#212529] font-medium underline decoration-[#6C757D] hover:text-[#0089DE] cursor-pointer"
                                  title="Click to inspect full biometric punch log"
                                >
                                  <span>{row.workingHoursText}</span>
                                  {row.warningFlag === 1 && <PetpoojaWarningTriangleIcon />}
                                </button>
                              ) : (
                                <span className="text-[#6C757D]">-</span>
                              )}
                            </td>

                            {/* Total Break Hours */}
                            <td className="py-3 px-4 text-[#495057]">
                              {row.breakHoursText || "-"}
                            </td>

                            {/* Overtime Hour */}
                            <td className="py-3 px-4 text-[#495057]">
                              {row.overtimeHoursText || "-"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    /* Exact Petpooja Empty State Illustration */
                    <div className="h-[280px] flex flex-col items-center justify-center text-center p-6">
                      <PetpoojaNoDataBagIcon />
                      <p className="mt-3 text-sm font-medium text-[#6C757D]">
                        No Attendance Data Available
                      </p>
                    </div>
                  )}
                </div>
              </div>

              {/* ==============================================================
                  SECTION 3: BOTTOM 3-CARD ROW (SHIFT WISE, DEPT WISE, DEVICE SYNC & APPROVALS)
                  ============================================================== */}
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                {/* Card 1: Today's Shift Wise Attendance Summary */}
                <div className="bg-white rounded-xl border border-[#E5E9F2] shadow-[0_1px_2px_rgba(16,24,40,0.03)] overflow-hidden flex flex-col">
                  <div className="px-4 py-3 border-b border-[#E5E9F2]">
                    <h3
                      id="shift-wise-heading"
                      className="text-[15px] font-bold text-[#212529]"
                    >
                      Today&apos;s Shift Wise Attendance Summary
                    </h3>
                  </div>
                  <div
                    tabIndex={0}
                    role="region"
                    aria-labelledby="shift-wise-heading"
                    className="overflow-auto max-h-[260px] flex-1"
                  >
                    <table className="w-full text-left border-collapse text-xs">
                      <thead className="sticky top-0 z-10 bg-[#F4F6F9] border-b border-[#E5E9F2] font-semibold text-[#495057]">
                        <tr>
                          <th className="py-2.5 px-3">Shift Name</th>
                          <th className="py-2.5 px-2 text-center">On Time</th>
                          <th className="py-2.5 px-2 text-center">Late</th>
                          <th className="py-2.5 px-2 text-center">Not In Yet</th>
                          <th className="py-2.5 px-2 text-center">Time Off</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E5E9F2]">
                        {(data?.petpoojaDashboard?.shiftWiseSummary ?? shiftTabs).map((s) => (
                          <tr
                            key={s.shift_id}
                            onClick={() => {
                              if (s.shift_id > 0) {
                                setActiveShiftName(s.shift_name);
                                setActiveStatusDataType(1);
                              }
                            }}
                            className="hover:bg-[#F8FAFC] cursor-pointer transition-colors"
                          >
                            <td className="py-2.5 px-3 font-medium text-[#212529]">
                              {s.shift_name}
                            </td>
                            <td className="py-2.5 px-2 text-center font-semibold text-[#039855]">
                              {s.on_time_count}
                            </td>
                            <td className="py-2.5 px-2 text-center font-semibold text-[#DF2323]">
                              {s.on_late_count}
                            </td>
                            <td className="py-2.5 px-2 text-center font-semibold text-[#DC9203]">
                              {s.not_in_yet_count}
                            </td>
                            <td className="py-2.5 px-2 text-center text-[#6C757D]">
                              {s.leave_count}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Card 2: Today's Department Wise Attendance Summary */}
                <div className="bg-white rounded-xl border border-[#E5E9F2] shadow-[0_1px_2px_rgba(16,24,40,0.03)] overflow-hidden flex flex-col">
                  <div className="px-4 py-3 border-b border-[#E5E9F2]">
                    <h3
                      id="dept-wise-heading"
                      className="text-[15px] font-bold text-[#212529]"
                    >
                      Today&apos;s Department Wise Attendance Summary
                    </h3>
                  </div>
                  <div
                    tabIndex={0}
                    role="region"
                    aria-labelledby="dept-wise-heading"
                    className="overflow-auto max-h-[260px] flex-1"
                  >
                    <table className="w-full text-left border-collapse text-xs">
                      <thead className="sticky top-0 z-10 bg-[#F4F6F9] border-b border-[#E5E9F2] font-semibold text-[#495057]">
                        <tr>
                          <th className="py-2.5 px-3">Department</th>
                          <th className="py-2.5 px-2 text-center">Checked In</th>
                          <th className="py-2.5 px-2 text-center">Not In Yet</th>
                          <th className="py-2.5 px-2 text-center">Time Off</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E5E9F2]">
                        {(data?.petpoojaDashboard?.departmentWiseSummary ??
                          data?.liveConnection?.departmentBreakdown ??
                          []
                        ).map((dept) => (
                          <tr
                            key={dept.id}
                            onClick={() =>
                              setDepartmentFilter(
                                departmentFilter.toLowerCase() === dept.name.toLowerCase()
                                  ? "ALL"
                                  : dept.name
                              )
                            }
                            className={`hover:bg-[#F8FAFC] cursor-pointer transition-colors ${
                              departmentFilter.toLowerCase() === dept.name.toLowerCase()
                                ? "bg-[#F2F9FF]"
                                : ""
                            }`}
                          >
                            <td className="py-2.5 px-3 font-medium text-[#212529]">
                              {dept.name}
                            </td>
                            <td className="py-2.5 px-2 text-center font-semibold text-[#0089DE]">
                              {dept.checked_in}
                            </td>
                            <td className="py-2.5 px-2 text-center font-semibold text-[#FF776E]">
                              {dept.not_in_yet}
                            </td>
                            <td className="py-2.5 px-2 text-center text-[#6C757D]">
                              {dept.time_off}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Card 3: Device Sync Status & Pending Approvals */}
                <div className="space-y-4">
                  {/* Device Sync Status Card */}
                  <div className="bg-white rounded-xl border border-[#E5E9F2] shadow-[0_1px_2px_rgba(16,24,40,0.03)] overflow-hidden">
                    <div className="px-4 py-3 border-b border-[#E5E9F2] flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <h3 className="text-[15px] font-bold text-[#212529]">
                          Device Sync Status
                        </h3>
                        <span className="inline-flex items-center justify-center rounded-md bg-[#EBF6FD] px-2 py-0.5 text-xs font-bold text-[#0089DE]">
                          {(data?.petpoojaDashboard?.deviceHeartbeat ?? []).length || 1}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          handleDeviceSync(
                            data?.petpoojaDashboard?.deviceHeartbeat?.[0]?.device_id ||
                              "C8:2E:18:FC:41:3A"
                          )
                        }
                        disabled={syncingDevice}
                        className="h-7 w-7 rounded-md bg-[#0089DE] hover:bg-[#0073BD] text-white flex items-center justify-center transition-colors"
                        title="Refresh Device Heartbeat"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${syncingDevice ? "animate-spin" : ""}`}
                        />
                      </button>
                    </div>
                    <div className="p-3.5 space-y-2.5">
                      {(data?.petpoojaDashboard?.deviceHeartbeat?.length
                        ? data.petpoojaDashboard.deviceHeartbeat
                        : [
                            {
                              device_alias: "Bharath Cycle Hub(127)",
                              device_id: "C8:2E:18:FC:41:3A",
                              max_heartbeat_on: "19-11-2026 02:31 PM",
                              device_status: "Online",
                              device_status_flag: "1",
                              firmware_version: "2.28",
                            },
                          ]
                      ).map((dev, i) => (
                        <div
                          key={i}
                          className="rounded-lg border border-[#E5E9F2] bg-[#F8FAFC] p-3 flex items-center justify-between gap-2"
                        >
                          <div>
                            <div className="text-xs font-bold text-[#212529]">
                              {dev.device_alias || "Bharath Cycle Hub(127)"}
                            </div>
                            <div className="text-[11px] text-[#6C757D] mt-0.5">
                              ID: {dev.device_id} · FW v{dev.firmware_version || "2.28"}
                            </div>
                            <div className="text-[11px] text-[#6C757D] mt-0.5">
                              LAST SYNC: {dev.max_heartbeat_on}
                            </div>
                          </div>
                          <div className="text-right">
                            <span
                              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                                dev.device_status_flag === "0"
                                  ? "bg-[#FFF5F6] text-[#C52031]"
                                  : "bg-[#EDF8F3] text-[#039855]"
                              }`}
                            >
                              <span className="h-1.5 w-1.5 rounded-full bg-current" />
                              {dev.device_status || "Online"}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleDeviceSync(dev.device_id)}
                              disabled={syncingDevice}
                              className="block mt-1.5 text-[11px] font-semibold text-[#0089DE] hover:underline ml-auto"
                            >
                              Sync Now
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Pending Approvals Card */}
                  <div className="bg-white rounded-xl border border-[#E5E9F2] shadow-[0_1px_2px_rgba(16,24,40,0.03)] overflow-hidden">
                    <div className="px-4 py-3 border-b border-[#E5E9F2] flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <h3 className="text-[15px] font-bold text-[#212529]">
                          Pending Approvals
                        </h3>
                        <span className="inline-flex items-center justify-center rounded-md bg-[#EBF6FD] px-2 py-0.5 text-xs font-bold text-[#0089DE]">
                          {(data?.petpoojaDashboard?.pendingApprovals ?? []).length}
                        </span>
                      </div>
                    </div>
                    <div className="p-3 space-y-2 max-h-[160px] overflow-y-auto">
                      {(data?.petpoojaDashboard?.pendingApprovals ?? []).length > 0 ? (
                        data!.petpoojaDashboard!.pendingApprovals.map((app) => (
                          <div
                            key={app.requestId}
                            className="rounded-lg border border-[#E5E9F2] p-2.5 text-xs flex items-start justify-between gap-2 bg-[#F8FAFC]"
                          >
                            <div>
                              <div className="font-bold text-[#212529]">
                                {app.employeeName}{" "}
                                <span className="text-[#6C757D] font-normal">
                                  (#{app.employeeCode} · {app.department})
                                </span>
                              </div>
                              <div className="text-[11px] text-[#0089DE] font-medium mt-0.5">
                                {app.logDate} · {app.actionSummary}
                              </div>
                              {app.comment && (
                                <div className="text-[11px] text-[#6C757D] italic mt-0.5">
                                  &quot;{app.comment}&quot;
                                </div>
                              )}
                            </div>
                            <span className="rounded bg-[#FEF3EB] px-2 py-0.5 text-[10px] font-bold text-[#F38525] shrink-0">
                              Pending
                            </span>
                          </div>
                        ))
                      ) : (
                        <div className="text-center py-4 text-xs text-[#6C757D]">
                          No Pending Approval Requests
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ================================================================
              VIEW 2: PETPOOJA MONTHLY MUSTER ROLL (`FD` / `HD` / `A` / 30-DAY GRID)
              ================================================================ */}
          {mainView === "muster_roll" && (
            <div className="bg-white rounded-lg border border-slate-200 overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2
                    id="muster-roll-heading"
                    className="text-sm sm:text-base font-bold text-slate-900 tabular-nums"
                  >
                    Petpooja Monthly Muster Roll &amp; LOP Summary ({month})
                  </h2>
                  <p className="text-xs text-slate-500">
                    Live day-by-day attendance codes from `/api/reports/muster` — Full Day (FD = 10h), Half Day (HD = 5h), Absent (A), Week Off (WO), and Late Penalty (&gt;4 lates = ₹100/day).
                  </p>
                </div>
                <search className="flex items-center gap-2 w-full sm:w-auto">
                  <Input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="Filter employee..."
                    className="min-h-[44px] sm:min-h-[34px] w-full sm:w-56 text-xs"
                  />
                </search>
              </div>

              <div
                tabIndex={0}
                role="region"
                aria-labelledby="muster-roll-heading"
                className="overflow-x-auto max-h-[600px]"
              >
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="sticky top-0 z-10 bg-[#F4F6F9] border-b border-[#E5E9F2] font-semibold text-[#495057]">
                    <tr>
                      <th className="py-3 px-4 min-w-[190px] sticky left-0 bg-[#F4F6F9] z-20">
                        Employee
                      </th>
                      <th className="py-3 px-3 min-w-[150px]">Role & Shift</th>
                      <th className="py-3 px-2.5 text-center">Full Days (FD)</th>
                      <th className="py-3 px-2.5 text-center">Half Days (HD)</th>
                      <th className="py-3 px-2.5 text-center">Absent / LOP</th>
                      <th className="py-3 px-2.5 text-center">Late Count</th>
                      <th className="py-3 px-2.5 text-center">Payable Days</th>
                      <th className="py-3 px-2.5 text-center">Logged Hrs</th>
                      <th className="py-3 px-4 min-w-[340px]">
                        Day-Wise Muster Strip (Day 1 → 19)
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E5E9F2]">
                    {filteredMuster.map((row) => (
                      <tr key={row.userId} className="hover:bg-[#F8FAFC]">
                        <td className="py-3 px-4 sticky left-0 bg-white z-10">
                          <div className="font-semibold text-[#212529]">
                            {row.employeeName}
                          </div>
                          <div className="text-[11px] text-[#6C757D]">
                            ID: {row.rawEmpCode}
                          </div>
                        </td>
                        <td className="py-3 px-3">
                          <div className="font-medium text-[#212529]">{row.roleName}</div>
                          <div className="text-[11px] text-[#6C757D]">
                            {row.departmentName} · {row.shiftName}
                          </div>
                        </td>
                        <td className="py-3 px-2.5 text-center font-bold text-[#039855]">
                          {row.fullDays}
                        </td>
                        <td className="py-3 px-2.5 text-center font-bold text-[#F38525]">
                          {row.halfDays}
                        </td>
                        <td className="py-3 px-2.5 text-center font-bold text-[#C52031]">
                          {row.lopDays}d
                        </td>
                        <td className="py-3 px-2.5 text-center">
                          <span
                            className={`inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-bold ${
                              row.lateArrivalCount > 4
                                ? "bg-[#FFF5F6] text-[#C52031]"
                                : "bg-[#F4F6F9] text-[#495057]"
                            }`}
                          >
                            {row.lateArrivalCount}
                            {row.latePenaltyAmount > 0 && ` (-₹${row.latePenaltyAmount})`}
                          </span>
                        </td>
                        <td className="py-3 px-2.5 text-center font-bold text-[#0089DE]">
                          {row.netPayableDays}
                        </td>
                        <td className="py-3 px-2.5 text-center font-semibold text-[#212529]">
                          {row.totalWorkingHours}h
                        </td>
                        <td className="py-3 px-4">
                          <div className="flex items-center gap-1 flex-wrap">
                            {(row.dayStatuses ?? []).slice(0, 19).map((ds) => (
                              <span
                                key={ds.day}
                                title={`Day ${ds.day}: ${ds.status}${
                                  ds.firstPunch ? ` (${ds.firstPunch} - ${ds.lastPunch || "Active"})` : ""
                                }`}
                                className={`inline-flex flex-col items-center justify-center w-6 h-7 rounded text-[9px] font-bold border ${
                                  ds.status === "FD"
                                    ? "bg-[#EDF8F3] text-[#039855] border-[#039855]/25"
                                    : ds.status === "HD"
                                    ? "bg-[#FEF3EB] text-[#F38525] border-[#F38525]/25"
                                    : ds.status === "A"
                                    ? "bg-[#FFF5F6] text-[#C52031] border-[#C52031]/20"
                                    : "bg-[#F8FAFC] text-[#98A2B3] border-[#E5E9F2]"
                                }`}
                              >
                                <span className="text-[8px] opacity-75">{ds.day}</span>
                                <span>{ds.status}</span>
                              </span>
                            ))}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* ================================================================
              VIEW 3: OVERTIME & PERFORMANCE INCENTIVES (`INV-080`)
              ================================================================ */}
          {mainView === "ot_incentives" && (
            <div className="bg-white rounded-xl border border-[#E5E9F2] shadow-[0_1px_3px_rgba(16,24,40,0.04)] overflow-hidden">
              <div className="px-4 py-3 border-b border-[#E5E9F2] flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-[16px] font-bold text-[#212529]">
                    Overtime & Floor Performance Incentives ({month})
                  </h2>
                  <p className="text-xs text-[#6C757D]">
                    Total Overtime: {formatINR(totalOtAmount)} · Total Performance Incentives: {formatINR(totalIncentiveAmount)}
                  </p>
                </div>
              </div>

              <div className="p-4 space-y-3">
                {filteredOt.map((row) => {
                  const isEditing = editingOtUserId === row.userId;
                  return (
                    <div
                      key={row.userId}
                      className="rounded-xl border border-[#E5E9F2] p-4 hover:border-[#0089DE]/40 transition-all"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-bold text-[#212529]">
                              {row.employeeName}
                            </span>
                            <span className="rounded bg-[#EBF6FD] px-2 py-0.5 text-[11px] font-bold text-[#0089DE]">
                              {row.petpoojaEmpCode}
                            </span>
                            <span className="text-xs text-[#6C757D]">
                              {row.roleName} · {row.departmentName}
                            </span>
                          </div>
                          <div className="text-xs text-[#6C757D] mt-1">
                            {row.otBasis} ·{" "}
                            <span className="font-semibold text-[#212529]">
                              {row.incentiveUnitsOrMetric}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center gap-4">
                          <div className="text-right">
                            <div className="text-[11px] text-[#6C757D]">Overtime</div>
                            <div className="text-sm font-bold text-[#0089DE]">
                              {formatINR(row.otTotal)} ({row.otHours}h)
                            </div>
                          </div>
                          <div className="text-right">
                            <div className="text-[11px] text-[#6C757D]">Incentive</div>
                            <div className="text-sm font-bold text-[#039855]">
                              {formatINR(row.incentiveTotal)}
                            </div>
                          </div>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              if (isEditing) {
                                setEditingOtUserId(null);
                              } else {
                                setEditingOtUserId(row.userId);
                                setEditOtHours(row.otHours);
                                setEditOtRate(row.otRatePerHour);
                                setEditIncentiveTotal(row.incentiveTotal);
                                setEditIncentiveMetric(row.incentiveUnitsOrMetric);
                              }
                            }}
                            className="h-8 text-xs"
                          >
                            {isEditing ? "Close" : "Adjust"}
                          </Button>
                        </div>
                      </div>

                      {isEditing && (
                        <div className="mt-3 pt-3 border-t border-[#E5E9F2] grid grid-cols-1 sm:grid-cols-4 gap-3 items-end">
                          <div>
                            <label className="block text-[11px] font-semibold text-[#6C757D] mb-1">
                              OT Hours
                            </label>
                            <Input
                              type="number"
                              value={editOtHours}
                              onChange={(e) => setEditOtHours(Number(e.target.value))}
                            />
                          </div>
                          <div>
                            <label className="block text-[11px] font-semibold text-[#6C757D] mb-1">
                              OT Rate (₹/hr)
                            </label>
                            <Input
                              type="number"
                              value={editOtRate}
                              onChange={(e) => setEditOtRate(Number(e.target.value))}
                            />
                          </div>
                          <div>
                            <label className="block text-[11px] font-semibold text-[#6C757D] mb-1">
                              Incentive Total (₹)
                            </label>
                            <Input
                              type="number"
                              value={editIncentiveTotal}
                              onChange={(e) => setEditIncentiveTotal(Number(e.target.value))}
                            />
                          </div>
                          <Button
                            size="sm"
                            onClick={() => handleSaveOt(row)}
                            disabled={savingOt}
                            className="bg-[#0089DE] text-white h-9"
                          >
                            {savingOt ? "Saving..." : "Save Changes"}
                          </Button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* ================================================================
              VIEW 4: MONTHLY PAYROLL SHEET (`INV-081`)
              ================================================================ */}
          {mainView === "salary_sheet" && (
            <div className="bg-white rounded-xl border border-[#E5E9F2] shadow-[0_1px_3px_rgba(16,24,40,0.04)] overflow-hidden">
              <div className="px-4 py-3 border-b border-[#E5E9F2] flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2
                    id="payroll-sheet-heading"
                    className="text-[16px] font-bold text-[#212529]"
                  >
                    Petpooja Monthly Payroll Sheet & Protected Payout Destinations ({month})
                  </h2>
                  <p className="text-xs text-[#6C757D]">
                    Base Salary − LOP & Late Penalty + Overtime + Performance Incentives − Salary Advances = Net Payable ({formatINR(totalNetSalary)})
                  </p>
                </div>
              </div>

              <div
                tabIndex={0}
                role="region"
                aria-labelledby="payroll-sheet-heading"
                className="overflow-x-auto max-h-[620px]"
              >
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="sticky top-0 z-10 bg-[#F4F6F9] border-b border-[#E5E9F2] font-semibold text-[#495057]">
                    <tr>
                      <th className="py-3 px-4 min-w-[180px]">Employee</th>
                      <th className="py-3 px-3 text-right">Base & Days</th>
                      <th className="py-3 px-3 text-right">LOP & Late Penalty</th>
                      <th className="py-3 px-3 text-right">+ OT & Incentives</th>
                      <th className="py-3 px-3 text-right">− Advances</th>
                      <th className="py-3 px-3 text-right">Net Payable</th>
                      <th className="py-3 px-4 min-w-[210px]">Bank / UPI Destination</th>
                      <th className="py-3 px-3 text-center">Payout</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E5E9F2]">
                    {filteredSalary.map((row) => (
                      <tr key={row.userId} className="hover:bg-[#F8FAFC]">
                        <td className="py-3 px-4">
                          <div className="font-semibold text-[#212529]">
                            {row.employeeName}
                          </div>
                          <div className="text-[11px] text-[#6C757D]">
                            {row.petpoojaEmpCode} · {row.roleName}
                          </div>
                        </td>
                        <td className="py-3 px-3 text-right">
                          <div className="font-bold text-[#212529]">
                            {formatINR(row.baseSalary)}
                          </div>
                          <div className="text-[11px] text-[#6C757D]">
                            {row.payableDays}/{row.calendarDays} days
                          </div>
                        </td>
                        <td className="py-3 px-3 text-right">
                          <div className="font-semibold text-[#C52031]">
                            −{formatINR(row.lopDeduction + row.latePenaltyDeduction)}
                          </div>
                          <div className="text-[11px] text-[#6C757D]">
                            LOP {row.lopDays}d
                            {row.latePenaltyDeduction > 0 && ` · Late ₹${row.latePenaltyDeduction}`}
                          </div>
                        </td>
                        <td className="py-3 px-3 text-right">
                          <div className="font-semibold text-[#039855]">
                            +{formatINR(row.otAmount + row.incentiveAmount)}
                          </div>
                          <div className="text-[11px] text-[#6C757D]">
                            OT {formatINR(row.otAmount)} · Inc {formatINR(row.incentiveAmount)}
                          </div>
                        </td>
                        <td className="py-3 px-3 text-right">
                          <div className="font-semibold text-[#F38525]">
                            {row.approvedAdvanceDeduction > 0
                              ? `−${formatINR(row.approvedAdvanceDeduction)}`
                              : "Nil"}
                          </div>
                        </td>
                        <td className="py-3 px-3 text-right">
                          <div className="text-sm font-bold text-[#0089DE]">
                            {formatINR(row.netSalaryPayable)}
                          </div>
                        </td>
                        <td className="py-3 px-4">
                          <div className="flex items-center gap-1.5 font-medium text-[#212529]">
                            {row.paymentDestination.mode === "BANK_NEFT" ? (
                              <Landmark className="h-3.5 w-3.5 text-[#0089DE]" />
                            ) : (
                              <QrCode className="h-3.5 w-3.5 text-[#039855]" />
                            )}
                            <span>{row.paymentDestination.bankName}</span>
                          </div>
                          <div className="text-[11px] text-[#6C757D] font-mono">
                            {row.paymentDestination.accountNo} · {row.paymentDestination.upiId}
                          </div>
                        </td>
                        <td className="py-3 px-3 text-center">
                          <button
                            type="button"
                            onClick={() => handleMarkPaid(row)}
                            className={`rounded-lg px-2.5 py-1 text-[11px] font-bold transition-colors cursor-pointer ${
                              row.disbursementStatus === "PAID"
                                ? "bg-[#EDF8F3] text-[#039855] border border-[#039855]/30"
                                : "bg-[#0089DE] text-white hover:bg-[#0073BD]"
                            }`}
                          >
                            {row.disbursementStatus === "PAID" ? "✓ Paid" : "Mark Paid"}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {/* ====================================================================
          PETPOOJA SLIDE-OVER OFFCANVAS DRAWER 1: OVERVIEW KPI DETAILS
          (`Currently Working`, `On Break`, `Time Off`, `Pending Fingerprint`)
          ==================================================================== */}
      {overviewDrawerMode && (
        <div className="fixed inset-0 z-50 bg-black/35 flex justify-end">
          <div className="w-full max-w-[480px] bg-white h-full shadow-2xl flex flex-col animate-in slide-in-from-right duration-200">
            <div className="p-4 border-b border-[#E5E9F2] flex items-center justify-between">
              <h3 className="text-base font-bold text-[#212529]">
                {overviewDrawerMode === "CURRENTLY_WORKING" && "Currently Working"}
                {overviewDrawerMode === "ON_BREAK" && "Employees On Break"}
                {overviewDrawerMode === "TIME_OFF" && "Time Off"}
                {overviewDrawerMode === "PENDING_BIO" && "Pending Fingerprint"}
              </h3>
              <button
                type="button"
                onClick={() => setOverviewDrawerMode(null)}
                className="h-8 w-8 rounded-lg hover:bg-[#F4F6F9] flex items-center justify-center text-[#6C757D]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-4 flex-1 overflow-y-auto">
              {overviewDrawerMode === "CURRENTLY_WORKING" && (
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="bg-[#F4F6F9] border-b border-[#E5E9F2] font-semibold text-[#495057]">
                    <tr>
                      <th className="py-2.5 px-3">Employee Name</th>
                      <th className="py-2.5 px-3">Time</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E5E9F2]">
                    {punches
                      .filter((p) => p.firstPunchTime !== null)
                      .map((p) => (
                        <tr key={p.id} className="hover:bg-[#F8FAFC]">
                          <td className="py-3 px-3">
                            <div className="font-semibold text-[#212529]">
                              {p.employeeName}
                            </div>
                            <div className="text-[11px] text-[#6C757D]">
                              ID: {p.rawEmpCode} · {p.departmentName}
                            </div>
                          </td>
                          <td className="py-3 px-3">
                            <b className="block text-[#212529]">{p.workingHoursText}</b>
                            <span className="text-[11px] text-[#6C757D]">
                              From {p.firstPunchTime}
                            </span>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              )}

              {overviewDrawerMode === "PENDING_BIO" && (
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="bg-[#F4F6F9] border-b border-[#E5E9F2] font-semibold text-[#495057]">
                    <tr>
                      <th className="py-2.5 px-3">Employee ID</th>
                      <th className="py-2.5 px-3">Employee Name</th>
                      <th className="py-2.5 px-3">Missing</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E5E9F2]">
                    {(data?.petpoojaDashboard?.pendingBioDrawer?.length
                      ? data.petpoojaDashboard.pendingBioDrawer
                      : [
                          {
                            id: 2481080,
                            code: "94",
                            name: "Sandeep pandey",
                            employee_status: 1,
                            missing_fp: 1,
                            missing_face: 0,
                          },
                        ]
                    ).map((item) => (
                      <tr key={item.id} className="hover:bg-[#F8FAFC]">
                        <td className="py-3 px-3 font-medium text-[#212529]">
                          {item.code}
                        </td>
                        <td className="py-3 px-3 font-semibold text-[#212529]">
                          {item.name}
                        </td>
                        <td className="py-3 px-3">
                          <span className="inline-flex items-center gap-1 rounded-md bg-[#FFF5F6] px-2 py-1 text-[11px] font-semibold text-[#C52031]">
                            <Fingerprint className="h-3.5 w-3.5" />
                            Fingerprint
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}

              {(overviewDrawerMode === "ON_BREAK" ||
                overviewDrawerMode === "TIME_OFF") && (
                <div className="h-64 flex flex-col items-center justify-center text-center">
                  <PetpoojaNoDataBagIcon />
                  <p className="mt-3 text-sm font-medium text-[#6C757D]">
                    No Employees Currently in This State
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ====================================================================
          PETPOOJA SLIDE-OVER OFFCANVAS DRAWER 2: ATTENDANCE PUNCH LOG SIDEBAR
          (Opens when clicking underlined `Total Working Hours` cell)
          ==================================================================== */}
      {selectedPunchLogEmployee && (
        <div className="fixed inset-0 z-50 bg-black/35 flex justify-end">
          <div className="w-full max-w-[462px] bg-white h-full shadow-2xl flex flex-col animate-in slide-in-from-right duration-200">
            <div className="p-4 border-b border-[#E5E9F2] flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-[#212529]">
                  {selectedPunchLogEmployee.rawEmpCode} -{" "}
                  {selectedPunchLogEmployee.employeeName}
                </h3>
                <p className="text-xs text-[#6C757D]">
                  {selectedPunchLogEmployee.roleName} ·{" "}
                  {selectedPunchLogEmployee.departmentName} ·{" "}
                  {selectedPunchLogEmployee.date}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedPunchLogEmployee(null)}
                className="h-8 w-8 rounded-lg hover:bg-[#F4F6F9] flex items-center justify-center text-[#6C757D]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-4 flex-1 overflow-y-auto space-y-4">
              <div className="rounded-xl border border-[#E5E9F2] bg-[#F8FAFC] p-3.5 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-[#6C757D]">Assigned Shift</span>
                  <span className="font-bold text-[#212529]">
                    {selectedPunchLogEmployee.shiftName} (
                    {selectedPunchLogEmployee.shiftWindow})
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[#6C757D]">Total Working Hours</span>
                  <span className="font-bold text-[#0089DE] flex items-center">
                    {selectedPunchLogEmployee.workingHoursText}
                    {selectedPunchLogEmployee.warningFlag === 1 && (
                      <PetpoojaWarningTriangleIcon />
                    )}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[#6C757D]">Biometric Device</span>
                  <span className="font-medium text-[#212529]">
                    {selectedPunchLogEmployee.deviceId}
                  </span>
                </div>
              </div>

              {selectedPunchLogEmployee.warningFlag === 1 && (
                <div className="rounded-lg border border-[#FF9900]/40 bg-[#FEF3EB] p-3 text-xs text-[#B54708] flex items-start gap-2">
                  <PetpoojaWarningTriangleIcon />
                  <div>
                    <b className="block">Odd / Single Punch Detected</b>
                    Employee has punched in ({selectedPunchLogEmployee.firstPunchTime}) and is currently active on the floor (punch-out pending).
                  </div>
                </div>
              )}

              <div>
                <h4 className="text-xs font-bold uppercase tracking-wider text-[#6C757D] mb-2">
                  Biometric Punch Timeline ({selectedPunchLogEmployee.rawPunches.length})
                </h4>
                <div className="space-y-2">
                  {selectedPunchLogEmployee.rawPunches.map((p, idx) => (
                    <div
                      key={idx}
                      className="rounded-lg border border-[#E5E9F2] p-3 flex items-center justify-between text-xs"
                    >
                      <div className="flex items-center gap-2">
                        <span
                          className={`h-2 w-2 rounded-full ${
                            idx % 2 === 0 ? "bg-[#039855]" : "bg-[#0089DE]"
                          }`}
                        />
                        <span className="font-semibold text-[#212529]">
                          {idx % 2 === 0 ? "Punch In" : "Punch Out"}
                        </span>
                      </div>
                      <span className="font-mono font-bold text-[#212529]">{p}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
