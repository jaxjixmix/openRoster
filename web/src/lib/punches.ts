import type { Punch } from "./types";

type Row = Pick<Punch, "type" | "punched_at">;

const at = (row: Row) => Date.parse(row.punched_at.replace(" ", "T"));

// Oldest-first punches in, this day's punches out, plus the start of a stretch of work that was
// still open when the day began. Without it, someone clocked in past midnight looks clocked out.
export function currentPunches<T extends Row>(punches: T[], dayStartMs: number): T[] {
  let first = punches.findIndex((row) => at(row) >= dayStartMs);
  if (first === -1) first = punches.length;
  while (first > 0 && punches[first - 1].type !== "out") first--;
  return punches.slice(first);
}

// Time on the clock, breaks excluded. Expects oldest-first punches.
export function workedMs(punches: Row[], now: number): number {
  let total = 0;
  let openAt: number | null = null;
  let breakAt: number | null = null;
  for (const row of punches) {
    const time = at(row);
    if (row.type === "in") {
      openAt = time;
      breakAt = null;
    } else if (openAt !== null && row.type === "break_start") {
      total += time - openAt;
      openAt = null;
      breakAt = time;
    } else if (breakAt !== null && row.type === "break_end") {
      openAt = time;
      breakAt = null;
    } else if (row.type === "out") {
      if (openAt !== null) total += time - openAt;
      openAt = null;
      breakAt = null;
    }
  }
  if (openAt !== null) total += Math.max(0, now - openAt);
  return total;
}

export const PUNCH_LABELS: Record<Punch["type"], string> = {
  in: "Clocked in",
  out: "Clocked out",
  break_start: "Break started",
  break_end: "Break ended",
};
