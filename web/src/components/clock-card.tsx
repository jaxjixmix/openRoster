"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Clock3, Coffee, LogIn, LogOut, MapPin, RefreshCw, WifiOff } from "lucide-react";
import { pb } from "@/lib/pb";
import { getRecentPunches, errorMessage } from "@/lib/data";
import { dateInTz, formatDateTime, formatTime, toDate, todayIn, toUtcIso, tzOffsetForDate } from "@/lib/dates";
import { enqueuePunch, getQueuedPunches, removeQueuedPunch, type QueuedPunchType } from "@/lib/offline-punches";
import type { Punch } from "@/lib/types";
import { currentPunches, workedMs as workedTime } from "@/lib/punches";
import { useAuth } from "@/lib/auth";
import { Button, ErrorNote } from "@/components/ui";
import { useToast } from "@/lib/toast";
import { useI18n } from "@/lib/i18n-provider";

function elapsedLabel(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function ClockCard({
  employeeId,
  compact = false,
  onChanged,
}: {
  employeeId?: string;
  compact?: boolean;
  onChanged?: () => void;
}) {
  const { employee, company, isManager } = useAuth();
  const toast = useToast();
  const { t } = useI18n();
  const tz = company?.timezone || "America/Los_Angeles";
  const locale = company?.locale || "en-US";
  const targetId = employeeId || employee?.id;
  const [punches, setPunches] = useState<Punch[]>([]);
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [online, setOnline] = useState(true);
  const [queuedCount, setQueuedCount] = useState(0);

  const queuedPunches = useCallback((): Punch[] => {
    if (!targetId) return [];
    return getQueuedPunches(targetId)
      .map((item): Punch => ({
        id: `offline:${item.id}`,
        collectionId: "",
        collectionName: "punches",
        created: "",
        updated: "",
        employee: item.employee,
        type: item.type,
        punched_at: item.punched_at,
        source: "offline",
        queued: true,
      }));
  }, [targetId]);

  const load = useCallback(async () => {
    if (!targetId) return;
    const show = (rows: Punch[]) => {
      const sorted = [...rows, ...queuedPunches()].sort((a, b) => +toDate(a.punched_at) - +toDate(b.punched_at));
      setPunches(currentPunches(sorted, Date.parse(toUtcIso(todayIn(tz), "00:00", tz))));
    };
    try {
      show(await getRecentPunches(targetId));
      setQueuedCount(getQueuedPunches(targetId).length);
      setError("");
    } catch (err) {
      show([]);
      setQueuedCount(getQueuedPunches(targetId).length);
      setError(navigator.onLine ? errorMessage(err) : "");
    } finally {
      setLoading(false);
    }
  }, [targetId, tz, queuedPunches]);

  const sync = useCallback(async () => {
    if (!targetId) return;
    const pending = getQueuedPunches(targetId);
    if (!pending.length) {
      setQueuedCount(0);
      return;
    }
    let synced = 0;
    let rejected = 0;
    for (const item of pending) {
      try {
        await pb.send("/api/openroster/clock", {
          method: "POST",
          body: {
            type: item.type,
            employee: employeeId || undefined,
            source: "offline",
            offset_minutes: item.offset_minutes,
            lat: item.lat,
            lng: item.lng,
            punched_at: item.punched_at,
            client_id: item.id,
          },
        });
        removeQueuedPunch(item.id);
        synced++;
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status === 400 || status === 409 || status === 422) {
          removeQueuedPunch(item.id);
          rejected++;
        } else {
          break;
        }
      }
    }
    setQueuedCount(getQueuedPunches(targetId).length);
    if (synced) {
      toast(t("clock.syncedToast", { count: synced }));
      await load();
      onChanged?.();
    }
    if (rejected) setError(`${rejected} offline punch${rejected === 1 ? "" : "es"} could not be applied because the clock state changed.`);
  }, [targetId, employeeId, load, onChanged, toast, t]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    function update() {
      setOnline(navigator.onLine);
      if (navigator.onLine) void sync();
    }
    setOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    if (navigator.onLine) void sync();
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, [sync]);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (!targetId) return;
    let unsub: (() => void) | undefined;
    pb.collection("punches")
      .subscribe("*", () => void load())
      .then((fn) => {
        unsub = fn;
      })
      .catch(() => {});
    return () => unsub?.();
  }, [targetId, load]);

  const latestType = punches.length ? punches[punches.length - 1].type : "";
  const clockedIn = latestType === "in" || latestType === "break_start" || latestType === "break_end";
  const onBreak = latestType === "break_start";

  const currentInAt = useMemo(() => {
    for (let i = punches.length - 1; i >= 0; i--) {
      if (punches[i].type === "in") return +toDate(punches[i].punched_at);
      if (punches[i].type === "out") return null;
    }
    return null;
  }, [punches]);

  const workedMs = workedTime(punches, now);
  const today = todayIn(tz);
  const clockLabel = (ms: number) => {
    const iso = new Date(ms).toISOString();
    return dateInTz(iso, tz) === today ? formatTime(iso, tz) : formatDateTime(iso, tz);
  };

  async function position(): Promise<{ lat?: number; lng?: number }> {
    if (typeof navigator === "undefined" || !navigator.geolocation) return {}
    return new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
        () => resolve({}),
        { enableHighAccuracy: false, timeout: 3000, maximumAge: 60000 },
      )
    })
  }

  async function punch(type: QueuedPunchType) {
    setBusy(true);
    setError("");
    try {
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        enqueuePunch({
          employee: targetId!,
          type,
          punched_at: new Date().toISOString(),
          offset_minutes: tzOffsetForDate(todayIn(tz), tz),
        });
        setOnline(false);
        await load();
        onChanged?.();
        toast(t("clock.offlineSaved"));
        return;
      }
      const coords = await position()
      await pb.send("/api/openroster/clock", {
        method: "POST",
        body: {
          type,
          employee: employeeId || undefined,
          source: "web",
          offset_minutes: tzOffsetForDate(todayIn(tz), tz),
          lat: coords.lat,
          lng: coords.lng,
        },
      });
      await load();
      setQueuedCount(getQueuedPunches(targetId).length);
      onChanged?.();
      toast(
        type === "in" ? "Clocked in."
          : type === "out" ? "Clocked out. Nice work."
            : type === "break_start" ? "Break started."
              : "Break ended.",
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (!targetId) {
    return <ErrorNote>No employee profile is linked to this account.</ErrorNote>;
  }

  const todayLabel = new Date().toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: tz,
  });

  return (
    <div className={compact ? "" : "panel-raised overflow-hidden"}>
      <div className={compact ? "" : "relative overflow-hidden bg-night px-6 py-6 text-[#f4f1e8]"}>
        {!compact && (
          <div className="absolute inset-0 opacity-[0.06]" style={{ backgroundImage: "linear-gradient(#f4f1e8 1px, transparent 1px), linear-gradient(90deg, #f4f1e8 1px, transparent 1px)", backgroundSize: "32px 32px" }} />
        )}
        <div className="relative flex items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-[11px] uppercase tracking-[0.16em] text-[#a7a18f]">
              <Clock3 className="size-3.5" />
              {onBreak ? t("clock.onBreak") : clockedIn ? t("clock.onClock") : t("clock.offClock")}
            </div>
            <div className="mt-3 font-mono text-[34px] font-medium leading-none tracking-[-0.04em] tabular sm:text-[42px]">
              {clockedIn ? elapsedLabel(workedMs) : todayLabel}
            </div>
            <p className="mt-2 text-xs text-[#a7a18f]">
              {clockedIn
                ? `${onBreak ? t("clock.onBreakSince", { time: clockLabel(+toDate(punches[punches.length - 1].punched_at)) }) : t("clock.clockedInAt", { time: currentInAt ? clockLabel(currentInAt) : "—" })} · ${(workedMs / 3600000).toFixed(2)}h`
                : t("clock.clockedOut")}
            </p>
          </div>
          {clockedIn && (
            <span className="mt-1 inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-[#4b7a61] bg-[#22382c] px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wider text-[#a9d7ba]">
              <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-[#7fc79a]" />
              {onBreak ? t("clock.onBreak") : t("clock.working")}
            </span>
          )}
        </div>
      </div>

      <div className={compact ? "mt-4" : "px-5 py-4"}>
        {(!online || queuedCount > 0) && (
          <div className="mb-3 flex items-start gap-2 rounded-lg border border-gold/40 bg-gold/10 px-3 py-2 text-[11px] text-ink">
            <WifiOff className="mt-0.5 size-3.5 shrink-0" />
            <span>
              {online
                ? t("clock.syncNote", { count: queuedCount })
                : t("clock.offlineNote")}
            </span>
          </div>
        )}
        <div className="flex items-center gap-2">
          {!clockedIn && (
            <Button variant="accent" className="flex-1" size="lg" loading={busy} onClick={() => punch("in")}>
              <LogIn className="size-4" /> {t("clock.in")}
            </Button>
          )}
          {clockedIn && onBreak && (
            <Button variant="accent" className="flex-1" size="lg" loading={busy} onClick={() => punch("break_end")}>
              <Coffee className="size-4" /> {t("clock.breakEnd")}
            </Button>
          )}
          {clockedIn && !onBreak && (
            <>
              <Button variant="outline" className="flex-1" size="lg" loading={busy} onClick={() => punch("break_start")}>
                <Coffee className="size-4" /> {t("clock.break")}
              </Button>
              <Button variant="outline" className="flex-1" size="lg" loading={busy} onClick={() => punch("out")}>
                <LogOut className="size-4" /> {t("clock.out")}
              </Button>
            </>
          )}
          <Button variant="ghost" size="icon" onClick={() => void load()} title="Refresh punches" aria-label="Refresh punches">
            <RefreshCw className="size-4" />
          </Button>
        </div>

        {error && <div className="mt-3"><ErrorNote>{error}</ErrorNote></div>}

        {punches.length > 0 && (
          <div className={`${compact ? "mt-4" : "mt-4 border-t border-line pt-4"} space-y-2`}>
            <p className="eyebrow">{t("clock.todaysPunches")}</p>
            <div className="space-y-1.5">
              {punches.slice(-6).map((p) => (
                <div key={p.id} className="flex items-center justify-between text-xs">
                  <span className="flex items-center gap-1.5 text-muted">
                    {p.type === "in" ? <LogIn className="size-3 text-sage" /> : p.type === "break_start" ? <Coffee className="size-3 text-gold" /> : p.type === "break_end" ? <Coffee className="size-3 text-sage" /> : <LogOut className="size-3 text-accent" />}
                    {p.type === "in" ? t("clock.in") : p.type === "out" ? t("clock.out") : p.type === "break_start" ? t("clock.break") : t("clock.breakEnd")}
                    {p.queued && <span className="rounded bg-gold/20 px-1 text-[11px] uppercase tracking-wide text-ink">{t("clock.queued")}</span>}
                    {p.expand?.location && (
                      <span className="hidden items-center gap-0.5 text-[11px] text-muted/70 sm:flex">
                        <MapPin className="size-2.5" />
                        {p.expand.location.name}
                      </span>
                    )}
                  </span>
                  <span className="font-mono text-[11px] tabular text-ink">{clockLabel(+toDate(p.punched_at))}</span>
                </div>
              ))}
            </div>
          </div>
        )}
        {!loading && punches.length === 0 && !isManager && (
          <p className="mt-3 text-[11px] text-muted">{t("clock.noPunches")}</p>
        )}
        <p className="mt-3 text-[11px] leading-relaxed text-muted/70">
          Location is checked when your browser shares it. The punch is saved in UTC.
        </p>
      </div>
    </div>
  );
}
