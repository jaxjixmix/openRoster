import { pb } from "./pb";
import type {
  Availability,
  BlackoutDate,
  Certification,
  Employee,
  EmployeeCertification,
  Holiday,
  Location,
  ManagerKioskPinStatus,
  KioskDevice,
  PayPeriod,
  PayRate,
  PayRule,
  PtoEntry,
  PayRun,
  PayStub,
  Punch,
  Shift,
  ShiftSwap,
  ShiftTemplate,
  TimeOffRequest,
  Timesheet,
  TimesheetEntry,
  DocumentRecord,
  Department,
  Position,
} from "./types";

export function pbDate(value: string): string {
  return value.includes("T") ? value.replace("T", " ") : value;
}

export const SHIFT_EXPAND = "employee,location,department,position";
export const EMPLOYEE_EXPAND = "user,location,department,position,manager";

export async function getShiftsBetween(
  startIso: string,
  endIso: string,
  opts: { employee?: string; location?: string } = {},
): Promise<Shift[]> {
  let filter = pb.filter("starts_at >= {:start} && starts_at < {:end}", {
    start: pbDate(startIso),
    end: pbDate(endIso),
  });
  if (opts.employee) {
    filter += " && " + pb.filter("employee = {:employee}", { employee: opts.employee });
  }
  if (opts.location) {
    filter += " && " + pb.filter("location = {:location}", { location: opts.location });
  }
  return pb.collection("shifts").getFullList<Shift>({
    filter,
    expand: SHIFT_EXPAND,
    sort: "starts_at",
  });
}

export async function getEmployees(): Promise<Employee[]> {
  return pb.collection("employees").getFullList<Employee>({
    expand: EMPLOYEE_EXPAND,
    sort: "first_name",
  });
}

export async function getEmployee(id: string): Promise<Employee> {
  return pb.collection("employees").getOne<Employee>(id, {
    expand: EMPLOYEE_EXPAND,
  });
}

export async function getPunchesBetween(
  employeeId: string | undefined,
  startIso: string,
  endIso: string,
): Promise<Punch[]> {
  let filter = pb.filter("punched_at >= {:start} && punched_at < {:end}", {
    start: pbDate(startIso),
    end: pbDate(endIso),
  });
  if (employeeId) {
    filter += " && " + pb.filter("employee = {:employee}", { employee: employeeId });
  }
  return pb.collection("punches").getFullList<Punch>({
    filter,
    expand: "employee,location",
    sort: "-punched_at",
  });
}

// Newest first: enough history to find an open clock-in from before today.
export async function getRecentPunches(employeeId: string): Promise<Punch[]> {
  const page = await pb.collection("punches").getList<Punch>(1, 100, {
    filter: pb.filter("employee = {:employee}", { employee: employeeId }),
    expand: "employee,location",
    sort: "-punched_at",
  });
  return page.items;
}

export async function getTimeOff(opts: {
  employee?: string;
  status?: string;
} = {}): Promise<TimeOffRequest[]> {
  const conditions: string[] = [];
  const params: Record<string, string> = {};
  if (opts.employee) {
    conditions.push("employee = {:employee}");
    params.employee = opts.employee;
  }
  if (opts.status) {
    conditions.push("status = {:status}");
    params.status = opts.status;
  }
  return pb.collection("time_off_requests").getFullList<TimeOffRequest>({
    filter: conditions.length ? pb.filter(conditions.join(" && "), params) : "",
    expand: "employee",
    sort: "-start_date",
  });
}

export async function getTimesheets(opts: {
  employee?: string;
  periodStart?: string;
  periodEnd?: string;
  status?: string;
  /** Also weeks that are only partly inside the period. */
  partial?: boolean;
} = {}): Promise<Timesheet[]> {
  const conditions: string[] = [];
  const params: Record<string, string> = {};
  if (opts.employee) {
    conditions.push("employee = {:employee}");
    params.employee = opts.employee;
  }
  if (opts.periodStart) {
    conditions.push(opts.partial ? "period_end >= {:start}" : "period_start >= {:start}");
    params.start = pbDate(opts.periodStart);
  }
  if (opts.periodEnd) {
    conditions.push(opts.partial ? "period_start <= {:end}" : "period_end <= {:end}");
    params.end = pbDate(opts.periodEnd);
  }
  if (opts.status) {
    conditions.push("status = {:status}");
    params.status = opts.status;
  }
  return pb.collection("timesheets").getFullList<Timesheet>({
    filter: conditions.length ? pb.filter(conditions.join(" && "), params) : "",
    expand: "employee.position,employee.location,approved_by",
    sort: "-period_start",
  });
}

export async function getTimesheetEntries(timesheetId: string): Promise<TimesheetEntry[]> {
  return pb.collection("timesheet_entries").getFullList<TimesheetEntry>({
    filter: pb.filter("timesheet = {:timesheet}", { timesheet: timesheetId }),
    sort: "date",
  });
}

export async function getAvailability(employeeId: string): Promise<Availability[]> {
  return pb.collection("availability").getFullList<Availability>({
    filter: pb.filter("employee = {:employee}", { employee: employeeId }),
    sort: "weekday,start_time",
  });
}

export async function getCertifications(): Promise<Certification[]> {
  return pb.collection("certifications").getFullList<Certification>({ sort: "name" });
}

