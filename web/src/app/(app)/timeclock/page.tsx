"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Clock3, Coffee, Download, Lock, LogIn, LogOut, MapPin, Pencil, Unlock, Users } from "lucide-react";
import { useAuth } from "@/lib/auth";
import { pb } from "@/lib/pb";
import { errorMessage, getEmployees, getManagerKioskPin, verifyManagerKioskPin, getPunchesBetween, getShiftsBetween, getTimesheets } from "@/lib/data";
import type { Employee, ManagerKioskPinStatus, Punch, Shift, Timesheet } from "@/lib/types";
import {
  addDaysStr,
  dateInTz,
  durationHours,
  formatDateTime,
  formatInTimeZone,
  formatTime,
  toDate,
  todayIn,
  toUtcIso,
  weekStart,
} from "@/lib/dates";
import { fullName, hours, titleCase } from "@/lib/format";
import { Avatar, Badge, Button, Input, Label, Modal, PageHeader, Select, Spinner } from "@/components/ui";
import { ClockCard } from "@/components/clock-card";
import { ShiftRow } from "@/components/shift-row";
import { useToast } from "@/lib/toast";
import { downloadCsv } from "@/lib/csv";
import { currentPunches, PUNCH_LABELS, workedMs } from "@/lib/punches";

export default function TimeClockPage() {
  const { company, employee, isManager } = useAuth();
  const toast = useToast();
  const tz = company?.timezone || "America/Los_Angeles";
  const today = todayIn(tz);
  const start = weekStart(today, Number(company?.week_start ?? "1"));

  const [recentPunches, setRecentPunches] = useState<Punch[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [myShifts, setMyShifts] = useState<Shift[]>([]);
  const [sheets, setSheets] = useState<Timesheet[]>([]);
  const [selected, setSelected] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [editingPunch, setEditingPunch] = useState<Punch | null>(null);
  const [punchForm, setPunchForm] = useState({ punched_at: "", type: "in", reason: "" });
  const [kiosk, setKiosk] = useState<ManagerKioskPinStatus | null>(null);
  const [kioskUnlocked, setKioskUnlocked] = useState(!isManager);
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [pinInput, setPinInput] = useState("");
  const [pinError, setPinError] = useState("");

  const load = useCallback(async () => {
    if (!company) return;
    try {
      const dayEnd = toUtcIso(addDaysStr(today, 1), "00:00", tz);
      const weekStartIso = toUtcIso(start, "00:00", tz);
      const weekEndIso = toUtcIso(addDaysStr(start, 7), "00:00", tz);
      const [dayPunches, emps, shifts, timesheets] = await Promise.all([
        // shortcut: a clock-in left open over a week drops off this list, page back further if that happens
        getPunchesBetween(undefined, toUtcIso(addDaysStr(today, -7), "00:00", tz), dayEnd),
        isManager ? getEmployees() : Promise.resolve([]),
        employee ? getShiftsBetween(weekStartIso, weekEndIso, { employee: employee.id }) : Promise.resolve([]),
        employee ? getTimesheets({ employee: employee.id, periodStart: `${start} 00:00:00.000Z`, periodEnd: `${addDaysStr(start, 6)} 23:59:59.999Z` }) : Promise.resolve([]),
      ]);
      setRecentPunches(dayPunches);
      setEmployees(emps);
      setMyShifts(shifts);
      setSheets(timesheets);
      setError("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [company, employee, isManager, start, today, tz]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!company || !isManager) {
      setKioskUnlocked(true);
      return;
    }
    getManagerKioskPin()
      .then((status) => {
        setKiosk(status);
        const unlocked = !status.enabled || sessionStorage.getItem(`openroster_kiosk_${company.id}`) === "1";
        setKioskUnlocked(unlocked);
      })
      .catch(() => setKioskUnlocked(true));
  }, [company, isManager]);

  async function unlockKiosk() {
    if (!company || !kiosk?.enabled || !pinInput.trim()) return;
    setUnlockBusy(true);
    try {
      await verifyManagerKioskPin(pinInput);
      sessionStorage.setItem(`openroster_kiosk_${company.id}`, "1");
      setKioskUnlocked(true);
      setPinError("");
      setPinInput("");
    } catch (err) {
      setPinError(errorMessage(err));
    } finally {
      setUnlockBusy(false);
    }
  }

  function lockKiosk() {
    if (company) sessionStorage.removeItem(`openroster_kiosk_${company.id}`);
    setKioskUnlocked(false);
    setSelected("");
    setPinInput("");
  }

  function openPunch(punch: Punch) {
    setEditingPunch(punch)
    setPunchForm({
      punched_at: formatInTimeZone(toDate(punch.punched_at), tz, "yyyy-MM-dd'T'HH:mm"),
      type: punch.type,
      reason: "",
    })
  }

  async function savePunch() {
    if (!editingPunch) return
    try {
      if (!punchForm.punched_at) throw new Error("Choose the corrected time.")
      const [date, time] = punchForm.punched_at.split("T")
      await pb.send("/api/openroster/punches/correct", {
        method: "POST",
        body: {
          punch: editingPunch.id,
          type: punchForm.type,
          punched_at: toUtcIso(date, time, tz),
          reason: punchForm.reason,
        },
      })
      setEditingPunch(null)
      await load()
      toast("Punch corrected. Regenerate the timesheet if needed.")
    } catch (err) {
      toast(errorMessage(err), "error")
    }
  }

  useEffect(() => {
    if (isManager && !selected && employee) setSelected(employee.id);
  }, [isManager, selected, employee]);

  const dayStartMs = Date.parse(toUtcIso(today, "00:00", tz));
  const punches = recentPunches.filter((p) => +toDate(p.punched_at) >= dayStartMs);

  const onClock = useMemo(() => {
    const byEmployee = new Map<string, Punch[]>();
    for (const p of [...recentPunches].reverse()) {
      byEmployee.set(p.employee, [...(byEmployee.get(p.employee) || []), p]);
    }
    return Array.from(byEmployee.values())
      .map((rows) => currentPunches(rows, dayStartMs))
      .filter((rows) => rows.length && rows[rows.length - 1].type !== "out")
      .map((rows) => ({
        latest: rows[rows.length - 1],
        since: rows.findLast((row) => row.type === "in") || rows[0],
        worked: workedMs(rows, Date.now()),
      }));
  }, [recentPunches, dayStartMs]);

  const todayShift = myShifts.find((s) => dateInTz(s.starts_at, tz) === today);
  const weekHours = myShifts.reduce((sum, s) => sum + durationHours(s.starts_at, s.ends_at) - (s.break_minutes || 0) / 60, 0);
  const sheet = sheets[0];

  if (loading) return <Spinner label="Loading time clock…" />;

  return (
    <div className="fade-in">
      <PageHeader
        eyebrow="Time & attendance"
        title="Time Clock"
        description={
          isManager
            ? "Clock people in and out, and keep an eye on the floor in real time."
            : "Clock in when you start, clock out when you're done. Hours flow into your timesheet."
        }
        actions={isManager ? (
          <Button
            variant="outline"
            size="sm"
            disabled={!punches.length}
            onClick={() => downloadCsv(`punches-${today}.csv`, punches.map((punch) => ({
              employee: fullName(punch.expand?.employee),
              type: punch.type,
              punched_at: punch.punched_at,
              source: punch.source || "",
              location: punch.expand?.location?.name || "",
              note: punch.note || "",
            })))}
          >
            <Download className="size-3.5" /> Export punches
          </Button>
        ) : undefined}
      />

      {error && (
        <div className="mb-4 rounded-xl border border-[#eccac4] bg-[#f9eeec] px-4 py-3 text-sm text-[#8e342b]">
          {error}
        </div>
      )}

      <div className="grid gap-5 xl:grid-cols-[1fr_1.15fr]">
        <div className="space-y-5">
          {isManager && (
            <div className="panel-raised p-5">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm font-semibold">Kiosk mode</p>
                  <p className="mt-0.5 text-xs text-muted">Clock someone in or out on this device.</p>
                </div>
                <Users className="size-4 text-muted" />
              </div>
              {kiosk?.enabled && !kioskUnlocked ? (
                <div className="mt-3 space-y-2">
                  <Label>Enter kiosk PIN</Label>
                  <div className="flex gap-2">
                    <Input
                      type="password"
                      value={pinInput}
                      onChange={(e) => { setPinInput(e.target.value); setPinError(""); }}
                      onKeyDown={(e) => { if (e.key === "Enter") void unlockKiosk(); }}
                      placeholder="••••"
                      maxLength={12}
                    />
                    <Button onClick={() => void unlockKiosk()} loading={unlockBusy}><Unlock className="size-4" /> Unlock</Button>
                  </div>
                  {pinError && <p className="text-[11px] text-danger">{pinError}</p>}
                </div>
              ) : (
                <>
                  <Select
                    value={selected}
                    onChange={(e) => setSelected(e.target.value)}
                    className="mt-3"
                  >
                    <option value="">Choose a team member</option>
                    {employees.filter((e) => e.status === "active").map((emp) => (
                      <option key={emp.id} value={emp.id}>
                        {fullName(emp)} · {emp.expand?.position?.name || titleCase(emp.pay_type || "")}
                      </option>
                    ))}
                  </Select>
                  <div className="mt-2 flex items-center justify-between">
                    <p className="text-[11px] text-muted">
                      {kiosk?.enabled ? "Kiosk unlocked for this session." : "No kiosk PIN configured. Set one in Settings."}
                    </p>
                    {kiosk?.enabled && (
                      <Button variant="ghost" size="sm" onClick={lockKiosk}>
                        <Lock className="size-3.5" /> Lock
                      </Button>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {selected ? (
            <ClockCard employeeId={selected} onChanged={load} />
          ) : (
            <ClockCard onChanged={load} />
          )}

          {!isManager && (
            <div className="panel-raised p-5">
              <div className="flex items-center justify-between">
                <p className="text-sm font-semibold">Today&apos;s shift</p>
                <Badge tone={todayShift ? "sage" : "neutral"}>{todayShift ? "Scheduled" : "No shift"}</Badge>
              </div>
              <div className="mt-3">
                {todayShift ? (
                  <ShiftRow shift={todayShift} tz={tz} />
                ) : (
                  <p className="text-xs text-muted">You are not scheduled today. Clock in only if a manager asked you to.</p>
                )}
              </div>
              <div className="mt-4 grid grid-cols-3 divide-x divide-line border-t border-line pt-4">
                <div className="pr-3">
                  <p className="eyebrow">Week hours</p>
                  <p className="mt-1 text-lg font-semibold tabular">{hours(weekHours)}</p>
                </div>
                <div className="px-3">
                  <p className="eyebrow">Timesheet</p>
                  <p className="mt-1 text-sm font-semibold capitalize">{sheet ? sheet.status : "—"}</p>
                </div>
                <div className="pl-3">
                  <p className="eyebrow">PTO</p>
                  <p className="mt-1 text-lg font-semibold tabular">{hours(employee?.pto_balance_hours || 0)}</p>
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="space-y-5">
          {isManager && (
            <section className="panel-raised overflow-hidden">
              <div className="flex items-center justify-between border-b border-line px-5 py-4">
                <div>
                  <p className="text-sm font-semibold">On the clock now</p>
                  <p className="mt-0.5 text-xs text-muted">{onClock.length} on the clock · {punches.length} punches today</p>
                </div>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-[#cddfd3] bg-[#e5efe7] px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-[#2f5c47]">
                  <span className="size-1.5 animate-pulse rounded-full bg-sage" /> Live
                </span>
              </div>
              <div className="divide-y divide-line">
                {onClock.map(({ latest: p, since, worked }) => {
                  const emp = p.expand?.employee;
                  const sinceToday = +toDate(since.punched_at) >= dayStartMs;
                  return (
                    <div key={p.id} className="flex items-center gap-3 px-5 py-3">
                      <Avatar name={fullName(emp)} id={p.employee} size="sm" />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-semibold">{fullName(emp)}</p>
                        <p className="mt-0.5 flex items-center gap-1 text-[11px] text-muted">
                          <MapPin className="size-2.5" />
                          {p.expand?.location?.name || "Location not set"} · in at {sinceToday ? formatTime(since.punched_at, tz) : formatDateTime(since.punched_at, tz)}
                        </p>
                      </div>
                      {p.type === "break_start" && <Badge tone="warning">On break</Badge>}
                      <div className="text-right">
                        <p className="font-mono text-xs tabular">{(worked / 3600000).toFixed(2)}h</p>
                        <p className="text-[11px] text-muted">worked</p>
                      </div>
                      <button
                        onClick={() => setSelected(p.employee)}
                        className="ml-1 rounded-md p-1.5 text-muted transition hover:bg-black/5 hover:text-ink"
                        title="Open this person's clock" aria-label={`Open ${fullName(emp)}'s clock`}
                      >
                        <Clock3 className="size-3.5" />
                      </button>
                    </div>
                  );
                })}
                {onClock.length === 0 && (
                  <p className="px-5 py-8 text-center text-xs text-muted">Nobody is clocked in right now.</p>
                )}
              </div>
            </section>
          )}

          <section className="panel-raised overflow-hidden">
            <div className="border-b border-line px-5 py-4">
              <p className="text-sm font-semibold">{isManager ? "Today's punch feed" : "Your punches today"}</p>
              <p className="mt-0.5 text-xs text-muted">Newest first · {today}</p>
            </div>
            <div className="divide-y divide-line">
              {(isManager ? punches : punches.filter((p) => p.employee === employee?.id)).slice(0, 20).map((p) => (
                <div key={p.id} className="flex items-center gap-3 px-5 py-2.5">
                  <span className={`flex size-7 items-center justify-center rounded-full ${p.type === "in" ? "bg-[#e5efe7] text-sage" : "bg-[#f6e2d8] text-accent"}`}>
                    {p.type === "in" ? <LogIn className="size-3" /> : p.type === "break_start" || p.type === "break_end" ? <Coffee className="size-3" /> : <LogOut className="size-3" />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium">
                      {isManager ? fullName(p.expand?.employee) : PUNCH_LABELS[p.type]}
                    </p>
                    <p className="text-[11px] text-muted">{isManager ? `${PUNCH_LABELS[p.type]} · ` : ""}{p.expand?.location?.name || "—"} · {p.source || "web"}</p>
                  </div>
                  <span className="font-mono text-[11px] text-muted">{formatTime(p.punched_at, tz)}</span>
                  {isManager && (
                    <button onClick={() => openPunch(p)} className="rounded-md p-1 text-muted hover:bg-black/5 hover:text-ink" title="Correct punch" aria-label="Correct punch">
                      <Pencil className="size-3.5" />
                    </button>
                  )}
                </div>
              ))}
              {(isManager ? punches : punches.filter((p) => p.employee === employee?.id)).length === 0 && (
                <p className="px-5 py-8 text-center text-xs text-muted">No punches today.</p>
              )}
            </div>
          </section>
        </div>
      </div>

      <Modal
        open={!!editingPunch}
        onClose={() => setEditingPunch(null)}
        title="Correct punch"
        description="Corrections are audited. Regenerate the timesheet after changing a punch."
        footer={<><Button variant="ghost" onClick={() => setEditingPunch(null)}>Cancel</Button><Button onClick={savePunch}>Save correction</Button></>}
      >
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <Label>Time</Label>
              <Input type="datetime-local" value={punchForm.punched_at} onChange={(e) => setPunchForm({ ...punchForm, punched_at: e.target.value })} />
            </div>
            <div>
              <Label>Type</Label>
              <Select value={punchForm.type} onChange={(e) => setPunchForm({ ...punchForm, type: e.target.value })}>
                <option value="in">Clock in</option>
                <option value="break_start">Break start</option>
                <option value="break_end">Break end</option>
                <option value="out">Clock out</option>
              </Select>
            </div>
          </div>
          <div>
            <Label>Reason</Label>
            <Input value={punchForm.reason} onChange={(e) => setPunchForm({ ...punchForm, reason: e.target.value })} placeholder="Forgot to clock out, wrong location, etc." />
          </div>
        </div>
      </Modal>
    </div>
  );
}
