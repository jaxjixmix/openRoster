"use client";

import { useState, type CSSProperties, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { MoreHorizontal, Plus } from "lucide-react";
import type { Employee, Shift } from "@/lib/types";
import { dateInTz, durationHours, formatInTimeZone, minutesFromMidnight, monthDay, toDate, weekdayShort } from "@/lib/dates";
import { fullName, hours } from "@/lib/format";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n-provider";
import { Avatar } from "@/components/ui";
import { ShiftRow, shiftColor } from "@/components/shift-row";

// Row id for shifts nobody is assigned to. `undefined` as a drop target means "keep the person".
export const OPEN_ROW = "";

export interface ScheduleViewProps {
  days: string[];
  byDay: Map<string, Shift[]>;
  tz: string;
  today: string;
  canManage: boolean;
  onOpen: (shift: Shift) => void;
  onAdd: (day: string, employeeId?: string) => void;
  onMove: (shiftId: string, day: string, employeeId?: string) => void;
  onMenu: (event: MouseEvent | KeyboardEvent, target: { shift?: Shift; day: string; employeeId?: string }) => void;
  onOpenDay: (day: string) => void;
}

export function paidHours(shift: Shift): number {
  return Math.max(0, durationHours(shift.starts_at, shift.ends_at) - (shift.break_minutes || 0) / 60);
}

function assignedHours(shifts: Shift[]): number {
  return shifts.reduce((sum, shift) => (shift.employee ? sum + paidHours(shift) : sum), 0);
}

function shortTime(iso: string, tz: string): string {
  const [clock, half] = formatInTimeZone(toDate(iso), tz, "h:mm a").split(" ");
  return clock.replace(":00", "") + half[0].toLowerCase();
}

export function shiftTimes(shift: Shift, tz: string): string {
  return `${shortTime(shift.starts_at, tz)}–${shortTime(shift.ends_at, tz)}`;
}

function roleName(shift: Shift, fallback: string): string {
  return shift.expand?.position?.name || shift.expand?.department?.name || fallback;
}

function useShiftSummary(tz: string) {
  const { t } = useI18n();
  return (shift: Shift) =>
    [
      shift.employee ? fullName(shift.expand?.employee) : t("schedule.openShift"),
      roleName(shift, ""),
      monthDay(dateInTz(shift.starts_at, tz)),
      shiftTimes(shift, tz),
      dateInTz(shift.starts_at, tz) !== dateInTz(shift.ends_at, tz) ? t("schedule.nextDay") : "",
      t(shift.status === "draft" ? "schedule.statusDraft" : "schedule.statusPublished"),
    ].filter(Boolean).join(", ");
}

// Assigned shifts are filled, open ones are hollow with an accent outline, drafts are dashed.
// Shape carries the state because a department may use the accent colour too.
export function shiftSurface(shift: Shift, color = shiftColor(shift)): CSSProperties {
  const open = !shift.employee;
  const draft = shift.status === "draft";
  return {
    backgroundColor: open || draft ? "var(--color-raised)" : `color-mix(in srgb, ${color} 14%, white)`,
    borderColor: open ? "var(--color-accent)" : `color-mix(in srgb, ${color} ${draft ? 60 : 28}%, white)`,
    borderStyle: draft ? "dashed" : "solid",
  };
}

function DepartmentDot({ shift }: { shift: Shift }) {
  return <span data-shift-dot aria-hidden className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: shiftColor(shift) }} />;
}

function shiftHandlers(shift: Shift, props: ScheduleViewProps) {
  const day = dateInTz(shift.starts_at, props.tz);
  return {
    onClick: () => props.onOpen(shift),
    onContextMenu: (event: MouseEvent) => props.onMenu(event, { shift, day, employeeId: shift.employee || OPEN_ROW }),
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        props.onMenu(event, { shift, day, employeeId: shift.employee || OPEN_ROW });
      }
    },
  };
}