export async function getEmployeeCertifications(employeeId: string): Promise<EmployeeCertification[]> {
  return pb.collection("employee_certifications").getFullList<EmployeeCertification>({
    filter: pb.filter("employee = {:employee}", { employee: employeeId }),
    expand: "certification",
    sort: "expires_at",
  });
}

export async function getBlackoutDates(): Promise<BlackoutDate[]> {
  return pb.collection("blackout_dates").getFullList<BlackoutDate>({
    filter: "active != false",
    sort: "start_date",
  });
}

export async function getShiftTemplates(): Promise<ShiftTemplate[]> {
  return pb.collection("shift_templates").getFullList<ShiftTemplate>({
    expand: "location,department,position,employee",
    sort: "weekday,start_time",
  });
}

export async function getSwaps(): Promise<ShiftSwap[]> {
  const result = await pb.send<{ items: ShiftSwap[] }>("/api/openroster/swaps", { method: "GET" });
  return result.items || [];
}

export async function getManagerKioskPin(): Promise<ManagerKioskPinStatus> {
  return pb.send("/api/openroster/kiosk/manager-pin", { method: "GET" });
}

export async function saveManagerKioskPin(pin: string): Promise<ManagerKioskPinStatus> {
  return pb.send("/api/openroster/kiosk/manager-pin", { method: "POST", body: { pin } });
}

export async function verifyManagerKioskPin(pin: string): Promise<void> {
  await pb.send("/api/openroster/kiosk/manager-pin/verify", { method: "POST", body: { pin } });
}

export async function getPayPeriods(): Promise<PayPeriod[]> {
  return pb.collection("pay_periods").getFullList<PayPeriod>({
    sort: "-period_start",
  });
}

export async function getPayRuns(): Promise<PayRun[]> {
  const result = await pb.collection("pay_runs").getList<PayRun>(1, 50, {
    sort: "-period_start",
  });
  return result.items;
}

export async function getPayStubs(runId: string): Promise<PayStub[]> {
  return pb.collection("pay_stubs").getFullList<PayStub>({
    filter: pb.filter("pay_run = {:run}", { run: runId }),
    expand: "employee",
    sort: "created",
  });
}

export async function getPayRules(): Promise<PayRule[]> {
  return pb.collection("pay_rules").getFullList<PayRule>({ sort: "name" });
}

// Rate changes by employee, oldest first.
export async function getPayRates(): Promise<Map<string, PayRate[]>> {
  const byEmployee = new Map<string, PayRate[]>();
  for (const row of await pb.collection("pay_rates").getFullList<PayRate>({ sort: "effective_from" })) {
    byEmployee.set(row.employee, [...(byEmployee.get(row.employee) || []), row]);
  }
  return byEmployee;
}

export async function getPtoEntries(employeeId: string): Promise<PtoEntry[]> {
  return pb.collection("pto_entries").getFullList<PtoEntry>({
    filter: pb.filter("employee = {:employee}", { employee: employeeId }),
    sort: "-date",
  });
}

export async function getHolidays(): Promise<Holiday[]> {
  return pb.collection("holidays").getFullList<Holiday>({ sort: "date" });
}

export async function getLocations(): Promise<Location[]> {
  return pb.collection("locations").getFullList<Location>({ sort: "name" });
}

export async function getDepartments(): Promise<Department[]> {
  return pb.collection("departments").getFullList<Department>({ sort: "name" });
}

export async function getPositions(): Promise<Position[]> {
  return pb.collection("positions").getFullList<Position>({ sort: "name" });
}

export async function getKioskDevices(): Promise<KioskDevice[]> {
  const result = await pb.send<{ items: KioskDevice[] }>("/api/openroster/kiosk/devices", { method: "GET" });
  return result.items;
}

export async function createKioskDevice(name: string, location: string): Promise<{ code: string; expires_at: string; device: KioskDevice }> {
  return pb.send("/api/openroster/kiosk/devices", { method: "POST", body: { name, location } });
}

export async function revokeKioskDevice(device: string): Promise<void> {
  await pb.send("/api/openroster/kiosk/devices/revoke", { method: "POST", body: { device } });
}

export async function setEmployeeKioskPin(employee: string, pin: string): Promise<void> {
  await pb.send("/api/openroster/kiosk/employee-pin", { method: "POST", body: { employee, pin } });
}

export async function getForecast(weekStart: string, location?: string): Promise<Record<string, unknown> | null> {
  const filters = [`week_start = "${weekStart}"`];
  if (location) filters.push(`location = "${location}"`);
  else filters.push('location = ""');
  const rows = await pb.collection("demand_forecasts").getFullList<Record<string, unknown>>({
    filter: filters.join(" && "),
  });
  return rows[0] || null;
}

// Clears a kiosk PIN lockout (an employee, one tablet, or one address). Managers only.
export async function unlockKioskLock(input: { employee?: string; device?: string }): Promise<void> {
  await pb.send("/api/openroster/kiosk/reset-lock", { method: "POST", body: input });
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return "Something went wrong.";
}

export async function getDocuments(employeeId: string): Promise<DocumentRecord[]> {
  return pb.collection("documents").getFullList<DocumentRecord>({
    filter: pb.filter("employee = {:employee}", { employee: employeeId }),
    sort: "-created",
  });
}
