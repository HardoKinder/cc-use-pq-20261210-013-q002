import type { Activity } from "./activity.js";
import { archived, digest } from "./dispatch.js";
import { inventory, originals } from "./ingest.js";
import { compare, type Finding } from "./observations.js";
import type { Rejected, Seat, Session } from "./session.js";

type Step = Extract<Activity, { type: "step" }>;
type Sync = Extract<Activity, { type: "sync" }>;
type Span = Activity["span"];

export type SegmentState = "sound" | "doubtful" | "conflicted";

export interface CalibrationSegment {
  seat: string;
  from: number;
  to: number;
  offset: number | null;
  state: SegmentState;
  spans: Span[];
}

export interface StepTiming {
  reported: number;
  calibrated: number | null;
  segment: SegmentState | "uncovered";
}

export type TimingIndex = Map<string, StepTiming>;

export interface TimedRow {
  sequence: number;
  seat: string;
  result: Step["result"];
  reported: number;
  calibrated: number | null;
  segment: StepTiming["segment"];
  within: { reported: boolean; calibrated: boolean | null };
}

export interface Placement {
  session: string;
  clip: string;
  sequence: number;
  seat: string;
  reported: number;
  calibrated: number | null;
  window: { start: number; end: number };
}

export interface Timing {
  segments: CalibrationSegment[];
  index: TimingIndex;
  placements: Placement[];
  rejected: Rejected[];
}

/** Serializable section embedded in a sealed handoff report. */
export interface TimingSection {
  segments: CalibrationSegment[];
  placements: Placement[];
  rejected: Rejected[];
}

const keyOf = (session: string, sequence: number) => session + "/" + sequence;

function spanOrder(a: Span, b: Span) {
  return compare(a.source, b.source) || a.begin - b.begin || a.end - b.end;
}

/** Split the ingested activity stream into calibration records and session traffic. */
export function partition(events: readonly Activity[]) {
  const sync: Sync[] = [];
  const rest: Activity[] = [];
  for (const event of events) (event.type === "sync" ? sync : rest).push(event);
  return { sync, rest };
}

/**
 * Collapse the chunk-arriving calibration records into one segment per seat and
 * half-open window. Later material can confirm an offset or mark a segment
 * unreliable; contradictory offsets or overlapping windows cannot be trusted.
 */
export function buildCalibration(records: readonly Sync[], seats: ReadonlyMap<string, Seat>, cutoff: number) {
  const groups = new Map<string, { seat: string; from: number; to: number; rows: Sync[] }>();
  const rejected: Rejected[] = [];
  for (const row of records) {
    if (row.received > cutoff) continue;
    if (!seats.has(row.seat)) {
      rejected.push({ session: row.session, sequence: row.sequence, span: row.span,
        reason: "seat_not_authorized" });
      continue;
    }
    const identity = row.seat + "|" + row.from + "|" + row.to;
    const group = groups.get(identity) ?? { seat: row.seat, from: row.from, to: row.to, rows: [] };
    group.rows.push(row);
    groups.set(identity, group);
  }
  const segments: CalibrationSegment[] = [];
  for (const group of groups.values()) {
    const offsets = new Set(group.rows.map(row => row.offset));
    const states = new Set(group.rows.map(row => row.state));
    let state: SegmentState;
    let offset: number | null;
    if (offsets.size > 1) {
      state = "conflicted";
      offset = null;
    } else if (states.has("doubtful")) {
      state = "doubtful";
      offset = null;
    } else {
      state = "sound";
      offset = [...offsets][0];
    }
    segments.push({
      seat: group.seat, from: group.from, to: group.to, offset, state,
      spans: group.rows.map(row => row.span).sort(spanOrder),
    });
  }
  segments.sort((a, b) => compare(a.seat, b.seat) || a.from - b.from || a.to - b.to ||
    compare(a.offset === null ? "" : String(a.offset), b.offset === null ? "" : String(b.offset)));
  // Overlapping windows for one seat leave no unambiguous reading on the overlap.
  for (let i = 0; i < segments.length; i++) {
    for (let j = i + 1; j < segments.length; j++) {
      const a = segments[i];
      const b = segments[j];
      if (a.seat !== b.seat) break;
      if (a.from < b.to && b.from < a.to) {
        for (const segment of [a, b]) {
          segment.state = "conflicted";
          segment.offset = null;
        }
      }
    }
  }
  return { segments, rejected };
}

export function timingFor(step: Step, segments: readonly CalibrationSegment[]): StepTiming {
  const match = segments.find(row => row.seat === step.seat && row.from <= step.minute && step.minute < row.to);
  if (!match) return { reported: step.minute, calibrated: null, segment: "uncovered" };
  if (match.state !== "sound" || match.offset === null) {
    return { reported: step.minute, calibrated: null, segment: match.state };
  }
  return { reported: step.minute, calibrated: step.minute + match.offset, segment: "sound" };
}

function inside(value: number, window: { start: number; end: number }) {
  return window.start <= value && value < window.end;
}

/** Per-clip view of every operation judged under both clocks. */
export function timedRows(session: Session, window: { start: number; end: number }, index: TimingIndex): TimedRow[] {
  const rows: TimedRow[] = [];
  for (const event of session.events) {
    if (event.type !== "step") continue;
    const timing = index.get(keyOf(event.session, event.sequence));
    if (!timing) continue;
    rows.push({
      sequence: event.sequence, seat: event.seat, result: event.result,
      reported: timing.reported, calibrated: timing.calibrated, segment: timing.segment,
      within: {
        reported: inside(timing.reported, window),
        calibrated: timing.calibrated === null ? null : inside(timing.calibrated, window),
      },
    });
  }
  return rows;
}

