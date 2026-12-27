"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import {
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  ClipboardPaste,
  Copy,
  Download,
  MoreHorizontal,
  Plus,
  Repeat,
  Send,
  Sparkles,
  Trash2,
} from "lucide-react";
import { pb } from "@/lib/pb";
import { useAuth } from "@/lib/auth";
import {
  errorMessage,
  getDepartments,
  getEmployees,
  getLocations,
  getPositions,
  getShiftsBetween,
} from "@/lib/data";
import type { Department, Employee, Location, Position, Shift } from "@/lib/types";
import {
  addDaysStr,
  addMonthsStr,
  dateInTz,
  formatTime,
  longDate,
  monthDay,
  monthYear,
  scheduleRange,
  timeInTz,
  todayIn,
  toUtcIso,
  tzOffsets,
  weekStart,
  type ScheduleView,
} from "@/lib/dates";
import { fullName, hours } from "@/lib/format";
import { Button, ErrorNote, Input, Label, Modal, PageHeader, Select, Spinner } from "@/components/ui";
import { ShiftModal } from "@/components/shift-modal";
import { Agenda, DayTimeline, MonthCalendar, OPEN_ROW, paidHours, RosterGrid, shiftSurface, shiftTimes, type ScheduleViewProps } from "@/components/schedule-views";
import { useMoney } from "@/lib/currency";
import { useToast } from "@/lib/toast";
import { downloadCsv } from "@/lib/csv";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n-provider";

const VIEWS: Array<{ value: ScheduleView; label: string }> = [
  { value: "day", label: "schedule.viewDayTab" },
  { value: "week", label: "schedule.viewWeek" },
  { value: "2weeks", label: "schedule.view2weeks" },
  { value: "month", label: "schedule.viewMonth" },
];

interface MenuState {
  x: number;
  y: number;
  kind: "shift" | "cell" | "tools";
  shift?: Shift;
  day: string;
  employeeId?: string;
}

