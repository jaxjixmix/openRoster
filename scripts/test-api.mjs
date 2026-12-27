#!/usr/bin/env node
// End-to-end API smoke test against a throwaway PocketBase database.
// Requires `make pb` first.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ROOT = path.resolve(__dirname, "..");
const PB_DIR = path.join(ROOT, "pb");
const PB = path.join(PB_DIR, "pocketbase");
const DATA = path.join(PB_DIR, ".test-data");
const PORT = Number(process.env.TEST_PB_PORT || 18097);
const BASE = `http://127.0.0.1:${PORT}`;
const SUPER_EMAIL = "admin@openroster.local";
const SUPER_PASSWORD = "test-superuser-password";

let server = null;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: PB_DIR, encoding: "utf8", ...options });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout;
}

async function request(pathname, options = {}) {
  const res = await fetch(BASE + pathname, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.token ? { Authorization: options.token } : {}),
      ...(options.headers || {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  return { ok: res.ok, status: res.status, data };
}

async function waitForHealth() {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(BASE + "/api/health");
      if (res.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("PocketBase did not become healthy");
}

// Joining, leaving, rate changes, holidays and team size, on people made for this check.
async function checkPeopleAndPay({ token, company, location, su }) {
  const post = (path, body, as = token) => request(path, { method: "POST", token: as, body });
  const patch = (path, body, as = token) => request(path, { method: "PATCH", token: as, body });
  const ok = (res, label) => { assert.equal(res.status, 200, `${label}: ${JSON.stringify(res.data)}`); return res.data; };
  const signIn = (identity, password) => post("/api/collections/users/auth-with-password", { identity, password });
  const person = async (first_name, extra = {}) => ok(await post("/api/collections/employees/records", {
    company, location, first_name, last_name: "Check", user: "", status: "active", employment_type: "full_time",
    pay_type: "hourly", pay_rate: 20, max_weekly_hours: 60, hire_date: "2025-01-01 00:00:00.000Z", ...extra,
  }), `add ${first_name}`);
  const shift = (employee, day, extra = {}) => post("/api/collections/shifts/records", {
    company, employee, status: "published", source: "manual", break_minutes: 0, local_date: `${day} 00:00:00.000Z`,
    local_start: "09:00", local_end: "17:00", starts_at: `${day} 17:00:00.000Z`, ends_at: `${day} 23:00:00.000Z`, ...extra,
  });
  const sheetFor = async (employee, start) => (await request(`/api/collections/timesheets/records?filter=${encodeURIComponent(`employee='${employee}' && period_start='${start} 00:00:00.000Z'`)}`, { token })).data.items[0];
  const generate = async (period_start, period_end) => ok(await post("/api/openroster/timesheets/generate", { period_start, period_end, offsets: Array(8).fill(-480) }), "generate");
  const approve = async (ids) => ok(await post("/api/openroster/timesheets/approve", { ids }), "approve");
  const preview = async (period_start, period_end) => ok(await post("/api/openroster/payroll/preview", { period_start, period_end }), "preview");
  const admin = (await signIn("maya@harborhearth.co", "OpenRoster123!")).data.token;

  await person("NoLoginOne");
  await person("NoLoginTwo");
  console.log("PASS several people without a login");

  const temporary = "temp-pass-4821x";
  const chosen = "my-own-pass-93";
  const login = ok(await post("/api/collections/users/records", { email: "leaver@example.com", password: temporary, passwordConfirm: temporary, name: "Leaver", role: "employee" }, admin), "create login");
  const leaver = await person("Leaver", { user: login.id });
  let session = ok(await signIn("leaver@example.com", temporary), "first sign-in");
  assert.equal((await request("/api/openroster/bootstrap", { token: session.token })).data.user.must_change_password, true);
  ok(await patch(`/api/collections/users/records/${login.id}`, { must_change_password: false }, session.token), "patch own login");
  assert.equal((await request("/api/openroster/bootstrap", { token: session.token })).data.user.must_change_password, true, "the flag cannot be cleared without a new password");
  for (const password of [temporary, "OpenRoster123!"]) {
    const refused = await patch(`/api/collections/users/records/${login.id}`, { oldPassword: temporary, password, passwordConfirm: password }, session.token);
    assert.equal(refused.status, 400, `${password} must be refused`);
  }
  ok(await patch(`/api/collections/users/records/${login.id}`, { oldPassword: temporary, password: chosen, passwordConfirm: chosen }, session.token), "choose a password");
  session = ok(await signIn("leaver@example.com", chosen), "sign in with the new password");
  assert.equal((await request("/api/openroster/bootstrap", { token: session.token })).data.user.must_change_password, false);
  console.log("PASS temporary password must be replaced");

  // Worked Monday and Tuesday, then left. Wednesday's unworked shift must not be paid.
  for (const day of ["2026-02-02", "2026-02-03", "2026-02-04"]) ok(await shift(leaver.id, day), "past shift");
  const soon = new Date(Date.now() + 70 * 86400000).toISOString().slice(0, 10);
  const future = ok(await shift(leaver.id, soon), "future shift");
  const template = ok(await post("/api/collections/shift_templates/records", { company, employee: leaver.id, weekday: "3", start_time: "09:00", end_time: "12:00", active: false }), "template");
  const punch = (type, at) => post("/api/collections/punches/records", { employee: leaver.id, type, punched_at: at, source: "admin" });
  ok(await punch("in", "2026-02-02 17:00:00.000Z"), "punch in");
  const archive = (last, as = token) => patch(`/api/collections/employees/records/${leaver.id}`, { status: "archived", termination_date: `${last} 00:00:00.000Z` }, as);
  assert.match((await archive("2026-02-03")).data.message, /still clocked in/);
  ok(await punch("out", "2026-02-02 23:00:00.000Z"), "punch out");
  assert.match((await archive("2099-01-01")).data.message, /future/);
  assert.equal((await request(`/api/collections/employees/records/${leaver.id}`, { token })).data.status, "active", "a refused archive changes nothing");
  ok(await archive("2026-02-03"), "archive");
  assert.equal((await request("/api/openroster/bootstrap", { token: session.token })).status, 401, "the open session ends");
  const blocked = await signIn("leaver@example.com", chosen);
  assert.equal(blocked.status, 403, "sign-in is blocked");
  assert.match(blocked.data.message, /no longer active/);
  assert.equal((await post("/api/openroster/clock", { employee: leaver.id, type: "in" })).status, 403, "clock-in is blocked");
  assert.equal((await request(`/api/collections/shifts/records/${future.id}`, { token })).data.employee, "", "the future shift is open again");
  assert.equal((await request(`/api/collections/shift_templates/records/${template.id}`, { token })).data.employee, "");
  assert.match((await shift(leaver.id, soon)).data.message, /no longer active/);
  await generate("2026-02-02", "2026-02-08");
  const finalSheet = await sheetFor(leaver.id, "2026-02-02");
  assert.equal(finalSheet.total_hours, 12, "only days up to the last one are paid");
  await approve([finalSheet.id]);
  const finalPay = await preview("2026-02-02", "2026-02-08");
  assert.equal(finalPay.stubs.find((stub) => stub.employee === leaver.id)?.gross_pay, 240, "a leaver's approved hours are paid");
  const self = (await request("/api/openroster/bootstrap", { token })).data.employee.id;
  assert.match((await patch(`/api/collections/employees/records/${self}`, { status: "archived" })).data.message, /your own/);
  ok(await patch(`/api/collections/employees/records/${leaver.id}`, { status: "active" }), "restore");
  assert.equal((await signIn("leaver@example.com", chosen)).status, 200, "a restored person can sign in");
  console.log("PASS archiving ends access and still pays the last hours");

  const raised = await person("Raised");
  const salaried = await person("Promoted");
  for (const day of ["2026-02-16", "2026-02-18"]) {
    ok(await shift(raised.id, day), "shift");
    ok(await shift(salaried.id, day), "shift");
  }
  await generate("2026-02-16", "2026-02-22");
  await approve([(await sheetFor(raised.id, "2026-02-16")).id, (await sheetFor(salaried.id, "2026-02-16")).id]);
  ok(await patch(`/api/collections/employees/records/${raised.id}`, { pay_rate: 30, pay_effective_from: "2026-02-18" }), "raise");
  ok(await patch(`/api/collections/employees/records/${salaried.id}`, { pay_type: "salary", pay_rate: 36500, pay_effective_from: "2026-02-18" }), "move to salary");
  const mixed = await preview("2026-02-16", "2026-02-22");
  assert.equal(mixed.stubs.find((stub) => stub.employee === raised.id).gross_pay, 6 * 20 + 6 * 30, "each day keeps its own rate");
  assert.equal(mixed.stubs.find((stub) => stub.employee === salaried.id).gross_pay, 6 * 20 + 5 * 100);
  ok(await patch(`/api/collections/employees/records/${raised.id}`, { pay_rate: 25, pay_effective_from: "2026-02-16" }), "backdated correction");
  assert.equal((await preview("2026-02-16", "2026-02-22")).stubs.find((stub) => stub.employee === raised.id).gross_pay, 12 * 25, "a backdated rate replaces the later one");
  console.log("PASS rate changes keep past days");

  // Holiday on Friday 13 March: usual Friday staff are paid, others are not.
  const usual = await person("Usual");
  const casual = await person("Casual", { employment_type: "casual" });
  const away = await person("Away");
  const mondays = await person("Mondays", { employment_type: "part_time" });
  for (const day of ["2026-02-27", "2026-03-06"]) for (const who of [usual, casual, away]) ok(await shift(who.id, day), "Friday shift");
  for (const day of ["2026-03-02", "2026-03-09"]) ok(await shift(mondays.id, day), "Monday shift");
  ok(await post("/api/collections/time_off_requests/records", { employee: away.id, type: "vacation", status: "approved", start_date: "2026-03-09 00:00:00.000Z", end_date: "2026-03-13 00:00:00.000Z", hours: 40 }, su), "leave");
  ok(await post("/api/collections/holidays/records", { company, name: "Check Day", date: "2026-03-13 00:00:00.000Z", paid: true }), "holiday");
  await generate("2026-03-09", "2026-03-15");
  const holidaySheet = await sheetFor(usual.id, "2026-03-09");
  assert.equal(holidaySheet.holiday_hours, 6, "usual Friday hours");
  assert.equal(await sheetFor(casual.id, "2026-03-09"), undefined, "casuals get no holiday pay");
  const awaySheet = await sheetFor(away.id, "2026-03-09");
  assert.deepEqual([awaySheet.pto_hours, awaySheet.holiday_hours], [40, 0], "a holiday inside leave is paid once");
  assert.equal((await sheetFor(mondays.id, "2026-03-09")).holiday_hours, 0, "Friday is not a usual day");
  await approve([holidaySheet.id]);
  const holidayPay = (await preview("2026-03-09", "2026-03-15")).stubs.find((stub) => stub.employee === usual.id);
  assert.deepEqual([holidayPay.holiday_pay, holidayPay.gross_pay], [120, 120]);
  console.log("PASS paid holidays");

  // Hours approved after the draft must be paid or refused, never locked as paid without a stub.
  const [early, late, tooLate] = [await person("Early"), await person("Late"), await person("TooLate")];
  for (const who of [early, late, tooLate]) ok(await shift(who.id, "2026-03-24"), "shift");
  await generate("2026-03-23", "2026-03-29");
  const week = { period_start: "2026-03-23", period_end: "2026-03-29" };
  const draft = async () => ok(await post("/api/openroster/payroll/run", week), "draft").run.id;
  const setRun = (run, status) => post("/api/openroster/payroll/status", { run, status });
  await approve([(await sheetFor(early.id, "2026-03-23")).id]);
  const run = await draft();
  await approve([(await sheetFor(late.id, "2026-03-23")).id]);
  assert.match((await setRun(run, "approved")).data.message, /Create the draft again/);
  assert.equal((await patch(`/api/collections/pay_runs/records/${run}`, { status: "approved" })).status, 400, "the record API refuses a stale draft too");
  assert.equal(await draft(), run, "the draft is replaced");
  ok(await setRun(run, "approved"), "approve run");
  const lateSheet = await sheetFor(tooLate.id, "2026-03-23");
  assert.match((await post("/api/openroster/timesheets/approve", { ids: [lateSheet.id] })).data.message, /already approved/);
  assert.equal((await patch(`/api/collections/timesheets/records/${lateSheet.id}`, { status: "approved" })).status, 400);
  ok(await setRun(run, "paid"), "pay run");
  assert.equal((await sheetFor(late.id, "2026-03-23")).status, "paid");
  assert.equal((await sheetFor(tooLate.id, "2026-03-23")).status, "open", "unpaid hours stay visible");
  ok(await setRun(run, "voided"), "void");
  await approve([lateSheet.id]);
  await draft();
  const stubs = (await request(`/api/collections/pay_stubs/records?perPage=500&filter=${encodeURIComponent(`pay_run='${run}'`)}`, { token })).data.items;
  assert.ok(stubs.length, "voided stubs are kept");
  const again = (await preview(week.period_start, week.period_end)).stubs;
  for (const who of [early, late, tooLate]) assert.equal(again.find((stub) => stub.employee === who.id).gross_pay, 120);
  console.log("PASS late approvals are never skipped");

  // A week split by a month end: Mon 29 June to Sun 5 July 2026 is paid by day in two runs.
  const split = await person("Split");
  const [june, july] = [["2026-06-01", "2026-06-30"], ["2026-07-01", "2026-07-31"]];
  const lateJune = await person("LateJune");
  for (const day of ["2026-06-29", "2026-06-30", "2026-07-01"]) for (const who of [split, lateJune]) assert.ok((await shift(who.id, day)).ok, "split week shift");
  const splitSheet = () => sheetFor(split.id, "2026-06-29");
  const payFor = async (period) => (await preview(...period)).stubs.find((stub) => stub.employee === split.id)?.gross_pay;
  const runFor = async ([period_start, period_end]) => ok(await post("/api/openroster/payroll/run", { period_start, period_end }), "run").run.id;
  const settle = async (id) => { ok(await setRun(id, "approved"), "approve"); ok(await setRun(id, "paid"), "pay"); };
  await generate("2026-06-29", "2026-07-05");
  await approve([(await splitSheet()).id]);
  assert.deepEqual([await payFor(june), await payFor(july)], [240, 120], "each month pays its own days");
  const juneRun = await runFor(june);
  await settle(juneRun);
  assert.equal((await splitSheet()).status, "approved", "July's days are still to be paid");
  const lateSplit = await sheetFor(lateJune.id, "2026-06-29");
  assert.match((await post("/api/openroster/timesheets/approve", { ids: [lateSplit.id] })).data.message, /already paid/, "June would miss these hours");
  assert.equal(await payFor(july), 120);
  await settle(await runFor(july));
  assert.equal((await splitSheet()).status, "paid");
  ok(await setRun(juneRun, "voided"), "void June");
  assert.equal((await splitSheet()).status, "approved");
  assert.equal(await payFor(june), 240, "June can be paid again");
  await settle(await runFor(june));
  assert.equal((await splitSheet()).status, "paid");
  console.log("PASS weeks split between two pay periods");

  const rested = await person("Rested", { pto_balance_hours: 40 });
  const balance = async () => (await request(`/api/collections/employees/records/${rested.id}`, { token })).data.pto_balance_hours;
  const leave = async (hours) => ok(await post("/api/collections/time_off_requests/records", { employee: rested.id, type: "vacation", status: "approved", start_date: "2026-05-04 00:00:00.000Z", end_date: "2026-05-04 00:00:00.000Z", hours }), "leave");
  await leave(8);
  assert.equal(await balance(), 32, "leave comes off the starting balance");
  const bonus = ok(await post("/api/collections/pto_entries/records", { company, employee: rested.id, date: "2026-05-01 00:00:00.000Z", type: "adjustment", hours: 4 }), "adjust");
  assert.equal(await balance(), 36, "an adjustment changes the balance");
  assert.equal((await request(`/api/collections/pto_entries/records/${bonus.id}`, { method: "DELETE", token })).status, 204);
  assert.equal(await balance(), 32);
  ok(await patch(`/api/collections/employees/records/${rested.id}`, { pto_balance_hours: 10 }), "edit balance");
  await leave(16);
  assert.equal(await balance(), -6, "an edited balance is kept and can go below zero");
  console.log("PASS leave balance follows the ledger");

  // More people than the old limits of 300 timesheets and 500 pay stubs.
  const crew = Array.from({ length: 510 }, (_, i) => `Crew${i}`);
  while (crew.length) await Promise.all(crew.splice(0, 10).map(async (name) => ok(await shift((await person(name)).id, "2026-04-07"), "crew shift")));
  assert.ok((await generate("2026-04-06", "2026-04-12")).sheets >= 510, "everyone gets a timesheet");
  const all = (await Promise.all([1, 2].map((page) => request(`/api/collections/timesheets/records?perPage=500&page=${page}&filter=${encodeURIComponent("period_start='2026-04-06 00:00:00.000Z'")}`, { token })))).flatMap((res) => res.data.items);
  await approve(all.map((sheet) => sheet.id));
  assert.ok((await preview("2026-04-06", "2026-04-12")).stubs.filter((stub) => stub.gross_pay === 120).length >= 510, "everyone is paid");
  console.log("PASS more than 500 people");
}

async function main() {
  if (!fs.existsSync(PB)) {
    throw new Error("PocketBase binary missing. Run `make pb`.");
  }

  fs.rmSync(DATA, { recursive: true, force: true });
  run(PB, ["migrate", "up", "--dir=.test-data"]);
  run(PB, ["superuser", "upsert", SUPER_EMAIL, SUPER_PASSWORD, "--dir=.test-data"]);

  server = spawn(PB, ["serve", `--http=127.0.0.1:${PORT}`, "--dir=.test-data"], {
    cwd: PB_DIR,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  server.stdout.on("data", (chunk) => { serverLog += chunk; });
  server.stderr.on("data", (chunk) => { serverLog += chunk; });

  try {
    await waitForHealth();

    const seeded = spawnSync(process.execPath, [path.join(ROOT, "scripts/seed.mjs")], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        PB_URL: BASE,
        PB_SUPERUSER: SUPER_EMAIL,
        PB_SUPERUSER_PASSWORD: SUPER_PASSWORD,
      },
    });
    if (seeded.status !== 0) throw new Error(`seed failed\n${seeded.stdout}\n${seeded.stderr}`);
    console.log("PASS seed");

    const auth = await request("/api/collections/users/auth-with-password", {
      method: "POST",
      body: { identity: "jordan@harborhearth.co", password: "OpenRoster123!" },
    });
    assert.equal(auth.status, 200, "manager login");
    const token = auth.data.token;
    console.log("PASS manager login");

    const status = await request("/api/openroster/status");
    assert.equal(status.data.setup_required, false);
    assert.equal(status.data.demo_available, true);
    console.log("PASS setup status");

    const bootstrap = await request("/api/openroster/bootstrap", { token });
    assert.equal(bootstrap.status, 200);
    assert.equal(bootstrap.data.is_manager, true);
    assert.ok(bootstrap.data.company.name);
    assert.equal(bootstrap.data.company.weekly_labor_budget, 6000);
    console.log("PASS bootstrap");

    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Los_Angeles",
      year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date());
    const todayDate = new Date(today + "T00:00:00Z");
    const weekStart = new Date(todayDate.getTime() - ((todayDate.getUTCDay() + 6) % 7) * 86400000).toISOString().slice(0, 10);
    const weekEnd = new Date(new Date(weekStart + "T00:00:00Z").getTime() + 6 * 86400000).toISOString().slice(0, 10);

    const offsets = Array.from({ length: 7 }, (_, i) => {
      const date = new Date(new Date(weekStart + "T12:00:00Z").getTime() + i * 86400000);
      const name = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", timeZoneName: "longOffset" })
        .formatToParts(date).find((part) => part.type === "timeZoneName")?.value || "GMT-08:00";
      const match = name.match(/GMT([+-])(\d{2}):(\d{2})/);
      if (!match) return -480;
      const minutes = Number(match[2]) * 60 + Number(match[3]);
      return match[1] === "-" ? -minutes : minutes;
    });

    const employeesForShift = await request("/api/collections/employees/records?perPage=20", { token });
    const sam = employeesForShift.data.items.find((employee) => employee.first_name === "Sam");
    assert.ok(sam, "Sam exists");
    const sunday = new Date(new Date(weekStart + "T00:00:00Z").getTime() - 86400000).toISOString().slice(0, 10);
    const invalidShift = await request("/api/collections/shifts/records", {
      method: "POST",
      token,
      body: {
        company: bootstrap.data.company.id,
        location: sam.location,
        department: sam.department,
        position: sam.position,
        employee: sam.id,
        starts_at: `${sunday} 18:00:00.000Z`,
        ends_at: `${sunday} 20:00:00.000Z`,
        local_date: `${sunday} 00:00:00.000Z`,
        local_start: "10:00",
        local_end: "12:00",
        status: "published",
      },
    });
    assert.equal(invalidShift.status, 400, "manual assignment outside availability must fail");
    console.log("PASS manual availability check");

    const periodRes = await request("/api/collections/pay_periods/records?perPage=200&sort=-period_start", { token });
    assert.ok(periodRes.data.items.length > 0, "seed creates pay periods");
    const currentPeriod = periodRes.data.items.find((period) => period.period_start.slice(0, 10) <= weekStart && period.period_end.slice(0, 10) >= weekStart);
    assert.ok(currentPeriod, "current pay period exists");
    const payStart = currentPeriod.period_start.slice(0, 10);
    const payEnd = currentPeriod.period_end.slice(0, 10);
    console.log("PASS pay periods");

    const claimDate = new Date(new Date(weekStart + "T00:00:00Z").getTime() + 21 * 86400000).toISOString().slice(0, 10);
    const openShift = await request("/api/collections/shifts/records", {
      method: "POST",
      token,
      body: {
        company: bootstrap.data.company.id,
        location: sam.location,
        department: sam.department,
        position: sam.position,
        starts_at: `${claimDate} 17:00:00.000Z`,
        ends_at: `${claimDate} 20:00:00.000Z`,
        local_date: `${claimDate} 00:00:00.000Z`,
        local_start: "09:00",
        local_end: "12:00",
        status: "published",
      },
    });
    assert.equal(openShift.status, 200, "open shift created");

    const samLogin = await request("/api/collections/users/auth-with-password", {
      method: "POST",
      body: { identity: "sam@harborhearth.co", password: "OpenRoster123!" },
    });
    const claimed = await request("/api/openroster/shifts/claim", {
      method: "POST",
      token: samLogin.data.token,
      body: { shift: openShift.data.id },
    });
    assert.equal(claimed.status, 200, "employee claims open shift");
    assert.equal(claimed.data.shift.employee, sam.id);
    const reclaim = await request("/api/openroster/shifts/claim", {
      method: "POST",
      token: samLogin.data.token,
      body: { shift: openShift.data.id },
    });
    assert.equal(reclaim.status, 409, "a claimed shift cannot be claimed twice");
    console.log("PASS open shift claim");

    const notifications = await request("/api/collections/notifications/records?perPage=20", { token: samLogin.data.token });
    assert.ok(notifications.data.items.some((notification) => notification.title === "Shift claimed"), "claim creates notification");
    const readAll = await request("/api/openroster/notifications/read-all", { method: "POST", token: samLogin.data.token });
    assert.equal(readAll.status, 200);
    assert.ok(readAll.data.updated > 0);
    const readAllAgain = await request("/api/openroster/notifications/read-all", { method: "POST", token: samLogin.data.token });
    assert.equal(readAllAgain.data.updated, 0);
    const retention = spawnSync(process.execPath, [path.join(ROOT, "scripts/retention.mjs"), "--apply"], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        PB_URL: BASE,
        PB_SUPERUSER_PASSWORD: SUPER_PASSWORD,
        RETENTION_NOTIFICATION_DAYS: "0",
      },
    });
    assert.equal(retention.status, 0, retention.stderr || retention.stdout);
    assert.match(retention.stdout, /Deleted [1-9]/);
    const afterRetention = await request("/api/collections/notifications/records?perPage=1", { token: samLogin.data.token });
    assert.equal(afterRetention.data.totalItems, 0);
    console.log("PASS in-app notification, read-all and retention");

    const swapDate = new Date(new Date(weekStart + "T00:00:00Z").getTime() + 35 * 86400000).toISOString().slice(0, 10);
    const swapShift = await request("/api/collections/shifts/records", {
      method: "POST",
      token,
      body: {
        company: bootstrap.data.company.id,
        location: sam.location,
        department: sam.department,
        position: sam.position,
        employee: sam.id,
        starts_at: `${swapDate} 17:00:00.000Z`,
        ends_at: `${swapDate} 21:00:00.000Z`,
        local_date: `${swapDate} 00:00:00.000Z`,
        local_start: "10:00",
        local_end: "14:00",
        status: "published",
      },
    });
    assert.equal(swapShift.status, 200, "swap shift created");
    const offered = await request("/api/openroster/swaps", {
      method: "POST",
      token: samLogin.data.token,
      body: { shift: swapShift.data.id, note: "Test swap" },
    });
    assert.equal(offered.status, 200, "shift offered for swap");
    const owenLogin = await request("/api/collections/users/auth-with-password", {
      method: "POST",
      body: { identity: "owen@harborhearth.co", password: "OpenRoster123!" },
    });
    const accepted = await request("/api/openroster/swaps/accept", {
      method: "POST",
      token: owenLogin.data.token,
      body: { swap: offered.data.swap.id },
    });
    assert.equal(accepted.status, 200, "swap accepted");
    const approved = await request("/api/openroster/swaps/status", {
      method: "POST",
      token,
      body: { swap: offered.data.swap.id, status: "approved" },
    });
    assert.equal(approved.status, 200, "swap approved");
    const reassigned = await request(`/api/collections/shifts/records/${swapShift.data.id}`, { token });
    assert.equal(reassigned.data.employee, employeesForShift.data.items.find((employee) => employee.first_name === "Owen").id);
    console.log("PASS shift swap");

    const copyTarget = new Date(new Date(weekStart + "T00:00:00Z").getTime() + 28 * 86400000).toISOString().slice(0, 10);
    const copied = await request("/api/openroster/schedule/copy", {
      method: "POST",
      token,
      body: { from_week: weekStart, to_week: copyTarget, from_offsets: offsets, to_offsets: offsets },
    });
    assert.equal(copied.status, 200, "copy week");
    assert.ok(copied.data.created > 0);
    const copiedAgain = await request("/api/openroster/schedule/copy", {
      method: "POST",
      token,
      body: { from_week: weekStart, to_week: copyTarget, from_offsets: offsets, to_offsets: offsets },
    });
    assert.equal(copiedAgain.status, 409, "copy into non-empty week is blocked");
    console.log("PASS copy week");

    const templateWeek = new Date(new Date(weekStart + "T00:00:00Z").getTime() + 42 * 86400000).toISOString().slice(0, 10);
    const template = await request("/api/collections/shift_templates/records", {
      method: "POST",
      token,
      body: {
        company: bootstrap.data.company.id,
        location: sam.location,
        department: sam.department,
        position: sam.position,
        employee: sam.id,
        weekday: String(new Date(templateWeek + "T00:00:00Z").getUTCDay()),
        start_time: "09:00",
        end_time: "12:00",
        break_minutes: 0,
        active: true,
      },
    });
    assert.equal(template.status, 200, "template created");
    const applied = await request("/api/openroster/shift_templates/apply", {
      method: "POST",
      token,
      body: { week_start: templateWeek, offsets },
    });
    assert.equal(applied.status, 200, "template applied");
    assert.equal(applied.data.created, 1);
    const reapplied = await request("/api/openroster/shift_templates/apply", {
      method: "POST",
      token,
      body: { week_start: templateWeek, offsets },
    });
    assert.equal(reapplied.data.created, 0, "template is idempotent");
    console.log("PASS shift templates");

    const auto = await request("/api/openroster/schedule/auto", {
      method: "POST",
      token,
      body: { week_start: weekStart, offsets },
    });
    assert.equal(auto.status, 200, "auto-fill");
    assert.ok(auto.data.checked >= 0);
    console.log("PASS auto-fill");

    const generated = await request("/api/openroster/timesheets/generate", {
      method: "POST",
      token,
      body: { period_start: weekStart, period_end: weekEnd, offsets },
    });
    assert.equal(generated.status, 200, "timesheet generation");
    assert.ok(generated.data.sheets >= 0);

    // An evening shift crosses midnight UTC; clocking in early must not count the hours on two days.
    const freeEvening = await request("/api/collections/availability/records", {
      method: "POST", token, body: { employee: sam.id, weekday: 2, start_time: "16:00", end_time: "22:00" },
    });
    assert.equal(freeEvening.status, 200, JSON.stringify(freeEvening.data));
    const eveningDay = "2026-01-13";
    const eveningShift = await request("/api/collections/shifts/records", {
      method: "POST",
      token,
      body: {
        company: bootstrap.data.company.id, employee: sam.id, status: "published", source: "manual", break_minutes: 0,
        starts_at: "2026-01-14T00:00:00.000Z", ends_at: "2026-01-14T06:00:00.000Z",
        local_date: `${eveningDay} 00:00:00.000Z`, local_start: "16:00", local_end: "22:00",
      },
    });
    assert.equal(eveningShift.status, 200, JSON.stringify(eveningShift.data));
    for (const [type, punched_at] of [["in", "2026-01-13T23:55:00.000Z"], ["out", "2026-01-14T06:00:00.000Z"]]) {
      const punch = await request("/api/collections/punches/records", {
        method: "POST", token, body: { employee: sam.id, type, punched_at, source: "admin" },
      });
      assert.equal(punch.status, 200, JSON.stringify(punch.data));
    }
    const eveningWeek = await request("/api/openroster/timesheets/generate", {
      method: "POST",
      token,
      body: { period_start: "2026-01-12", period_end: "2026-01-18", offsets: Array(8).fill(-480) },
    });
    assert.equal(eveningWeek.status, 200);
    const eveningSheets = await request(`/api/collections/timesheets/records?filter=${encodeURIComponent(`employee='${sam.id}' && period_start='2026-01-12 00:00:00.000Z'`)}`, { token });
    const worked = eveningSheets.data.items[0].regular_hours + eveningSheets.data.items[0].overtime_hours;
    assert.ok(Math.abs(worked - 6) < 0.3, `evening shift counted once, got ${worked}h`);
    await request(`/api/collections/availability/records/${freeEvening.data.id}`, { method: "DELETE", token });
    console.log("PASS timesheet generation");

    const openSheetsRes = await request("/api/collections/timesheets/records?perPage=50", { token });
    const openIds = openSheetsRes.data.items.filter((sheet) => sheet.status === "open" || sheet.status === "submitted").map((sheet) => sheet.id);
    if (openIds.length) {
      const bulk = await request("/api/openroster/timesheets/approve", {
        method: "POST",
        token,
        body: { ids: openIds },
      });
      assert.equal(bulk.status, 200, "bulk timesheet approval");
      assert.equal(bulk.data.approved, openIds.length);
    }
    console.log("PASS bulk timesheet approval");

    const preview = await request("/api/openroster/payroll/preview", {
      method: "POST",
      token,
      body: { period_start: payStart, period_end: payEnd },
    });
    assert.equal(preview.status, 200, "payroll preview");
    assert.ok(preview.data.totals.employees >= 1);
    assert.ok(preview.data.totals.gross > 0);
    console.log("PASS payroll preview");

    const employees = await request("/api/collections/employees/records?perPage=5", { token });
    assert.ok(employees.data.items.length > 0);
    const deleted = await request(`/api/collections/employees/records/${employees.data.items[0].id}`, {
      method: "DELETE",
      token,
    });
    assert.equal(deleted.ok, false, "manager must not delete an employee");
    console.log("PASS destructive delete blocked");

    const priya = (await request("/api/collections/employees/records?perPage=50", { token })).data.items.find((employee) => employee.first_name === "Priya");
    assert.ok(priya, "Priya exists");
    const priyaLocation = (await request(`/api/collections/locations/records/${priya.location}`, { token })).data;
    const priyaCoords = { lat: priyaLocation.lat, lng: priyaLocation.lng };
    const breakIn = await request("/api/openroster/clock", { method: "POST", token, body: { employee: priya.id, type: "in", offset_minutes: -480, ...priyaCoords } });
    assert.equal(breakIn.status, 200, "clock in: " + JSON.stringify(breakIn.data));
    const breakStart = await request("/api/openroster/clock", { method: "POST", token, body: { employee: priya.id, type: "break_start", offset_minutes: -480, ...priyaCoords } });
    assert.equal(breakStart.status, 200, "break start");
    assert.equal(breakStart.data.on_break, true);
    const breakEnd = await request("/api/openroster/clock", { method: "POST", token, body: { employee: priya.id, type: "break_end", offset_minutes: -480, ...priyaCoords } });
    assert.equal(breakEnd.status, 200, "break end");
    const breakOut = await request("/api/openroster/clock", { method: "POST", token, body: { employee: priya.id, type: "out", offset_minutes: -480, ...priyaCoords } });
    assert.equal(breakOut.status, 200, "clock out");
    console.log("PASS break punches");

    const offlineClient = `offline-test-${Date.now()}`;
    const offlineIn = await request("/api/openroster/clock", {
      method: "POST",
      token,
      body: {
        employee: priya.id,
        type: "in",
        source: "offline",
        offset_minutes: -480,
        client_id: offlineClient,
        punched_at: new Date(Date.now() + 1000).toISOString(),
      },
    });
    assert.equal(offlineIn.status, 200, "offline punch accepted");
    assert.equal(offlineIn.data.punch.client_id, offlineClient);
    assert.equal(offlineIn.data.punch.source, "offline");
    const duplicateOffline = await request("/api/openroster/clock", {
      method: "POST",
      token,
      body: {
        employee: priya.id,
        type: "in",
        offset_minutes: -480,
        client_id: offlineClient,
        punched_at: new Date(Date.now() + 1000).toISOString(),
      },
    });
    assert.equal(duplicateOffline.status, 200);
    assert.equal(duplicateOffline.data.duplicate, true);
    assert.equal(duplicateOffline.data.punch.id, offlineIn.data.punch.id);
    const staleOffline = await request("/api/openroster/clock", {
      method: "POST",
      token,
      body: {
        employee: priya.id,
        type: "out",
        offset_minutes: -480,
        client_id: `${offlineClient}-stale`,
        punched_at: new Date(Date.now() - 96 * 3600 * 1000).toISOString(),
      },
    });
    assert.equal(staleOffline.status, 422, "stale offline punch rejected");
    const offlineOut = await request("/api/openroster/clock", {
      method: "POST",
      token,
      body: {
        employee: priya.id,
        type: "out",
        offset_minutes: -480,
        client_id: `${offlineClient}-out`,
        punched_at: new Date(Date.now() + 2000).toISOString(),
      },
    });
    assert.equal(offlineOut.status, 200, "offline clock out");
    console.log("PASS offline punch idempotency");

    // A fenced site cannot be bypassed by denying browser coordinates.
    const fencedLocation = priyaLocation;
    assert.ok(fencedLocation.id, "Priya has a location");
    const fenced = await request(`/api/collections/locations/records/${fencedLocation.id}`, {
      method: "PATCH",
      token,
      body: { lat: 37.7749, lng: -122.4194, geofence_meters: 500 },
    });
    assert.equal(fenced.status, 200, "location geofence configured");
    const noCoords = await request("/api/openroster/clock", {
      method: "POST",
      token,
      body: { employee: priya.id, type: "in", offset_minutes: -480 },
    });
    assert.equal(noCoords.status, 422, "fenced punch without coordinates is rejected");
    const farCoords = await request("/api/openroster/clock", {
      method: "POST",
      token,
      body: { employee: priya.id, type: "in", offset_minutes: -480, lat: 0, lng: 0 },
    });
    assert.equal(farCoords.status, 422, "fenced punch outside the radius is rejected");
    const insideCoords = await request("/api/openroster/clock", {
      method: "POST",
      token,
      body: {
        employee: priya.id,
        type: "in",
        offset_minutes: -480,
        lat: 37.7749,
        lng: -122.4194,
        client_id: `fenced-in-${Date.now()}`,
        punched_at: new Date(Date.now() + 10000).toISOString(),
      },
    });
    assert.equal(insideCoords.status, 200, "fenced punch inside the radius is accepted: " + JSON.stringify(insideCoords.data));
    const fencedOut = await request("/api/openroster/clock", {
      method: "POST",
      token,
      body: {
        employee: priya.id,
        type: "out",
        offset_minutes: -480,
        lat: 37.7749,
        lng: -122.4194,
        client_id: `fenced-out-${Date.now()}`,
        punched_at: new Date(Date.now() + 11000).toISOString(),
      },
    });
    assert.equal(fencedOut.status, 200, "fenced clock out accepted: " + JSON.stringify(fencedOut.data));
    const offlineFencedId = `fenced-offline-${Date.now()}`;
    const offlineFenced = await request("/api/openroster/clock", {
      method: "POST",
      token,
      body: {
        employee: priya.id,
        type: "in",
        offset_minutes: -480,
        client_id: offlineFencedId,
        punched_at: new Date(Date.now() + 20000).toISOString(),
      },
    });
    assert.equal(offlineFenced.status, 200, "offline punch is accepted without coordinates");
    assert.match(offlineFenced.data.punch.note, /Geofence not verified/);
    const offlineFencedOut = await request("/api/openroster/clock", {
      method: "POST",
      token,
      body: {
        employee: priya.id,
        type: "out",
        offset_minutes: -480,
        client_id: `${offlineFencedId}-out`,
        punched_at: new Date(Date.now() + 21000).toISOString(),
      },
    });
    assert.equal(offlineFencedOut.status, 200, "offline clock out accepted without coordinates");
    await request(`/api/collections/locations/records/${fencedLocation.id}`, {
      method: "PATCH",
      token,
      body: { lat: priyaCoords.lat, lng: priyaCoords.lng, geofence_meters: 150 },
    });
    console.log("PASS geofence enforcement");

    const weekStartStr = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    const recommend = await request("/api/openroster/demand/recommend", {
      method: "POST",
      token,
      body: { week_start: weekStartStr, covers: Array(7).fill(0).map((_, index) => (index === 2 ? 50 : 0)), productivity: 16 },
    });
    assert.equal(recommend.status, 200);
    assert.equal(recommend.data.days[2].headcount, 4);
    assert.equal(recommend.data.days[2].hours, 32);
    assert.match(recommend.data.days[2].explanation, /50 covers/);
    const recommendUnauth = await request("/api/openroster/demand/recommend", { method: "POST", body: { week_start: weekStartStr, covers: [1,1,1,1,1,1,1] } });
    assert.equal(recommendUnauth.status, 401);
    const recommendBadWeek = await request("/api/openroster/demand/recommend", { method: "POST", token, body: { week_start: "nope", covers: [1,1,1,1,1,1,1] } });
    assert.equal(recommendBadWeek.status, 400);

    const storeWeek = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
    const demandSet = await request("/api/collections/demand_forecasts/records", {
      method: "POST",
      token,
      body: { company: bootstrap.data.company.id, week_start: storeWeek, location: "", days: { [storeWeek]: 50 }, productivity: 16, break_minutes: 30 },
    });
    assert.equal(demandSet.status, 200, JSON.stringify(demandSet.data));

    const demandPlan = await request("/api/openroster/demand/apply", {
      method: "POST",
      token,
      body: { week_start: weekStartStr, covers: Array(7).fill(0).map((_, index) => (index === 2 ? 50 : 0)), productivity: 16, offsets: [-480,-480,-480,-480,-480,-480,-480] },
    });
    assert.equal(demandPlan.status, 200);
    assert.equal(demandPlan.data.created, 4);
    const appliedAgain = await request("/api/openroster/demand/apply", {
      method: "POST",
      token,
      body: { week_start: weekStartStr, covers: Array(7).fill(0).map((_, index) => (index === 2 ? 50 : 0)), productivity: 16 },
    });
    assert.equal(appliedAgain.status, 200);
    assert.equal(appliedAgain.data.created, 0);
    const appliedReplace = await request("/api/openroster/demand/apply", {
      method: "POST",
      token,
      body: { week_start: weekStartStr, covers: Array(7).fill(0).map((_, index) => (index === 2 ? 34 : 0)), productivity: 16, replace: true },
    });
    assert.equal(appliedReplace.data.replaced, true);
    assert.equal(appliedReplace.data.created, 3);
    const forecastEnd = new Date(Date.parse(weekStartStr + "T00:00:00Z") + 7 * 86400000).toISOString().slice(0, 10);
    const forecastShifts = await request(
      `/api/collections/shifts/records?perPage=10&sort=-created&filter=${encodeURIComponent(`starts_at >= "${weekStartStr}" && starts_at < "${forecastEnd}" && notes = "${appliedReplace.data.note}"`)}`,
      { token }
    );
    assert.ok(forecastShifts.data.items.length > 0, "forecast shifts exist");
    assert.ok(forecastShifts.data.items.every((shift) => shift.status === "draft"));
    console.log("PASS demand forecast and apply");

    const managerPinSet = await request("/api/openroster/kiosk/manager-pin", {
      method: "POST",
      token,
      body: { pin: "2468" },
    });
    assert.equal(managerPinSet.status, 200, JSON.stringify(managerPinSet.data));
    const managerPinStatus = await request("/api/openroster/kiosk/manager-pin", { token });
    assert.equal(managerPinStatus.status, 200, JSON.stringify(managerPinStatus.data));
    assert.equal(managerPinStatus.data.enabled, true);
    assert.equal(managerPinStatus.data.pin, undefined, "the status route never returns the PIN");
    assert.equal(managerPinStatus.data.pin_hash, undefined);
    const directPins = await request("/api/collections/kiosk_pins/records?perPage=10", { token });
    assert.equal(directPins.ok, false, "managers cannot read kiosk_pins records directly");
    const samPins = await request("/api/collections/kiosk_pins/records?perPage=10", { token: samLogin.data.token });
    assert.equal(samPins.ok, false, "employees cannot read kiosk_pins records");
    const badManagerPin = await request("/api/openroster/kiosk/manager-pin/verify", { method: "POST", token, body: { pin: "0000" } });
    assert.equal(badManagerPin.status, 401, "wrong manager PIN rejected server-side");
    const goodManagerPin = await request("/api/openroster/kiosk/manager-pin/verify", { method: "POST", token, body: { pin: "2468" } });
    assert.equal(goodManagerPin.status, 200, JSON.stringify(goodManagerPin.data));
    for (let attempt = 0; attempt < 5; attempt++) {
      const wrong = await request("/api/openroster/kiosk/manager-pin/verify", { method: "POST", token, body: { pin: "0001" } });
      if (attempt < 4) assert.equal(wrong.status, 401);
      else assert.equal(wrong.status, 429, "five wrong manager PINs lock verification");
    }
    const lockedManagerPin = await request("/api/openroster/kiosk/manager-pin/verify", { method: "POST", token, body: { pin: "2468" } });
    assert.equal(lockedManagerPin.status, 429, "the right PIN is refused during the manager lock");
    assert.ok(lockedManagerPin.data.data.retry_after >= 1);
    const replacedManagerPin = await request("/api/openroster/kiosk/manager-pin", { method: "POST", token, body: { pin: "1357" } });
    assert.equal(replacedManagerPin.status, 200);
    const newManagerVerify = await request("/api/openroster/kiosk/manager-pin/verify", { method: "POST", token, body: { pin: "1357" } });
    assert.equal(newManagerVerify.status, 200, "setting a new PIN clears the lock");
    const suLogin = await request("/api/collections/_superusers/auth-with-password", {
      method: "POST",
      body: { identity: SUPER_EMAIL, password: SUPER_PASSWORD },
    });
    assert.equal(suLogin.status, 200);
    const suToken = suLogin.data.token;
    const storedPins = await request("/api/collections/kiosk_pins/records?perPage=10", { token: suToken });
    const storedPin = storedPins.data.items[0];
    assert.ok(storedPin && storedPin.pin_hash.startsWith("v2$"), "the manager PIN is stored hashed");
    assert.equal(storedPin.pin, "", "no plaintext PIN remains after saving");
    await request(`/api/collections/kiosk_pins/records/${storedPin.id}`, {
      method: "PATCH",
      token: suToken,
      body: { pin: "8642", pin_hash: "", failed_attempts: 0, locked_until: "" },
    });
    const legacyManagerVerify = await request("/api/openroster/kiosk/manager-pin/verify", { method: "POST", token, body: { pin: "8642" } });
    assert.equal(legacyManagerVerify.status, 200, "a legacy plaintext PIN verifies once");
    const upgradedPins = await request("/api/collections/kiosk_pins/records?perPage=10", { token: suToken });
    assert.equal(upgradedPins.data.items[0].pin, "", "legacy plaintext PIN is cleared after upgrade");
    assert.ok(upgradedPins.data.items[0].pin_hash.startsWith("v2$"), "legacy PIN is rehashed");
    console.log("PASS kiosk PIN access");

    const kioskDevice = await request("/api/openroster/kiosk/devices", {
      method: "POST",
      token,
      body: { name: "API test kiosk", location: sam.location },
    });
    assert.equal(kioskDevice.status, 201, JSON.stringify(kioskDevice.data));
    assert.match(kioskDevice.data.code, /^\d{6}$/);
    const paired = await request("/api/openroster/kiosk/pair", {
      method: "POST",
      body: { code: kioskDevice.data.code },
    });
    assert.equal(paired.status, 200, JSON.stringify(paired.data));
    const kioskHeaders = { "X-Kiosk-Token": paired.data.token };
    // Six-digit codes are walkable, so the address is capped per window.
    let pairLocked = 0;
    for (let attempt = 0; attempt < 12; attempt++) {
      const badPair = await request("/api/openroster/kiosk/pair", { method: "POST", body: { code: "000000" } });
      if (badPair.status === 429) pairLocked++;
    }
    assert.ok(pairLocked >= 3, "repeated pairing attempts get locked out");
    console.log("PASS kiosk pairing rate limit");
    const roster = await request("/api/openroster/kiosk/roster", { headers: kioskHeaders });
    assert.equal(roster.status, 200, JSON.stringify(roster.data));
    const samRoster = roster.data.employees.find((employee) => employee.id === sam.id);
    assert.ok(samRoster, "kiosk roster includes Sam");
    assert.equal(samRoster.has_pin, true);
    // A manager sets the PIN, which is also where the policy bites.
    const samPin = "4821";
    const weakPin = await request("/api/openroster/kiosk/employee-pin", {
      method: "POST",
      token,
      body: { employee: sam.id, pin: "1234" },
    });
    assert.equal(weakPin.status, 422, "consecutive digits are refused");
    assert.match(weakPin.data.message, /consecutive/);
    const samPinSet = await request("/api/openroster/kiosk/employee-pin", {
      method: "POST",
      token,
      body: { employee: sam.id, pin: samPin },
    });
    assert.equal(samPinSet.status, 200, JSON.stringify(samPinSet.data));
    const sharedPin = await request("/api/openroster/kiosk/employee-pin", {
      method: "POST",
      token,
      body: { employee: priya.id, pin: samPin },
    });
    assert.equal(sharedPin.status, 422, "a PIN another employee holds is refused");
    assert.match(sharedPin.data.message, /already uses/);
    console.log("PASS kiosk PIN policy");

    const kioskType = samRoster.clocked_in ? "out" : "in";
    const wrongPin = await request("/api/openroster/kiosk/punch", {
      method: "POST",
      headers: kioskHeaders,
      body: { employee: sam.id, type: kioskType, pin: "0000" },
    });
    assert.equal(wrongPin.status, 401, "wrong kiosk PIN rejected");
    assert.equal(wrongPin.data.data.attempts_left, 2, "the tablet is told how many tries are left");
    assert.equal(wrongPin.data.data.pin_rejected, true, "a failed PIN is distinguishable from a lockout");
    const pinlessPunch = await request("/api/openroster/kiosk/punch", {
      method: "POST",
      headers: kioskHeaders,
      body: { employee: sam.id, type: kioskType },
    });
    assert.equal(pinlessPunch.status, 422, "a punch without a PIN is refused");

    // Two more wrong PINs trip the lockout, and a right PIN stays locked out.
    for (let attempt = 0; attempt < 2; attempt++) {
      await request("/api/openroster/kiosk/punch", {
        method: "POST",
        headers: kioskHeaders,
        body: { employee: sam.id, type: kioskType, pin: "0001" },
      });
    }
    const lockedKiosk = await request("/api/openroster/kiosk/punch", {
      method: "POST",
      headers: kioskHeaders,
      body: { employee: sam.id, type: kioskType, pin: samPin },
    });
    assert.equal(lockedKiosk.status, 429, "a locked kiosk refuses even the right PIN");
    assert.equal(lockedKiosk.data.data.locked, true);
    assert.ok(lockedKiosk.data.data.retry_after >= 1, "the lockout reports a cooldown");
    assert.notEqual(lockedKiosk.data.data.pin_rejected, true, "a pre-verification lockout is not a rejected PIN");
    const strangerUnlock = await request("/api/openroster/kiosk/reset-lock", {
      method: "POST",
      body: { employee: sam.id },
    });
    assert.equal(strangerUnlock.status, 401, "unlocking a kiosk lockout needs a manager");
    // A device-scoped unlock also clears the employee-scoped lock on that tablet.
    const deviceUnlock = await request("/api/openroster/kiosk/reset-lock", {
      method: "POST",
      token,
      body: { device: kioskDevice.data.device.id },
    });
    assert.equal(deviceUnlock.status, 200, JSON.stringify(deviceUnlock.data));
    const kioskPunch = await request("/api/openroster/kiosk/punch", {
      method: "POST",
      headers: kioskHeaders,
      body: { employee: sam.id, type: kioskType, pin: samPin },
    });
    assert.equal(kioskPunch.status, 200, JSON.stringify(kioskPunch.data));
    assert.equal(kioskPunch.data.punch.kiosk_device, kioskDevice.data.device.id);
    const reverseKiosk = await request("/api/openroster/kiosk/punch", {
      method: "POST",
      headers: kioskHeaders,
      body: { employee: sam.id, type: kioskType === "in" ? "out" : "in", pin: samPin },
    });
    assert.equal(reverseKiosk.status, 200, "kiosk can reverse the punch for cleanup");
    // Trigger an employee lock, clear it with an employee-scoped reset, then confirm only
    // the wrong PIN is refused (no extra punch is recorded).
    for (let attempt = 0; attempt < 3; attempt++) {
      await request("/api/openroster/kiosk/punch", {
        method: "POST",
        headers: kioskHeaders,
        body: { employee: sam.id, type: kioskType, pin: "0002" },
      });
    }
    const employeeUnlock = await request("/api/openroster/kiosk/reset-lock", {
      method: "POST",
      token,
      body: { employee: sam.id },
    });
    assert.equal(employeeUnlock.status, 200, JSON.stringify(employeeUnlock.data));
    const afterEmployeeUnlock = await request("/api/openroster/kiosk/punch", {
      method: "POST",
      headers: kioskHeaders,
      body: { employee: sam.id, type: kioskType, pin: "0003" },
    });
    assert.equal(afterEmployeeUnlock.status, 401, "the employee is no longer locked out");
    await request("/api/openroster/kiosk/reset-lock", { method: "POST", token, body: { employee: sam.id } });
    console.log("PASS kiosk PIN lockout and manager unlock");

    const offlineKioskId = `kiosk-offline-${Date.now()}`;
    const offlineNoPin = await request("/api/openroster/kiosk/punch", {
      method: "POST",
      headers: kioskHeaders,
      body: {
        employee: sam.id,
        type: "in",
        offline: true,
        client_id: offlineKioskId,
        punched_at: new Date(Date.now() + 30000).toISOString(),
      },
    });
    assert.equal(offlineNoPin.status, 422, "an offline punch with no PIN is refused");
    const offlineKiosk = await request("/api/openroster/kiosk/punch", {
      method: "POST",
      headers: kioskHeaders,
      body: {
        employee: sam.id,
        type: "in",
        pin: samPin,
        offline: true,
        client_id: offlineKioskId,
        punched_at: new Date(Date.now() + 30000).toISOString(),
      },
    });
    assert.equal(offlineKiosk.status, 200, "kiosk offline punch accepted");
    assert.match(offlineKiosk.data.punch.note, /PIN verified on sync/);
    const staleKioskOffline = await request("/api/openroster/kiosk/punch", {
      method: "POST",
      headers: kioskHeaders,
      body: {
        employee: sam.id,
        type: "in",
        pin: samPin,
        offline: true,
        client_id: `${offlineKioskId}-stale`,
        punched_at: new Date(Date.now() - 13 * 3600 * 1000).toISOString(),
      },
    });
    assert.equal(staleKioskOffline.status, 422, "an offline punch past the backdate window is refused");
    const wrongPinOffline = await request("/api/openroster/kiosk/punch", {
      method: "POST",
      headers: kioskHeaders,
      body: {
        employee: sam.id,
        type: "out",
        pin: "0000",
        offline: true,
        client_id: `${offlineKioskId}-wrong`,
        punched_at: new Date(Date.now() + 31000).toISOString(),
      },
    });
    assert.equal(wrongPinOffline.status, 401, "an offline queue entry is verified on sync");
    assert.equal(wrongPinOffline.data.data.pin_rejected, true, "the sync can drop the bad queued entry");
    const duplicateKiosk = await request("/api/openroster/kiosk/punch", {
      method: "POST",
      headers: kioskHeaders,
      body: {
        employee: sam.id,
        type: "in",
        pin: samPin,
        offline: true,
        client_id: offlineKioskId,
        punched_at: new Date(Date.now() + 30000).toISOString(),
      },
    });
    assert.equal(duplicateKiosk.status, 200);
    assert.equal(duplicateKiosk.data.duplicate, true);
    const offlineKioskOut = await request("/api/openroster/kiosk/punch", {
      method: "POST",
      headers: kioskHeaders,
      body: {
        employee: sam.id,
        type: "out",
        pin: samPin,
        offline: true,
        client_id: `${offlineKioskId}-out`,
        punched_at: new Date(Date.now() + 31000).toISOString(),
      },
    });
    assert.equal(offlineKioskOut.status, 200, "kiosk offline clock out accepted");

    const devices = await request("/api/openroster/kiosk/devices", { token });
    assert.ok(devices.data.items.some((device) => device.id === kioskDevice.data.device.id));
    const revoked = await request("/api/openroster/kiosk/devices/revoke", {
      method: "POST",
      token,
      body: { device: kioskDevice.data.device.id },
    });
    assert.equal(revoked.status, 200);
    const revokedRoster = await request("/api/openroster/kiosk/roster", { headers: kioskHeaders });
    assert.equal(revokedRoster.status, 401, "revoked device loses access");
    console.log("PASS kiosk pairing, PIN punch and revoke");

    const cert = await request("/api/collections/certifications/records", {
      method: "POST",
      token,
      body: { company: bootstrap.data.company.id, name: "Food Safety", active: true },
    });
    const certPosition = await request("/api/collections/positions/records", {
      method: "POST",
      token,
      body: { company: bootstrap.data.company.id, department: sam.department, name: "Certified Cook", required_certifications: [cert.data.id], active: true },
    });
    const certWeek = new Date(new Date(weekStart + "T00:00:00Z").getTime() + 56 * 86400000).toISOString().slice(0, 10);
    const certShiftBody = {
      company: bootstrap.data.company.id,
      location: sam.location,
      department: sam.department,
      position: certPosition.data.id,
      employee: sam.id,
      starts_at: `${certWeek} 17:00:00.000Z`,
      ends_at: `${certWeek} 21:00:00.000Z`,
      local_date: `${certWeek} 00:00:00.000Z`,
      local_start: "10:00",
      local_end: "14:00",
      status: "published",
    };
    const missingCert = await request("/api/collections/shifts/records", { method: "POST", token, body: certShiftBody });
    assert.equal(missingCert.status, 400, "missing certification blocks assignment");
    await request("/api/collections/employee_certifications/records", {
      method: "POST",
      token,
      body: {
        company: bootstrap.data.company.id,
        employee: sam.id,
        certification: cert.data.id,
        issued_at: `${weekStart} 00:00:00.000Z`,
        expires_at: `${new Date().getUTCFullYear() + 2}-12-31 00:00:00.000Z`,
      },
    });
    const withCert = await request("/api/collections/shifts/records", { method: "POST", token, body: certShiftBody });
    assert.equal(withCert.status, 200, "certification allows assignment");
    console.log("PASS certifications");

    const expiringCert = await request("/api/collections/certifications/records", {
      method: "POST",
      token,
      body: { company: bootstrap.data.company.id, name: "Expiring License", active: true },
    });
    const expiry = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
    await request("/api/collections/employee_certifications/records", {
      method: "POST",
      token,
      body: { company: bootstrap.data.company.id, employee: sam.id, certification: expiringCert.data.id, expires_at: `${expiry} 00:00:00.000Z` },
    });
    await request("/api/collections/documents/records", {
      method: "POST",
      token,
      body: { employee: sam.id, name: "Expiring ID", expires_at: `${expiry} 00:00:00.000Z` },
    });
    const beforeReminders = await request("/api/collections/notifications/records?perPage=100", { token: samLogin.data.token });
    const reminders = await request("/api/openroster/reminders/run", { method: "POST", token });
    assert.equal(reminders.status, 200);
    assert.ok(reminders.data.certifications >= 1 && reminders.data.documents >= 1);
    const afterReminders = await request("/api/collections/notifications/records?perPage=100", { token: samLogin.data.token });
    assert.ok(afterReminders.data.items.length > beforeReminders.data.items.length);
    await request("/api/openroster/reminders/run", { method: "POST", token });
    const deduped = await request("/api/collections/notifications/records?perPage=100", { token: samLogin.data.token });
    assert.equal(deduped.data.items.length, afterReminders.data.items.length, "reminders dedupe per day");
    console.log("PASS expiry reminders");

    const blackout = await request("/api/collections/blackout_dates/records", {
      method: "POST",
      token,
      body: { company: bootstrap.data.company.id, name: "Test blackout", start_date: `${weekStart} 00:00:00.000Z`, end_date: `${weekStart} 00:00:00.000Z`, active: true },
    });
    assert.equal(blackout.status, 200, "blackout created");
    const employeeBlackouts = await request("/api/collections/blackout_dates/records?perPage=10", { token: samLogin.data.token });
    assert.ok(employeeBlackouts.data.items.length > 0, "employees can see blackouts");
    console.log("PASS blackout dates");

    const clientError = await request("/api/openroster/client-error", {
      method: "POST",
      body: { message: "API test client error", path: "/test", stack: "test" },
    });
    assert.equal(clientError.status, 200, "client error endpoint accepts reports");
    console.log("PASS client error reporting");

    const ptoEntries = await request("/api/collections/pto_entries/records?perPage=100", { token });
    assert.ok(ptoEntries.data.items.length > 0, "ledger seeded");
    const pendingLeave = await request("/api/collections/time_off_requests/records?perPage=10&filter=" + encodeURIComponent("status = 'pending'"), { token });
    const leave = pendingLeave.data.items[0];
    if (leave) {
      const before = await request("/api/collections/employees/records?perPage=50", { token });
      const beforeBalance = before.data.items.find((employee) => employee.id === leave.employee).pto_balance_hours;
      const decided = await request(`/api/collections/time_off_requests/records/${leave.id}`, {
        method: "PATCH",
        token,
        body: { status: "approved" },
      });
      assert.equal(decided.status, 200, "approve time off");
      const after = await request("/api/collections/employees/records?perPage=50", { token });
      const afterBalance = after.data.items.find((employee) => employee.id === leave.employee).pto_balance_hours;
      assert.equal(afterBalance, beforeBalance - leave.hours, "PTO ledger decrements balance");
      console.log("PASS PTO ledger");
    }

    let punches = await request("/api/collections/punches/records?perPage=1&sort=-punched_at", { token });
    if (!punches.data.items.length) {
      const firstEmployee = employeesForShift.data.items[0];
      await request("/api/collections/punches/records", {
        method: "POST",
        token,
        body: { employee: firstEmployee.id, type: "in", punched_at: new Date().toISOString(), source: "admin" },
      });
      punches = await request("/api/collections/punches/records?perPage=1&sort=-punched_at", { token });
    }
    assert.ok(punches.data.items.length > 0);
    const punch = punches.data.items[0];
    const corrected = await request("/api/openroster/punches/correct", {
      method: "POST",
      token,
      body: { punch: punch.id, type: punch.type, punched_at: punch.punched_at, reason: "API smoke test correction" },
    });
    assert.equal(corrected.status, 200, "punch correction");
    console.log("PASS punch correction");

    const runs = await request("/api/collections/pay_runs/records?perPage=5", { token });
    assert.ok(runs.data.items.length > 0);
    const run = runs.data.items[0];
    // Timesheets were approved since the seeded draft, so it has to be created again.
    const redraft = await request("/api/openroster/payroll/run", {
      method: "POST",
      token,
      body: { period_start: run.period_start.slice(0, 10), period_end: run.period_end.slice(0, 10) },
    });
    assert.equal(redraft.data.run?.id, run.id, "the draft is replaced");

    const approve = await request("/api/openroster/payroll/status", {
      method: "POST",
      token,
      body: { run: run.id, status: "approved" },
    });
    assert.equal(approve.status, 200, "pay run approve");

    const tamper = await request(`/api/collections/pay_runs/records/${run.id}`, {
      method: "PATCH",
      token,
      body: { total_gross: 1 },
    });
    assert.equal(tamper.ok, false, "approved pay run totals must be locked");

    const paid = await request("/api/openroster/payroll/status", {
      method: "POST",
      token,
      body: { run: run.id, status: "paid" },
    });
    assert.equal(paid.status, 200, "pay run mark paid");

    const reopen = await request(`/api/collections/pay_runs/records/${run.id}`, {
      method: "PATCH",
      token,
      body: { status: "draft" },
    });
    assert.equal(reopen.ok, false, "paid pay run must stay paid/voided");

    const closedPeriods = await request("/api/collections/pay_periods/records?perPage=200", { token });
    const closedPeriod = closedPeriods.data.items.find((period) => period.period_start.slice(0, 10) === payStart);
    assert.equal(closedPeriod.status, "closed", "paid period locks");
    console.log("PASS pay run lock and period close");

    const voided = await request("/api/openroster/payroll/status", {
      method: "POST",
      token,
      body: { run: run.id, status: "voided", reason: "test reversal" },
    });
    assert.equal(voided.status, 200, "paid run can be voided");

    const revertedSheets = await request(`/api/collections/timesheets/records?perPage=50&filter=${encodeURIComponent("status = 'approved'")}`, { token });
    assert.ok(revertedSheets.data.totalItems > 0, "void reverts paid timesheets to approved");

    const reopenedPeriods = await request("/api/collections/pay_periods/records?perPage=200", { token });
    const reopenedPeriod = reopenedPeriods.data.items.find((period) => period.period_start.slice(0, 10) === payStart);
    assert.equal(reopenedPeriod.status, "open", "voiding reopens the period");

    const replacement = await request("/api/openroster/payroll/run", {
      method: "POST",
      token,
      body: { period_start: payStart, period_end: payEnd },
    });
    assert.equal(replacement.status, 200, "voided period can be rerun");
    console.log("PASS pay run void and replacement");

    const suAuth = await request("/api/collections/_superusers/auth-with-password", {
      method: "POST",
      body: { identity: SUPER_EMAIL, password: SUPER_PASSWORD },
    });
    assert.equal(suAuth.status, 200, "superuser login for accrual test");
    const su = suAuth.data.token;
    const companyPatch = await request(`/api/collections/companies/records/${bootstrap.data.company.id}`, {
      method: "PATCH",
      token: su,
      body: { pto_accrual_hours_per_period: 2 },
    });
    assert.equal(companyPatch.status, 200);

    const allPeriods = await request("/api/collections/pay_periods/records?perPage=200&sort=period_start", { token });
    const laterPeriod = allPeriods.data.items.find((period) => period.period_start.slice(0, 10) > payEnd);
    assert.ok(laterPeriod, "a later pay period exists");
    const accrualPeriodStart = laterPeriod.period_start.slice(0, 10);
    const accrualPeriodEnd = accrualDepositEnd(laterPeriod);

    function accrualDepositEnd(period) {
      return new Date(new Date(period.period_end).getTime() + 86400000).toISOString().slice(0, 10);
    }

    const accrualRun = await request("/api/openroster/payroll/run", {
      method: "POST",
      token,
      body: { period_start: accrualPeriodStart, period_end: accrualPeriodEnd },
    });
    assert.equal(accrualRun.status, 200, accrualRun.data.message || "accrual run created");
    const accrualRunId = accrualRun.data.run ? accrualRun.data.run.id : accrualRun.data.run_id;
    assert.ok(accrualRunId, "accrual run id present");

    const accrualsBefore = await request(
      `/api/collections/pto_entries/records?perPage=50&filter=${encodeURIComponent(`type = 'accrual' && period_start = "${accrualPeriodStart} 00:00:00.000Z"`)}`,
      { token }
    );
    assert.ok(accrualsBefore.data.items.length > 0, "payroll run books PTO accruals");

    const accrualApprove = await request("/api/openroster/payroll/status", {
      method: "POST",
      token,
      body: { run: accrualRunId, status: "approved" },
    });
    assert.equal(accrualApprove.status, 200);
    const accrualPaid = await request("/api/openroster/payroll/status", {
      method: "POST",
      token,
      body: { run: accrualRunId, status: "paid" },
    });
    assert.equal(accrualPaid.status, 200);

    const accrualVoid = await request("/api/openroster/payroll/status", {
      method: "POST",
      token,
      body: { run: accrualRunId, status: "voided", reason: "accrual reversal test" },
    });
    assert.equal(accrualVoid.status, 200);

    const accrualsAfter = await request(
      `/api/collections/pto_entries/records?perPage=50&filter=${encodeURIComponent(`type = 'accrual' && period_start = "${accrualPeriodStart} 00:00:00.000Z"`)}`,
      { token }
    );
    assert.equal(accrualsAfter.data.totalItems, 0, "void deletes the run's PTO accruals");
    await request(`/api/collections/companies/records/${bootstrap.data.company.id}`, {
      method: "PATCH",
      token: su,
      body: { pto_accrual_hours_per_period: 0 },
    });
    console.log("PASS pay run void reverses accruals");

    const sheets = await request("/api/collections/timesheets/records?perPage=50", { token });
    const lockedSheet = sheets.data.items.find((sheet) => sheet.status === "approved" || sheet.status === "paid");
    if (lockedSheet) {
      const edit = await request(`/api/collections/timesheets/records/${lockedSheet.id}`, {
        method: "PATCH",
        token,
        body: { regular_hours: 99 },
      });
      assert.equal(edit.ok, false, "approved/paid timesheet hours must be locked");
      console.log("PASS timesheet lock");
    }

    await checkPeopleAndPay({ token, company: bootstrap.data.company.id, location: sam.location, su });

    const setupAgain = await request("/api/openroster/setup", {
      method: "POST",
      body: {
        company_name: "Nope",
        admin_name: "Nope",
        admin_email: "nope@example.com",
        admin_password: "long-enough-password",
        location_name: "Nope",
      },
    });
    assert.equal(setupAgain.status, 409, "setup must not run twice");
    console.log("PASS setup guard");

    console.log("ALL API TESTS PASSED");
  } catch (err) {
    console.error(err);
    if (serverLog) console.error("\n--- PocketBase log ---\n" + serverLog.slice(-8000));
    process.exitCode = 1;
  } finally {
    if (server) server.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 300));
    fs.rmSync(DATA, { recursive: true, force: true });
  }
}

main();