function dragProps(shift: Shift, enabled: boolean) {
  return {
    "data-shift-id": shift.id,
    draggable: enabled,
    onDragStart: (event: DragEvent) => {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", shift.id);
    },
  };
}

function dropProps(props: ScheduleViewProps, day: string, employeeId?: string) {
  if (!props.canManage) return {};
  return {
    onContextMenu: (event: MouseEvent) => props.onMenu(event, { day, employeeId }),
    onDragOver: (event: DragEvent<HTMLElement>) => {
      event.preventDefault();
      event.currentTarget.dataset.dragOver = "true";
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      delete event.currentTarget.dataset.dragOver;
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      event.preventDefault();
      delete event.currentTarget.dataset.dragOver;
      const id = event.dataTransfer.getData("text/plain");
      if (id) props.onMove(id, day, employeeId);
    },
  };
}

function AddButton({ label, onClick, className }: { label: string; onClick: () => void; className?: string }) {
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn(
        "flex items-center justify-center rounded-md text-muted opacity-0 transition hover:bg-[#eeeae0] hover:text-ink focus-visible:opacity-100 group-hover/cell:opacity-100 [@media(hover:none)]:opacity-50",
        className,
      )}
    >
      <Plus className="size-3.5" aria-hidden />
    </button>
  );
}

function ShiftChip({ shift, dense, props }: { shift: Shift; dense: boolean; props: ScheduleViewProps }) {
  const { t } = useI18n();
  const summary = useShiftSummary(props.tz);
  const handlers = shiftHandlers(shift, props);
  return (
    <div
      {...dragProps(shift, props.canManage)}
      className={cn("group/shift relative rounded-md border transition hover:shadow-[0_2px_6px_-2px_rgba(23,23,18,0.35)]", props.canManage && "cursor-grab active:cursor-grabbing")}
      style={shiftSurface(shift)}
    >
      <button
        type="button"
        {...handlers}
        aria-label={summary(shift)}
        title={dense ? summary(shift) : undefined}
        className={cn("block w-full rounded-md text-left", dense ? "px-1 py-1" : "px-2 py-1.5")}
      >
        <span className={cn("block font-medium leading-tight text-ink tabular", dense ? "text-[11px] tracking-tight" : "text-xs")}>
          {shiftTimes(shift, props.tz)}
        </span>
        {dense ? (
          <span className="mt-1 flex items-center gap-1"><DepartmentDot shift={shift} /></span>
        ) : (
          <span className="mt-0.5 flex items-center gap-1.5 text-[11px] leading-tight text-[#5c574b]">
            <DepartmentDot shift={shift} />
            <span className="truncate">{roleName(shift, "Shift")}</span>
            {shift.status === "draft" && <span className="ml-auto shrink-0 font-medium text-[#82621c]">{t("schedule.statusDraft")}</span>}
          </span>
        )}
      </button>
      {props.canManage && !dense && (
        <button
          type="button"
          tabIndex={-1}
          aria-label={t("schedule.shiftActions")}
          aria-haspopup="menu"
          onClick={handlers.onContextMenu}
          className="absolute right-0.5 top-0.5 rounded bg-raised/90 p-1 text-muted opacity-0 transition hover:text-ink focus-visible:opacity-100 group-hover/shift:opacity-100"
        >
          <MoreHorizontal className="size-3.5" aria-hidden />
        </button>
      )}
    </div>
  );
}

interface Row {
  id: string;
  person?: Employee;
}

// Everyone who can work, plus anyone holding a shift in view (staff only load shifts, not the team list).
function buildRows(employees: Employee[], shifts: Shift[], canManage: boolean, meId?: string): Row[] {
  const people = new Map(employees.filter((person) => person.status === "active").map((person) => [person.id, person]));
  for (const shift of shifts) {
    if (shift.employee && shift.expand?.employee && !people.has(shift.employee)) people.set(shift.employee, shift.expand.employee);
  }
  const rows: Row[] = Array.from(people, ([id, person]) => ({ id, person }));
  if (!canManage) rows.sort((a, b) => Number(b.id === meId) - Number(a.id === meId) || fullName(a.person).localeCompare(fullName(b.person)));
  return canManage || shifts.some((shift) => !shift.employee) ? [{ id: OPEN_ROW }, ...rows] : rows;
}