export default function SchedulePage() {
  const { company, employee, isManager } = useAuth();
  const toast = useToast();
  const { t } = useI18n();
  const money = useMoney();
  const params = useSearchParams();
  const tz = company?.timezone || "America/Los_Angeles";
  const today = todayIn(tz);
  const weekStartsOn = Number(company?.week_start ?? "1");

  const [anchor, setAnchor] = useState(() => {
    const value = params.get("date") || params.get("week") || "";
    return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) ? value : today;
  });
  const [view, setView] = useState<ScheduleView>(() => VIEWS.find((item) => item.value === params.get("view"))?.value || "week");
  const { start: rangeStart, end: rangeEnd, days } = useMemo(() => scheduleRange(anchor, view, weekStartsOn), [anchor, view, weekStartsOn]);

  const [shifts, setShifts] = useState<Shift[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [positions, setPositions] = useState<Position[]>([]);
  const [locations, setLocations] = useState<Location[]>([]);
  const [locationFilter, setLocationFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadedRange, setLoadedRange] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [modalOpen, setModalOpen] = useState(() => isManager && params.get("new") === "1");
  const [selected, setSelected] = useState<Shift | null>(null);
  const [draft, setDraft] = useState<{ date: string; employee?: Employee }>({ date: params.get("new") === "1" ? today : anchor });
  const [copyOpen, setCopyOpen] = useState(false);
  const [copyTarget, setCopyTarget] = useState("");
  const [publishOpen, setPublishOpen] = useState(false);
  const [autoFillOpen, setAutoFillOpen] = useState(false);
  const [clipboard, setClipboard] = useState<Shift | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuOpenerRef = useRef<HTMLElement | null>(null);
  const loadId = useRef(0);

  useEffect(() => {
    window.history.replaceState({}, "", `/schedule?view=${view}&date=${anchor}`);
  }, [view, anchor]);

  const load = useCallback(async () => {
    if (!company) return;
    const id = ++loadId.current;
    // shortcut: one query loads every shift in range. If ranges routinely exceed ~5k shifts, summarise days server-side.
    try {
      const [rows, emps, depts, pos] = await Promise.all([
        getShiftsBetween(toUtcIso(rangeStart, "00:00", tz), toUtcIso(rangeEnd, "00:00", tz)),
        isManager ? getEmployees() : Promise.resolve([]),
        getDepartments(),
        getPositions(),
      ]);
      if (id !== loadId.current) return; // a newer date range was requested meanwhile
      setShifts(rows);
      setEmployees(emps);
      setDepartments(depts);
      setPositions(pos);
      setLoadedRange(rangeStart + rangeEnd);
      setError("");
    } catch (err) {
      if (id === loadId.current) setError(errorMessage(err));
    } finally {
      if (id === loadId.current) setLoading(false);
    }
  }, [company, rangeStart, rangeEnd, tz, isManager]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!isManager) return;
    getLocations().then(setLocations).catch(() => {});
  }, [isManager]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsub = pb.collection("shifts").subscribe("*", () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { void load(); }, 600);
    }).catch(() => {});
    return () => {
      if (timer) clearTimeout(timer);
      unsub.then((fn) => { if (typeof fn === "function") fn(); }).catch(() => {});
    };
  }, [load]);

  const visibleShifts = useMemo(
    () => (locationFilter ? shifts.filter((s) => s.location === locationFilter) : shifts),
    [shifts, locationFilter],
  );
  const team = useMemo(
    () => (locationFilter ? employees.filter((e) => !e.location || e.location === locationFilter) : employees),
    [employees, locationFilter],
  );
  const byDay = useMemo(() => {
    const grouped = new Map<string, Shift[]>();
    for (const shift of visibleShifts) {
      const day = dateInTz(shift.starts_at, tz);
      grouped.set(day, [...(grouped.get(day) || []), shift]);
    }
    return grouped;
  }, [visibleShifts, tz]);

  const assigned = visibleShifts.filter((s) => s.employee);
  const openShifts = visibleShifts.filter((s) => !s.employee);
  const publishPreview = visibleShifts.filter((s) => s.status === "draft");
  const rangeHours = assigned.reduce((sum, s) => sum + paidHours(s), 0);
  const scheduledCost = assigned
    .filter((s) => s.expand?.employee?.pay_type !== "salary")
    .reduce((sum, s) => sum + paidHours(s) * (s.expand?.employee?.pay_rate || 0), 0);
  // The budget is weekly, so it only means something for whole weeks.
  const rangeBudget = view === "day" ? 0 : (company?.weekly_labor_budget || 0) * (days.length / 7);
  const overBudget = scheduledCost > rangeBudget;
  const weekStarts = view === "day" ? [] : days.filter((_, index) => index % 7 === 0);

  async function autoFill() {
    setAutoFillOpen(false);
    setBusy(true);
    try {
      let filled = 0;
      let unfilled = 0;
      for (const week of weekStarts) {
        const result = await pb.send<{ assigned: number; unfilled: unknown[] }>("/api/openroster/schedule/auto", {
          method: "POST",
          body: { week_start: week, location: locationFilter || undefined, offsets: tzOffsets(week, tz) },
        });
        filled += result.assigned;
        unfilled += result.unfilled.length;
      }
      toast(
        unfilled ? `Filled ${filled} shifts. ${unfilled} still need a person.` : `Filled ${filled} open shifts.`,
        unfilled ? "info" : "success",
      );
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      await load();
      setBusy(false);
    }
  }

  const publishDrafts = async () => {
    setPublishOpen(false);
    setBusy(true);
    try {
      await Promise.all(
        publishPreview.map((shift) => pb.collection("shifts").update(shift.id, { status: "published" })),
      );
      await load();
      toast(`Published ${publishPreview.length} draft shift${publishPreview.length === 1 ? "" : "s"} to the team.`);
    } catch (err) {
      toast(errorMessage(err), "error");
      await load();
    } finally {
      setBusy(false);
    }
  };

  async function offerSwap() {
    if (!selected) return
    try {
      await pb.send("/api/openroster/swaps", { method: "POST", body: { shift: selected.id } })
      toast("Shift offered for swap. A manager will see it in Swaps.")
      setModalOpen(false)
      await load()
    } catch (err) {
      toast(errorMessage(err), "error")
    }
  }

  async function applyTemplates() {
    setBusy(true);
    try {
      let created = 0;
      let skipped = 0;
      for (const week of weekStarts) {
        const result = await pb.send<{ created: number; skipped: unknown[] }>("/api/openroster/shift_templates/apply", {
          method: "POST",
          body: { week_start: week, offsets: tzOffsets(week, tz) },
        });
        created += result.created;
        skipped += result.skipped.length;
      }
      toast(
        created ? `Generated ${created} draft shifts from templates${skipped ? `; skipped ${skipped}` : ""}.` : "No new template shifts were generated.",
        created && !skipped ? "success" : "info",
      );
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      await load();
      setBusy(false);
    }
  }

  async function copyWeek() {
    setBusy(true);
    try {
      if (!copyTarget) throw new Error("Choose a target week.");
      const target = weekStart(copyTarget, weekStartsOn);
      const result = await pb.send<{ created: number }>("/api/openroster/schedule/copy", {
        method: "POST",
        body: { from_week: rangeStart, to_week: target, from_offsets: tzOffsets(rangeStart, tz), to_offsets: tzOffsets(target, tz) },
      });
      setCopyOpen(false);
      setAnchor(target);
      toast(`Copied ${result.created} shifts into ${monthDay(target)}. New shifts are drafts.`);
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setBusy(false);
    }
  }

  async function claimShift() {
    if (!selected) return
    try {
      await pb.send("/api/openroster/shifts/claim", { method: "POST", body: { shift: selected.id } })
      toast("Shift claimed. It is now on your schedule.")
      setModalOpen(false)
      await load()
    } catch (err) {
      toast(errorMessage(err), "error")
    }
  }

  function openShift(shift: Shift) {
    setSelected(shift);
    setModalOpen(true);
  }

  function openNew(date: string, employeeId?: string) {
    setSelected(null);
    setDraft({ date, employee: employees.find((row) => row.id === employeeId) });
    setModalOpen(true);
  }

  function step(direction: number) {
    if (view === "month") setAnchor(addMonthsStr(`${anchor.slice(0, 7)}-01`, direction));
    else setAnchor(addDaysStr(anchor, direction * days.length));
  }

  function openMenu(event: ReactMouseEvent | ReactKeyboardEvent, target: Omit<MenuState, "x" | "y" | "kind">, kind?: MenuState["kind"]) {
    if (!isManager) return;
    event.preventDefault();
    event.stopPropagation();
    const opener = event.currentTarget as HTMLElement;
    const rect = opener.getBoundingClientRect();
    menuOpenerRef.current = opener;
    const atPointer = kind !== "tools" && "clientX" in event && event.clientX > 0;
    const x = atPointer ? event.clientX : rect.left;
    const y = atPointer ? event.clientY : rect.bottom + 4;
    setMenu({
      ...target,
      kind: kind || (target.shift ? "shift" : "cell"),
      x: Math.max(8, Math.min(x, window.innerWidth - 240)),
      y: Math.max(8, Math.min(y, window.innerHeight - 260)),
    });
  }

  // Rebuilds the times from the wall clock so a move or copy across a clock change keeps its hours.
  function placeOn(source: Shift, date: string) {
    const startTime = timeInTz(source.starts_at, tz);
    const endTime = timeInTz(source.ends_at, tz);
    const endDate = endTime <= startTime ? addDaysStr(date, 1) : date;
    return {
      starts_at: toUtcIso(date, startTime, tz),
      ends_at: toUtcIso(endDate, endTime, tz),
      local_date: `${date} 00:00:00.000Z`,
      local_start: startTime,
      local_end: endTime,
    };
  }

  function copyOf(source: Shift, date: string) {
    return {
      ...placeOn(source, date),
      company: company?.id,
      location: source.location || undefined,
      department: source.department || undefined,
      position: source.position || undefined,
      employee: source.employee || "",
      break_minutes: source.break_minutes || 0,
      status: "draft",
      notes: source.notes || undefined,
      source: "manual",
    };
  }

  async function createCopies(source: Shift, dates: string[]) {
    setMenu(null);
    setBusy(true);
    const results = await Promise.allSettled(dates.map((date) => pb.collection("shifts").create(copyOf(source, date), { requestKey: null })));
    const failed = results.filter((result) => result.status === "rejected");
    await load();
    setBusy(false);
    if (failed.length) {
      toast(t("schedule.someFailed", { ok: dates.length - failed.length, failed: failed.length, reason: errorMessage(failed[0].reason) }), "error");
    } else {
      toast(t("schedule.createdCopies", { count: dates.length }));
    }
  }

  async function moveShift(shiftId: string, day: string, employeeId?: string) {
    const shift = shifts.find((row) => row.id === shiftId);
    if (!isManager || !shift) return;
    const sameDay = dateInTz(shift.starts_at, tz) === day;
    const newPerson = employeeId !== undefined && employeeId !== (shift.employee || OPEN_ROW);
    if (sameDay && !newPerson) return;
    setBusy(true);
    try {
      await pb.collection("shifts").update(shift.id, {
        ...(sameDay ? {} : placeOn(shift, day)),
        ...(newPerson ? { employee: employeeId } : {}),
      });
      const name = employees.find((row) => row.id === employeeId);
      toast(
        !newPerson ? t("schedule.movedToast", { day: monthDay(day) })
          : name ? t("schedule.movedTo", { name: fullName(name), day: monthDay(day) })
            : t("schedule.movedUnassigned"),
      );
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      await load();
      setBusy(false);
    }
  }

  async function restoreShift(source: Shift) {
    try {
      await pb.collection("shifts").create({ ...copyOf(source, dateInTz(source.starts_at, tz)), status: source.status, source: source.source });
      toast(t("schedule.undoRestored"));
    } catch (err) {
      toast(errorMessage(err), "error");
    }
    await load();
  }

  async function deleteShift(shift: Shift) {
    setMenu(null);
    setBusy(true);
    try {
      await pb.collection("shifts").delete(shift.id);
      await load();
      toast(t("schedule.deletedToast"), "info", { label: t("schedule.undo"), run: () => void restoreShift(shift) });
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setBusy(false);
    }
  }

  function exportCsv() {
    downloadCsv(`schedule-${rangeStart}.csv`, visibleShifts.map((shift) => ({
      date: dateInTz(shift.starts_at, tz),
      start: formatTime(shift.starts_at, tz),
      end: formatTime(shift.ends_at, tz),
      employee: shift.expand?.employee ? fullName(shift.expand.employee) : "OPEN",
      position: shift.expand?.position?.name || "",
      location: shift.expand?.location?.name || "",
      status: shift.status,
      source: shift.source || "",
    })));
  }

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        close();
        menuOpenerRef.current?.focus();
      }
    };
    requestAnimationFrame(() => {
      const first = menuRef.current?.querySelector<HTMLElement>("[role=menuitem]:not([disabled])");
      first?.focus();
    });
    window.addEventListener("click", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", escape);
    };
  }, [menu]);

  function menuKeyDown(event: ReactKeyboardEvent) {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>("[role=menuitem]:not([disabled])") || []);
    if (!items.length) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      items[(index + 1) % items.length].focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      items[(index - 1 + items.length) % items.length].focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setMenu(null);
      menuOpenerRef.current?.focus();
    }
  }

  const last = addDaysStr(rangeEnd, -1);
  const rangeLabel =
    view === "day" ? `${longDate(anchor)}, ${anchor.slice(0, 4)}`
      : view === "month" ? monthYear(anchor)
        : `${monthDay(rangeStart)} – ${monthDay(last)}, ${last.slice(0, 4)}`;
  const legend = [
    { label: t("schedule.statusPublished"), shift: { employee: "x", status: "published" } },
    { label: t("schedule.statusDraft"), shift: { employee: "x", status: "draft" } },
    { label: t("schedule.openShift"), shift: { status: "published" } },
  ] as Array<{ label: string; shift: Shift }>;
  const pick = (action: () => void) => () => { setMenu(null); action(); };

  if (loading) return <Spinner label="Loading schedule…" />;

  const viewProps: ScheduleViewProps = {
    days,
    byDay,
    tz,
    today,
    canManage: isManager,
    onOpen: openShift,
    onAdd: openNew,
    onMove: (id, day, employeeId) => void moveShift(id, day, employeeId),
    onMenu: openMenu,
    onOpenDay: (day) => { setAnchor(day); setView("day"); },
  };

  return (
    <div className="fade-in">
      <PageHeader
        title="Schedule"
        actions={
          isManager ? (
            <>
              <Button
                variant="outline"
                aria-haspopup="menu"
                aria-expanded={menu?.kind === "tools"}
                aria-label={t("schedule.moreActions")}
                onClick={(event) => openMenu(event, { day: anchor }, "tools")}
              >
                <MoreHorizontal className="size-4" /> {t("schedule.more")}
              </Button>
              <Button variant="outline" onClick={() => setPublishOpen(true)} disabled={!publishPreview.length || busy}>
                <Send className="size-4" /> {t("schedule.publish")}{publishPreview.length ? ` ${publishPreview.length}` : ""}
              </Button>
              <Button onClick={() => openNew(view === "day" || days.includes(anchor) && !days.includes(today) ? anchor : today)}>
                <Plus className="size-4" /> {t("schedule.addShift")}
              </Button>
            </>
          ) : undefined
        }
      />

      {error && <div className="mb-4"><ErrorNote>{error}</ErrorNote></div>}

      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-3">
        <div className="flex items-center gap-1.5">
          <Button variant="outline" size="icon" onClick={() => step(-1)} aria-label={t("schedule.previous")}>
            <ChevronLeft className="size-4" />
          </Button>
          <Button variant="outline" size="icon" className="w-auto px-3 text-sm" onClick={() => setAnchor(today)}>{t("schedule.today")}</Button>
          <Button variant="outline" size="icon" onClick={() => step(1)} aria-label={t("schedule.next")}>
            <ChevronRight className="size-4" />
          </Button>
        </div>
        <h2 data-testid="range-label" aria-live="polite" className="text-lg font-semibold tracking-tight">{rangeLabel}</h2>
        <div className="flex w-full flex-wrap items-center gap-3 sm:ml-auto sm:w-auto">
          {isManager && locations.length > 1 && (
            <Select
              aria-label={t("schedule.locationFilter")}
              value={locationFilter}
              onChange={(e) => setLocationFilter(e.target.value)}
              className="h-9 w-full sm:w-48"
            >
              <option value="">{t("schedule.allLocations")}</option>
              {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </Select>
          )}
          <div
            role="tablist"
            aria-label={t("schedule.rangeLabel")}
            onKeyDown={(event) => {
              const move = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
              if (!move) return;
              event.preventDefault();
              const next = (VIEWS.findIndex((item) => item.value === view) + move + VIEWS.length) % VIEWS.length;
              setView(VIEWS[next].value);
              event.currentTarget.querySelectorAll<HTMLElement>("[role=tab]")[next]?.focus();
            }}
            className="flex w-full rounded-lg border border-line-strong bg-[#eeeae0] p-0.5 sm:w-auto"
          >
            {VIEWS.map((item) => (
              <button
                key={item.value}
                type="button"
                role="tab"
                data-testid={`schedule-view-${item.value}`}
                aria-selected={view === item.value}
                tabIndex={view === item.value ? 0 : -1}
                onClick={() => setView(item.value)}
                className={cn(
                  "h-8 flex-1 whitespace-nowrap rounded-md px-3 text-sm font-medium transition sm:flex-none",
                  view === item.value ? "bg-raised text-ink shadow-[0_1px_2px_rgba(23,23,18,0.18)]" : "text-[#5c574b] hover:text-ink",
                )}
              >
                {t(item.label)}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-sm text-muted">
        <span className="tabular"><strong className="font-semibold text-ink">{visibleShifts.length}</strong> shift{visibleShifts.length === 1 ? "" : "s"}</span>
        <span className="tabular"><strong className="font-semibold text-ink">{hours(Math.round(rangeHours * 10) / 10)}</strong> assigned</span>
        {openShifts.length > 0 && <span className="font-medium tabular text-accent-deep">{t("schedule.openCount", { count: openShifts.length })}</span>}
        {isManager && rangeBudget > 0 && (
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 sm:ml-auto">
            <span>{t("schedule.budget")}</span>
            <span aria-hidden className="h-1.5 w-24 overflow-hidden rounded-full bg-[#ddd7c8]">
              <span className={cn("block h-full rounded-full", overBudget ? "bg-danger" : "bg-sage")} style={{ width: `${Math.min(100, (scheduledCost / rangeBudget) * 100)}%` }} />
            </span>
            <span className="tabular text-ink">{t("schedule.ofBudget", { cost: money(scheduledCost), budget: money(rangeBudget) })}</span>
            <span className={cn("font-medium tabular", overBudget ? "text-danger" : "text-sage")}>
              {overBudget
                ? t("schedule.overBudget", { amount: money(scheduledCost - rangeBudget) })
                : t("schedule.budgetLeft", { amount: money(rangeBudget - scheduledCost) })}
            </span>
          </span>
        )}
      </div>

      {!visibleShifts.length && loadedRange === rangeStart + rangeEnd && (
        <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-[#eeeae0] px-4 py-3 text-sm">
          <p>
            <span className="font-medium">{t("schedule.emptyTitle")}.</span>{" "}
            <span className="text-[#5c574b]">{t(isManager ? "schedule.emptyHint" : "schedule.emptyStaff")}</span>
          </p>
          {isManager && weekStarts.length > 0 && (
            <Button variant="outline" size="sm" className="sm:ml-auto" onClick={applyTemplates} loading={busy}>
              <CalendarClock className="size-3.5" /> {t("schedule.applyTemplates")}
            </Button>
          )}
        </div>
      )}

      <div aria-busy={loadedRange !== rangeStart + rangeEnd} className={cn("transition-opacity", loadedRange !== rangeStart + rangeEnd && "opacity-60")}>
        {view === "month" ? (
          <MonthCalendar {...viewProps} month={anchor.slice(0, 7)} selected={anchor} onSelect={setAnchor} />
        ) : (
          <>
            <div className="hidden lg:block">
              {view === "day"
                ? <DayTimeline {...viewProps} day={anchor} employees={team} meId={employee?.id} />
                : <RosterGrid {...viewProps} employees={team} meId={employee?.id} />}
            </div>
            <div className="lg:hidden"><Agenda {...viewProps} /></div>
          </>
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted">
        {departments.map((d) => (
          <span key={d.id} className="inline-flex items-center gap-1.5">
            <span data-department-dot className="size-2 rounded-full" style={{ backgroundColor: d.color || "#C4552D" }} />
            {d.name}
          </span>
        ))}
        <span className="hidden items-center gap-4 border-l border-line-strong pl-4 lg:inline-flex">
          {legend.map((item) => (
            <span key={item.label} className="inline-flex items-center gap-1.5">
              <span className="h-3 w-5 rounded-sm border" style={shiftSurface(item.shift, "#6f6a5d")} /> {item.label}
            </span>
          ))}
        </span>
        {isManager && <span className="hidden lg:ml-auto lg:inline">{t("schedule.actionsHint")}</span>}
      </div>

      {menu && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={t(menu.kind === "tools" ? "schedule.moreActions" : "schedule.shiftActions")}
          tabIndex={-1}
          className="fixed z-50 w-56 overflow-hidden rounded-xl border border-line bg-surface py-1 shadow-xl"
          style={{ left: menu.x, top: menu.y }}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={menuKeyDown}
        >
          {menu.kind === "tools" ? (
            <>
              {weekStarts.length > 0 && (
                <>
                  <MenuItem icon={<Sparkles className="size-3.5" />} onClick={pick(() => setAutoFillOpen(true))} disabled={!openShifts.length || busy}>
                    {t("schedule.autofill")}
                  </MenuItem>
                  <MenuItem icon={<CalendarClock className="size-3.5" />} onClick={pick(() => void applyTemplates())} disabled={busy}>
                    {t("schedule.applyTemplates")}
                  </MenuItem>
                </>
              )}
              {view === "week" && (
                <MenuItem icon={<Copy className="size-3.5" />} onClick={pick(() => { setCopyTarget(addDaysStr(rangeStart, 7)); setCopyOpen(true); })} disabled={!shifts.length || busy}>
                  {t("schedule.copyWeek")}
                </MenuItem>
              )}
              <MenuItem icon={<Download className="size-3.5" />} onClick={pick(exportCsv)} disabled={!visibleShifts.length}>
                {t("schedule.export")}
              </MenuItem>
            </>
          ) : (
            <>
              {menu.shift ? (
                <MenuItem icon={<Copy className="size-3.5" />} onClick={pick(() => { setClipboard(menu.shift!); toast(t("schedule.copiedToast")); })}>
                  {t("schedule.copyShift")}
                </MenuItem>
              ) : (
                <MenuItem icon={<Plus className="size-3.5" />} onClick={pick(() => openNew(menu.day, menu.employeeId))}>
                  {t("schedule.addShift")}
                </MenuItem>
              )}
              <MenuItem
                icon={<ClipboardPaste className="size-3.5" />}
                disabled={!clipboard || busy}
                onClick={() => clipboard && void createCopies({ ...clipboard, employee: menu.employeeId ?? clipboard.employee }, [menu.day])}
              >
                {t("schedule.pasteHere")}
              </MenuItem>
              {menu.shift && (
                <>
                  <div className="my-1 border-t border-line" />
                  {[1, 4].map((weeks) => (
                    <MenuItem
                      key={weeks}
                      icon={<Repeat className="size-3.5" />}
                      disabled={busy}
                      onClick={() => void createCopies(menu.shift!, Array.from({ length: weeks }, (_, index) => addDaysStr(menu.day, (index + 1) * 7)))}
                    >
                      {t(weeks === 1 ? "schedule.repeatNext" : "schedule.repeatNext4")}
                    </MenuItem>
                  ))}
                  <div className="my-1 border-t border-line" />
                  <MenuItem icon={<Trash2 className="size-3.5" />} onClick={() => void deleteShift(menu.shift!)} danger disabled={busy}>
                    {t("schedule.delete")}
                  </MenuItem>
                </>
              )}
            </>
          )}
        </div>
      )}

      <Modal
        open={autoFillOpen}
        onClose={() => setAutoFillOpen(false)}
        title={t("schedule.autofillConfirmTitle")}
        description={t("schedule.autofillConfirmDesc")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setAutoFillOpen(false)}>{t("schedule.cancel")}</Button>
            <Button onClick={() => void autoFill()} loading={busy}>
              {t("schedule.autofillNow", { count: openShifts.length })}
            </Button>
          </>
        }
      >
        <div className="space-y-2">
          {openShifts.slice(0, 5).map((shift) => (
            <div key={shift.id} className="flex items-center justify-between rounded-lg bg-[#f7f4ec] px-3 py-2 text-xs">
              <span>{monthDay(dateInTz(shift.starts_at, tz))} · {shiftTimes(shift, tz)}</span>
              <span className="text-muted">{shift.expand?.position?.name || shift.expand?.department?.name || t("schedule.openShift")}</span>
            </div>
          ))}
          {openShifts.length > 5 && <p className="text-[11px] text-muted">{t("schedule.andMore", { count: openShifts.length - 5 })}</p>}
          <p className="pt-1 text-[11px] leading-relaxed text-muted">{t("schedule.autofillHint")}</p>
        </div>
      </Modal>

      <Modal
        open={publishOpen}
        onClose={() => setPublishOpen(false)}
        title={t("schedule.publishConfirmTitle")}
        description={t("schedule.publishConfirmDesc")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setPublishOpen(false)}>{t("schedule.cancel")}</Button>
            <Button onClick={publishDrafts} loading={busy}>{t("schedule.publishNow", { count: publishPreview.length })}</Button>
          </>
        }
      >
        <div className="space-y-2">
          {publishPreview.slice(0, 6).map((shift) => (
            <div key={shift.id} className="flex items-center justify-between rounded-lg bg-[#f7f4ec] px-3 py-2 text-xs">
              <span className="truncate">{monthDay(dateInTz(shift.starts_at, tz))} · {shiftTimes(shift, tz)}</span>
              <span className="truncate pl-2 text-muted">{shift.expand?.employee ? fullName(shift.expand.employee) : t("schedule.openShift")}</span>
            </div>
          ))}
          {publishPreview.length > 6 && (
            <p className="text-[11px] text-muted">{t("schedule.andMore", { count: publishPreview.length - 6 })}</p>
          )}
        </div>
      </Modal>

      <Modal
        open={copyOpen}
        onClose={() => setCopyOpen(false)}
        title="Copy week"
        description={`Copy ${monthDay(rangeStart)} – ${monthDay(addDaysStr(rangeStart, 6))} into an empty week. New shifts are drafts.`}
        footer={<><Button variant="ghost" onClick={() => setCopyOpen(false)}>Cancel</Button><Button onClick={copyWeek} loading={busy}>Copy week</Button></>}
      >
        <div>
          <Label>Target week (pick any day)</Label>
          <Input type="date" value={copyTarget} onChange={(e) => setCopyTarget(e.target.value)} />
          <p className="mt-2 text-[11px] text-muted">The target week must have no shifts. The copied shifts are drafts so you can review them first.</p>
        </div>
      </Modal>

      <ShiftModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        shift={selected}
        defaultDate={draft.date}
        defaultEmployee={draft.employee}
        tz={tz}
        canEdit={isManager}
        canClaim={!isManager && !!selected && !selected.employee && selected.status === "published"}
        onClaim={claimShift}
        canOfferSwap={!isManager && !!selected && selected.employee === employee?.id && selected.status === "published"}
        onOfferSwap={offerSwap}
        employees={employees}
        locations={locations}
        departments={departments}
        positions={positions}
        onSaved={load}
      />
    </div>
  );
}

function MenuItem({
  icon,
  children,
  onClick,
  disabled,
  danger,
}: {
  icon: ReactNode;
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition",
        disabled ? "cursor-not-allowed text-muted/50" : danger ? "text-danger hover:bg-[#f9eeec]" : "text-ink hover:bg-[#f2eee3]",
      )}
    >
      {icon}
      {children}
    </button>
  );
}