/**
 * A clip keeps its demonstration only when the two clocks can be reconciled:
 * sound calibrations must agree that a successful operation sits in the window,
 * doubtful/conflicted material forces a hold, and absence of calibration leaves
 * the seat's own reported minute as the only reading.
 */
export function demonstrationDecision(rows: readonly TimedRow[]) {
  let confirmed = false;
  let hold = false;
  for (const row of rows) {
    if (row.result !== "done") continue;
    if (row.segment === "sound") {
      if (row.within.reported && row.within.calibrated === true) confirmed = true;
      else if (row.within.reported !== (row.within.calibrated === true)) hold = true;
    } else if (row.segment === "uncovered") {
      if (row.within.reported) confirmed = true;
    } else if (row.within.reported || row.within.calibrated === true) {
      hold = true;
    }
  }
  return { confirmed, hold };
}

/** Operations whose timing is already locatable map to the clip that can air. */
export function buildPlacements(sessions: readonly Session[], findings: readonly Finding[], index: TimingIndex) {
  const placements: Placement[] = [];
  for (const finding of findings) {
    if (finding.status !== "public") continue;
    const session = sessions.find(row => row.id === finding.session);
    if (!session) continue;
    for (const row of timedRows(session, finding.window, index)) {
      if (row.result !== "done") continue;
      const located = row.segment === "sound"
        ? row.within.reported && row.within.calibrated === true
        : row.segment === "uncovered" && row.within.reported;
      if (!located) continue;
      placements.push({
        session: finding.session, clip: finding.id, sequence: row.sequence, seat: row.seat,
        reported: row.reported, calibrated: row.calibrated, window: finding.window,
      });
    }
  }
  return placements.sort((a, b) => compare(a.session, b.session) || compare(a.clip, b.clip) ||
    a.sequence - b.sequence || compare(a.seat, b.seat));
}

export function buildTiming(events: readonly Activity[], sessions: readonly Session[],
  seats: ReadonlyMap<string, Seat>, cutoff: number): Timing {
  const { sync } = partition(events);
  const { segments, rejected } = buildCalibration(sync, seats, cutoff);
  const index: TimingIndex = new Map();
  for (const session of sessions) {
    for (const event of session.events) {
      if (event.type === "step") index.set(keyOf(event.session, event.sequence), timingFor(event, segments));
    }
  }
  return { segments, index, placements: [], rejected };
}

export function timingSection(timing: Timing, findings: readonly Finding[],
  sessions: readonly Session[]): TimingSection {
  return {
    segments: timing.segments,
    placements: buildPlacements(sessions, findings, timing.index),
    rejected: timing.rejected,
  };
}

/**
 * Re-open the exact original bytes behind every operation of a session and the
 * calibration records of the seats that time them. Byte spans survive any
 * re-chunking, while length and digest checks refuse any altered source.
 */
export async function clockEvidence(reportPath: string, manifest: string, sessionId: string) {
  const document = await archived(reportPath);
  const session = document.report.sessions.find(row => row.id === sessionId);
  if (!session) throw new Error("missing session");
  const files = new Map(await inventory(manifest));
  const snapshots = new Map(document.report.inputs.sources.map(row => [row.id, row]));
  const steps = session.events.filter((row): row is Step => row.type === "step");
  const timedSeats = new Set(steps.map(row => row.seat));
  const segments = document.report.timing.segments.filter(row => timedSeats.has(row.seat));

  const wanted = new Map<string, Span[]>();
  const take = (span: Span) => {
    const list = wanted.get(span.source) ?? [];
    list.push(span);
    wanted.set(span.source, list);
  };
  for (const step of steps) take(step.span);
  for (const segment of segments) for (const span of segment.spans) take(span);

  const wires = new Map<string, string>();
  for (const [source, spans] of wanted) {
    const path = files.get(source);
    const expected = snapshots.get(source);
    if (!path || !expected) throw new Error("missing evidence source");
    const ordered = spans.sort(spanOrder);
    const text = await originals(path, expected, ordered);
    ordered.forEach((span, n) => wires.set(source + "/" + span.begin + "/" + span.end, text[n]));
  }
  const wireOf = (span: Span) => {
    const text = wires.get(span.source + "/" + span.begin + "/" + span.end);
    if (text === undefined) throw new Error("missing calibration wire record");
    return text;
  };

  const operations = steps.map(step => {
    const timing = timingFor(step, document.report.timing.segments);
    return {
      sequence: step.sequence, seat: step.seat, result: step.result,
      reported: timing.reported, calibrated: timing.calibrated, segment: timing.segment,
      span: step.span, wire: wireOf(step.span),
    };
  });
  const calibration = segments.map(segment => ({
    seat: segment.seat, from: segment.from, to: segment.to, offset: segment.offset, state: segment.state,
    records: segment.spans.map(span => ({ ...span, wire: wireOf(span) })),
  }));
  return {
    checksum: document.checksum, id: sessionId,
    operations, calibration, digest: digest({ operations, calibration }),
  };
}