function RowHeader({ row, shifts, weeks, compact }: { row: Row; shifts: Shift[]; weeks: number; compact: boolean }) {
  const { t } = useI18n();
  const total = shifts.reduce((sum, shift) => sum + paidHours(shift), 0);
  if (!row.person) {
    return (
      <>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs font-semibold text-accent-deep">{t("schedule.openShifts")}</span>
          <span className="block truncate text-[11px] text-muted">{shifts.length ? t("schedule.needsPerson") : "0"}</span>
        </span>
        <span className="text-xs font-medium tabular text-accent-deep">{shifts.length || ""}</span>
      </>
    );
  }
  const cap = (row.person.max_weekly_hours || 40) * weeks;
  return (
    <>
      {!compact && <Avatar name={fullName(row.person)} id={row.id} size="xs" />}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs font-medium text-ink">{fullName(row.person)}</span>
        <span className="block truncate text-[11px] text-muted">{row.person.expand?.position?.name || ""}</span>
      </span>
      <span
        className={cn("shrink-0 text-right text-[11px] tabular", total > cap ? "font-semibold text-danger" : "text-muted")}
        title={weeks ? `${hours(total)} of ${hours(cap)}` : undefined}
      >
        {total ? `${Math.round(total * 10) / 10}h` : "–"}
      </span>
    </>
  );
}

function DayHeading({ day, props, compact }: { day: string; props: ScheduleViewProps; compact: boolean }) {
  const { t } = useI18n();
  const shifts = props.byDay.get(day) || [];
  const on = new Set(shifts.map((shift) => shift.employee).filter(Boolean)).size;
  const open = shifts.filter((shift) => !shift.employee).length;
  const isToday = day === props.today;
  return (
    <button
      type="button"
      onClick={() => props.onOpenDay(day)}
      aria-label={`${weekdayShort(day)} ${monthDay(day)}, ${t("schedule.viewDay")}`}
      className={cn("w-full text-left transition hover:bg-[#eeeae0]", compact ? "px-1.5 py-2" : "px-2.5 py-2")}
    >
      <span className={cn("flex items-center gap-1.5", compact && "flex-col items-start gap-0.5")}>
        <span className="text-xs text-muted">{weekdayShort(day)}</span>
        <span className={cn("text-sm font-semibold leading-5 tabular", isToday && "rounded-full bg-accent px-1.5 text-white")}>{Number(day.slice(8))}</span>
      </span>
      <span className="mt-0.5 flex flex-wrap gap-x-1.5 text-[11px] tabular text-muted">
        {!compact && <span>{t("schedule.peopleOn", { count: on })}</span>}
        {open > 0 && <span className="font-medium text-accent-deep">{t("schedule.openCount", { count: open })}</span>}
      </span>
    </button>
  );
}

