import { compare } from "./observations.js";
import type { Activity } from "./activity.js";
import type { Seat, Session } from "./session.js";

type Sync = Extract<Activity, { type: "sync" }>;
type Step = Extract<Activity, { type: "step" }>;

export interface Calibration {
  seat: string;
  clock: number;
  reference: number;
  offset: number;
  reliable: boolean;
  received: number;
  span: Activity["span"];
}

export interface ClockModel {
  seat: string;
  /** reference = local + offset; offset 0 with calibrated=false means unknown. */
  offset: number;
  reliable: boolean;
  calibrated: boolean;
  basedOn: Calibration[];
}

function signature(row: Sync) {
  return [row.seat, row.minute, row.clock, row.reliable].join("/");
}

/**
 * Restores the per-seat clock picture from calibration records that arrived in
 * arbitrary stream chunks.  A reading confirmed unreliable never corrects the
 * clock.  Among reliable readings, the latest ones govern: disagreement among
 * the latest equally-timed readings leaves the seat disputed and uncalibrated.
 */
export function buildClocks(rows: readonly Sync[]): Map<string, ClockModel> {
  const bySeat = new Map<string, Sync[]>();
  const seen = new Set<string>();
  for (const row of rows) {
    const dedupe = signature(row) + "@" + row.span.source + "/" + row.span.begin;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const list = bySeat.get(row.seat) ?? [];
    list.push(row);
    bySeat.set(row.seat, list);
  }
  const clocks = new Map<string, ClockModel>();
  for (const [seat, versions] of bySeat) {
    versions.sort((a, b) => a.received - b.received || compare(a.span.source, b.span.source)
      || a.span.begin - b.span.begin);
    const basedOn: Calibration[] = versions.map(row => ({
      seat, clock: row.clock, reference: row.minute, offset: row.minute - row.clock,
      reliable: row.reliable, received: row.received, span: row.span,
    }));
    const trustworthy = basedOn.filter(row => row.reliable);
    let model: ClockModel;
    if (!trustworthy.length) {
      // Only unreliable material exists: self-reported minutes cannot be corrected.
      model = { seat, offset: 0, reliable: false, calibrated: false, basedOn };
    } else {
      const latest = Math.max(...trustworthy.map(row => row.received));
      const governing = trustworthy.filter(row => row.received === latest);
      const offsets = new Set(governing.map(row => row.offset));
      if (offsets.size > 1) {
        model = { seat, offset: 0, reliable: false, calibrated: false, basedOn };
      } else {
        model = { seat, offset: governing[0].offset, reliable: true, calibrated: true, basedOn };
      }
    }
    clocks.set(seat, model);
  }
  return clocks;
}

export type ClockStatus = "inside" | "outside" | "clock_uncalibrated" | "clock_conflict";

export interface ClockFinding {
  session: string;
  sequence: number;
  seat: string;
  reported: number;
  corrected: number | null;
  window: { start: number; end: number };
  status: ClockStatus;
  span: Activity["span"];
  calibrations: { clock: number; reference: number; offset: number; reliable: boolean }[];
}

export interface ClockAudit {
  schema: "show-clock-audit/1";
  cutoff: number;
  clocks: {
    seat: string;
    offset: number;
    reliable: boolean;
    calibrated: boolean;
    readings: { clock: number; reference: number; offset: number; reliable: boolean; received: number }[];
  }[];
  findings: ClockFinding[];
}

/**
 * Decides, for every successful operator step against each clip window,
 * whether the operation really falls inside that window.  The seat's own
 * minute is never trusted alone: the answer comes from the independently
 * delivered calibration material, and ambiguous clocks keep the release
 * decision open instead of guessing.
 */
export function auditClocks(
  sessions: readonly Session[],
  syncRows: readonly Sync[],
  seats: ReadonlyMap<string, Seat>,
  cutoff: number,
): ClockAudit {
  const clocks = buildClocks(syncRows);
  const findings: ClockFinding[] = [];
  for (const session of sessions) {
    const clips = session.events.filter((row): row is Extract<Activity, { type: "clip" }> => row.type === "clip");
    const steps = session.events.filter((row): row is Step => row.type === "step" && row.result === "done");
    for (const step of steps) {
      // Seats that never received calibration material are simply unchecked.
      if (!clocks.has(step.seat)) continue;
      for (const clip of clips) {
        const window = { start: clip.start, end: clip.end };
        const model = clocks.get(step.seat);
        const calibrations = (model?.basedOn ?? []).map(row => ({
          clock: row.clock, reference: row.reference, offset: row.offset, reliable: row.reliable,
        }));
        let status: ClockStatus;
        let corrected: number | null = null;
        if (!model || !model.calibrated) {
          const hadReliable = !!model && model.basedOn.some(row => row.reliable);
          status = hadReliable ? "clock_conflict" : "clock_uncalibrated";
        } else {
          corrected = step.minute + model.offset;
          status = window.start <= corrected && corrected < window.end ? "inside" : "outside";
        }
        findings.push({
          session: session.id, sequence: step.sequence, seat: step.seat,
          reported: step.minute, corrected, window, status, span: step.span,
          calibrations,
        });
      }
    }
  }
  findings.sort((a, b) => compare(a.session, b.session) || a.sequence - b.sequence
    || a.window.start - b.window.end || compare(a.seat, b.seat));
  const clockRows = [...clocks.values()]
    .filter(model => seats.has(model.seat))
    .sort((a, b) => compare(a.seat, b.seat))
    .map(model => ({
      seat: model.seat,
      offset: model.offset,
      reliable: model.reliable,
      calibrated: model.calibrated,
      readings: model.basedOn.map(row => ({
        clock: row.clock, reference: row.reference, offset: row.offset,
        reliable: row.reliable, received: row.received,
      })),
    }));
  return { schema: "show-clock-audit/1", cutoff, clocks: clockRows, findings };
}