/** Week and two-week views: people down the side, days across. */
export function RosterGrid({ employees, meId, ...props }: ScheduleViewProps & { employees: Employee[]; meId?: string }) {
  const { t } = useI18n();
  const dense = props.days.length > 7;
  const shifts = props.days.flatMap((day) => props.byDay.get(day) || []);
  const rows = buildRows(employees, shifts, props.canManage, meId);
  const columns: CSSProperties = {
    gridTemplateColumns: dense
      ? `150px repeat(${props.days.length}, minmax(0, 1fr))`
      : `212px repeat(${props.days.length}, minmax(0, 1fr))`,
  };
  const weekEdge = (index: number) => (dense && index === 7 ? "border-l-line-strong" : "border-l-line");
  return (
    <div data-testid="roster-grid" className="max-h-[78vh] overflow-auto rounded-xl border border-line bg-surface">
      <div className={dense ? "min-w-[1100px]" : "min-w-[980px]"}>
        <div className="sticky top-0 z-20 grid border-b border-line-strong bg-[#f7f4ec]" style={columns}>
          <div className="sticky left-0 z-10 flex items-end bg-[#f7f4ec] px-3 py-2 text-xs text-muted">{t("schedule.team")}</div>
          {props.days.map((day, index) => (
            <div key={day} data-week-start={index % 7 === 0 || undefined} className={cn("border-l", weekEdge(index))}>
              <DayHeading day={day} props={props} compact={dense} />
            </div>
          ))}
        </div>
        {rows.map((row) => {
          const own = shifts.filter((shift) => (shift.employee || OPEN_ROW) === row.id);
          const open = !row.person;
          return (
            <div key={row.id || "open"} data-row={row.id || "open"} className={cn("grid border-b border-line last:border-b-0", open && "border-b-line-strong")} style={columns}>
              <div className={cn("sticky left-0 z-10 flex items-center gap-2 px-3 py-2", open ? "bg-[#fbf1ea]" : "bg-surface")}>
                <RowHeader row={row} shifts={own} weeks={props.days.length / 7} compact={dense} />
              </div>
              {props.days.map((day, index) => {
                const cell = own.filter((shift) => dateInTz(shift.starts_at, props.tz) === day);
                return (
                  <div
                    key={day}
                    data-day-cell={day}
                    {...dropProps(props, day, row.id)}
                    className={cn(
                      "group/cell flex min-h-14 min-w-0 flex-col gap-1 border-l",
                      dense ? "p-0.5" : "p-1",
                      weekEdge(index),
                      open ? "bg-[#fdf8f4]" : day === props.today && "bg-[#fbf6ec]",
                    )}
                  >
                    {cell.map((shift) => <ShiftChip key={shift.id} shift={shift} dense={dense} props={props} />)}
                    {props.canManage && (
                      <AddButton
                        label={`${t("schedule.addShift")}: ${row.person ? fullName(row.person) : t("schedule.openShift")}, ${monthDay(day)}`}
                        onClick={() => props.onAdd(day, row.id)}
                        className={cell.length ? "h-4" : "min-h-0 flex-1"}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}

const MONTH_LIMIT = 4;

/** Month view: a calendar. Phones get a compact grid with the chosen day listed underneath. */
export function MonthCalendar({ month, selected, onSelect, ...props }: ScheduleViewProps & { month: string; selected: string; onSelect: (day: string) => void }) {
  const { t } = useI18n();
  const summary = useShiftSummary(props.tz);
  return (
    <>
      <div className="overflow-hidden rounded-xl border border-line bg-surface">
        <div data-testid="weekday-header" className="grid grid-cols-7 border-b border-line-strong bg-[#f7f4ec]">
          {props.days.slice(0, 7).map((day) => (
            <div key={day} className="px-2 py-2 text-center text-xs text-muted lg:text-left">{weekdayShort(day)}</div>
          ))}
        </div>

        <div data-testid="month-grid" className="hidden grid-cols-7 gap-px bg-line lg:grid">
          {props.days.map((day) => {
            const shifts = props.byDay.get(day) || [];
            const outside = day.slice(0, 7) !== month;
            const shown = shifts.length > MONTH_LIMIT ? shifts.slice(0, MONTH_LIMIT - 1) : shifts;
            const open = shifts.filter((shift) => !shift.employee).length;
            return (
              <div
                key={day}
                data-day-cell={day}
                {...dropProps(props, day)}
                className={cn("group/cell flex min-h-32 min-w-0 flex-col p-1.5", outside ? "bg-[#f4f1e8]" : day === props.today ? "bg-[#fbf6ec]" : "bg-surface")}
              >
                <div className="mb-1 flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => props.onOpenDay(day)}
                    aria-label={`${monthDay(day)}, ${t("schedule.shiftCount", { count: shifts.length })}, ${t("schedule.viewDay")}`}
                    className={cn(
                      "min-w-6 rounded-full px-1.5 text-xs font-semibold leading-6 tabular transition",
                      day === props.today ? "bg-accent text-white hover:bg-accent-deep" : outside ? "text-muted hover:bg-[#e6e1d3]" : "text-ink hover:bg-[#eeeae0]",
                    )}
                  >
                    {Number(day.slice(8))}
                  </button>
                  {open > 0 && <span className="truncate text-[11px] font-medium text-accent-deep">{t("schedule.openCount", { count: open })}</span>}
                  {props.canManage && <AddButton label={`${t("schedule.addShift")}, ${monthDay(day)}`} onClick={() => props.onAdd(day)} className="ml-auto size-6" />}
                </div>
                <div className="space-y-0.5">
                  {shown.map((shift) => (
                    <div key={shift.id} {...dragProps(shift, props.canManage)} className="rounded border" style={shiftSurface(shift)}>
                      <button
                        type="button"
                        {...shiftHandlers(shift, props)}
                        aria-label={summary(shift)}
                        title={summary(shift)}
                        className="flex w-full items-center gap-1 rounded px-1 py-0.5 text-left text-[11px] leading-4"
                      >
                        <DepartmentDot shift={shift} />
                        <span className={cn("truncate font-medium", !shift.employee && "text-accent-deep")}>
                          {shift.employee ? shift.expand?.employee?.first_name || fullName(shift.expand?.employee) : t("schedule.openShift")}
                        </span>
                        <span className="ml-auto shrink-0 text-[#5c574b] tabular">{shortTime(shift.starts_at, props.tz)}</span>
                      </button>
                    </div>
                  ))}
                  {shifts.length > shown.length && (
                    <button
                      type="button"
                      onClick={() => props.onOpenDay(day)}
                      className="w-full rounded px-1 py-0.5 text-left text-[11px] font-medium text-muted transition hover:bg-[#eeeae0] hover:text-ink"
                    >
                      +{shifts.length - shown.length} · {t("schedule.viewDay")}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div className="grid grid-cols-7 gap-px bg-line lg:hidden">
          {props.days.map((day) => {
            const shifts = props.byDay.get(day) || [];
            const active = day === selected;
            return (
              <button
                key={day}
                type="button"
                aria-pressed={active}
                aria-label={`${monthDay(day)}, ${t("schedule.shiftCount", { count: shifts.length })}`}
                onClick={() => onSelect(day)}
                className={cn("flex min-h-13 flex-col items-center gap-1 pt-1.5", day.slice(0, 7) === month ? "bg-surface" : "bg-[#f4f1e8] text-muted")}
              >
                <span
                  className={cn(
                    "min-w-7 rounded-full px-1 text-center text-sm leading-7 tabular",
                    active ? "bg-ink font-semibold text-white" : day === props.today && "font-semibold text-accent",
                  )}
                >
                  {Number(day.slice(8))}
                </span>
                <span className="flex h-1.5 gap-0.5">
                  {shifts.slice(0, 3).map((shift) => (
                    <span key={shift.id} className="size-1.5 rounded-full" style={{ backgroundColor: shift.employee ? shiftColor(shift) : "var(--color-accent)" }} />
                  ))}
                </span>
              </button>
            );
          })}
        </div>
      </div>
      <div className="mt-4 lg:hidden">
        <Agenda {...props} days={[selected]} />
      </div>
    </>
  );
}

interface Placed {
  shift: Shift;
  start: number;
  end: number;
  lane: number;
}

function placeInLanes(shifts: Shift[], tz: string): Placed[] {
  const laneEnds: number[] = [];
  return [...shifts]
    .sort((a, b) => +toDate(a.starts_at) - +toDate(b.starts_at))
    .map((shift) => {
      const start = minutesFromMidnight(shift.starts_at, tz);
      const end = start + durationHours(shift.starts_at, shift.ends_at) * 60;
      let lane = laneEnds.findIndex((busyUntil) => busyUntil <= start);
      if (lane === -1) lane = laneEnds.length;
      laneEnds[lane] = end;
      return { shift, start, end, lane };
    });
}

const LANE_HEIGHT = 44;

/** Day view: people down the side, hours across, so gaps in cover show up as gaps on the page. */
export function DayTimeline({ day, employees, meId, ...props }: Omit<ScheduleViewProps, "days"> & { day: string; employees: Employee[]; meId?: string }) {
  const { t } = useI18n();
  const summary = useShiftSummary(props.tz);
  const views: ScheduleViewProps = { ...props, days: [day] };
  const shifts = props.byDay.get(day) || [];
  const placedAll = placeInLanes(shifts, props.tz);
  const from = Math.floor(Math.min(8 * 60, ...placedAll.map((item) => item.start)) / 60);
  const to = Math.ceil(Math.max(20 * 60, ...placedAll.map((item) => item.end)) / 60);
  const span = to - from;
  const ticks = Array.from({ length: span }, (_, index) => from + index);
  const left = (minutes: number) => `${((minutes / 60 - from) / span) * 100}%`;
  const nowMinutes = minutesFromMidnight(new Date().toISOString(), props.tz);
  const showNow = day === props.today && nowMinutes >= from * 60 && nowMinutes <= to * 60;
  const rows = buildRows(employees, shifts, props.canManage, meId);
  // People working come first; the rest stay available as drop targets.
  rows.sort((a, b) => {
    const starts = (row: Row) => (row.person ? placedAll.find((item) => item.shift.employee === row.id)?.start ?? Infinity : -1);
    const [x, y] = [starts(a), starts(b)];
    return x === y ? 0 : x - y;
  });
  const hourLines: CSSProperties = {
    backgroundImage: "linear-gradient(to right, var(--color-line) 1px, transparent 1px)",
    backgroundSize: `${100 / span}% 100%`,
  };

  return (
    <div data-testid="day-timeline" className="max-h-[78vh] overflow-auto rounded-xl border border-line bg-surface">
      <div className="min-w-[860px]">
        <div className="sticky top-0 z-20 flex border-b border-line-strong bg-[#f7f4ec]">
          <div className="sticky left-0 z-10 w-[212px] shrink-0 bg-[#f7f4ec] px-3 py-2 text-xs text-muted">{t("schedule.team")}</div>
          <div className="relative flex flex-1">
            {ticks.map((hour) => (
              <span key={hour} className="flex-1 border-l border-line py-2 pl-1 text-[11px] tabular text-muted">
                {`${hour % 12 || 12}${hour % 24 < 12 ? "a" : "p"}`}
              </span>
            ))}
          </div>
        </div>
        {rows.map((row) => {
          const own = shifts.filter((shift) => (shift.employee || OPEN_ROW) === row.id);
          const placed = placeInLanes(own, props.tz);
          const lanes = Math.max(1, ...placed.map((item) => item.lane + 1));
          return (
            <div key={row.id || "open"} data-row={row.id || "open"} className={cn("flex border-b border-line last:border-b-0", !row.person && "border-b-line-strong")}>
              <div className={cn("sticky left-0 z-10 flex w-[212px] shrink-0 items-center gap-2 px-3 py-2", row.person ? "bg-surface" : "bg-[#fbf1ea]")}>
                <RowHeader row={row} shifts={own} weeks={1} compact={false} />
              </div>
              <div
                data-day-cell={day}
                {...dropProps(views, day, row.id)}
                className="group/cell relative flex-1"
                style={{ ...hourLines, height: lanes * LANE_HEIGHT + 4 }}
              >
                {props.canManage && !own.length && (
                  <AddButton
                    label={`${t("schedule.addShift")}: ${row.person ? fullName(row.person) : t("schedule.openShift")}`}
                    onClick={() => props.onAdd(day, row.id)}
                    className="absolute inset-1"
                  />
                )}
                {showNow && <span aria-hidden className="pointer-events-none absolute inset-y-0 w-px bg-accent" style={{ left: left(nowMinutes) }} />}
                {placed.map(({ shift, start, end, lane }) => (
                  <div
                    key={shift.id}
                    {...dragProps(shift, props.canManage)}
                    className="absolute overflow-hidden rounded-md border"
                    style={{ ...shiftSurface(shift), left: left(start), width: `calc(${((end - start) / 60 / span) * 100}% - 2px)`, top: lane * LANE_HEIGHT + 4, height: LANE_HEIGHT - 4 }}
                  >
                    <button
                      type="button"
                      {...shiftHandlers(shift, views)}
                      aria-label={summary(shift)}
                      title={summary(shift)}
                      className="block size-full px-2 text-left"
                    >
                      <span className="block truncate text-xs font-medium leading-tight text-ink tabular">{shiftTimes(shift, props.tz)}</span>
                      <span className="mt-0.5 flex items-center gap-1.5 text-[11px] leading-tight text-[#5c574b]">
                        <DepartmentDot shift={shift} />
                        <span className="truncate">{roleName(shift, "Shift")}</span>
                        {shift.status === "draft" && <span className="shrink-0 font-medium text-[#82621c]">{t("schedule.statusDraft")}</span>}
                      </span>
                    </button>
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Phones: the same shifts as a day-by-day list. */
export function Agenda(props: ScheduleViewProps) {
  const { t } = useI18n();
  return (
    <div className="space-y-5">
      {props.days.map((day) => {
        const shifts = props.byDay.get(day) || [];
        return (
          <section key={day} data-agenda-day={day}>
            <div className="mb-2 flex items-center gap-2">
              <h2 className={cn("text-sm font-semibold", day === props.today && "text-accent-deep")}>
                {weekdayShort(day)}, {monthDay(day)}{day === props.today ? ` · ${t("schedule.today")}` : ""}
              </h2>
              <span className="text-xs tabular text-muted">{shifts.length ? hours(Math.round(assignedHours(shifts) * 10) / 10) : ""}</span>
              {props.canManage && (
                <button
                  type="button"
                  onClick={() => props.onAdd(day)}
                  aria-label={`${t("schedule.addShift")}, ${monthDay(day)}`}
                  className="ml-auto flex size-11 items-center justify-center rounded-lg text-accent-deep transition hover:bg-[#eeeae0]"
                >
                  <Plus className="size-4" aria-hidden />
                </button>
              )}
            </div>
            {shifts.length === 0 && <p className="rounded-lg bg-[#eeeae0]/60 px-3 py-2.5 text-xs text-muted">{t("schedule.noShifts")}</p>}
            <AgendaList shifts={shifts} props={props} />
          </section>
        );
      })}
    </div>
  );
}

function AgendaList({ shifts, props }: { shifts: Shift[]; props: ScheduleViewProps }): ReactNode {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  const shown = all ? shifts : shifts.slice(0, 12);
  return (
    <div className="space-y-2">
      {shown.map((shift) => {
        const handlers = shiftHandlers(shift, props);
        return (
          <div key={shift.id} data-shift-id={shift.id} className="flex items-stretch gap-1">
            <button type="button" {...handlers} className="min-w-0 flex-1 rounded-xl text-left">
              <ShiftRow shift={shift} tz={props.tz} compact />
            </button>
            {props.canManage && (
              <button
                type="button"
                aria-label={t("schedule.shiftActions")}
                aria-haspopup="menu"
                onClick={handlers.onContextMenu}
                className="flex w-11 items-center justify-center rounded-lg text-muted transition hover:bg-[#eeeae0] hover:text-ink"
              >
                <MoreHorizontal className="size-4" aria-hidden />
              </button>
            )}
          </div>
        );
      })}
      {shifts.length > shown.length && (
        <button type="button" onClick={() => setAll(true)} className="h-11 w-full rounded-lg text-xs font-medium text-muted transition hover:bg-[#eeeae0] hover:text-ink">
          +{shifts.length - shown.length}
        </button>
      )}
    </div>
  );
}
