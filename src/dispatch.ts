import { createHash, randomUUID } from "node:crypto";
import { link, open, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { key, object, time, type Activity } from "./activity.js";
import { ingest, inventory, originals, readJSON } from "./ingest.js";
import { checkClips, compare, observations, scope } from "./observations.js";
import { assemble } from "./session.js";
import { auditClocks } from "./clock-audit.js";

export interface Input {
  manifest: string;
  directory: string;
  observations: string;
  width: number;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.entries(value).sort(([a], [b]) => compare(a, b))
    .map(([k, v]) => JSON.stringify(k) + ":" + canonical(v)).join(",") + "}";
}

export function digest(value: unknown) {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

export async function preview(input: Input, cutoff: number) {
  time(cutoff, "receipt cutoff");
  const [rules, checks, source] = await Promise.all([readJSON(input.directory).then(scope),
    readJSON(input.observations).then(observations), ingest(input.manifest, input.width)]);
  const result = assemble(source.events, rules.seats, cutoff);
  const syncEvents = result.calibrations.filter(row => row.type === "sync");
  return {
    schema: "show-handoff/1",
    show: rules.show,
    cutoff,
    inputs: {
      directory: digest({ show: rules.show, rooms: rules.rooms, seats: [...rules.seats.values()] }),
      checks: digest(checks),
      sources: source.sources,
    },
    sessions: result.sessions,
    rejected: result.rejected,
    issues: source.issues,
    calibrations: result.calibrations,
    clips: checkClips(result.sessions, checks, rules, cutoff, syncEvents),
    clocks: auditClocks(result.sessions, syncEvents, rules.seats, cutoff),
  };
}
type Report = Awaited<ReturnType<typeof preview>>;

export async function writeOnce(path: string, document: unknown) {
  const staging = join(dirname(path), "." + basename(path) + "." + randomUUID());
  const file = await open(staging, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(document) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await link(staging, path);
  } finally {
    await unlink(staging);
  }
}

export async function issue(input: Input, cutoff: number, path: string) {
  const report = await preview(input, cutoff);
  const envelope = { checksum: digest(report), report };
  await writeOnce(path, envelope);
  return { checksum: envelope.checksum, cutoff, sessions: report.sessions.length };
}

export async function archived(path: string) {
  const value = object(await readJSON(path, 32 * 1024 * 1024), ["checksum", "report"], "archive");
  if (value.checksum !== digest(value.report)) throw new Error("archive checksum mismatch");
  const report = object(value.report, ["schema", "show", "cutoff", "inputs", "sessions", "rejected", "issues", "clips", "clocks", "calibrations"], "report");
  if (report.schema !== "show-handoff/1") throw new Error("unsupported handoff document");
  key(report.show, "show");
  time(report.cutoff, "cutoff");
  for (const array of ["sessions", "rejected", "issues", "clips", "calibrations"]) {
    if (!Array.isArray(report[array])) throw new Error("invalid report section " + array);
  }
  if (!report.clocks || typeof report.clocks !== "object") throw new Error("invalid report section clocks");
  const input = object(report.inputs, ["directory", "checks", "sources"], "report inputs");
  if (!Array.isArray(input.sources)) throw new Error("invalid report inventory");
  return { checksum: value.checksum as string, report: report as unknown as Report };
}

export async function verify(input: Input, path: string) {
  const prior = await archived(path);
  const actual = await preview(input, prior.report.cutoff);
  if (digest(prior.report.inputs) !== digest(actual.inputs)) throw new Error("report inputs changed");
  if (digest(actual) !== prior.checksum) throw new Error("report results changed");
  return { verified: true, checksum: prior.checksum, cutoff: prior.report.cutoff };
}

export async function evidence(path: string, manifest: string, id: string) {
  const document = await archived(path);
  const session = document.report.sessions.find(x => x.id === id);
  if (!session) throw new Error("missing session");
  const files = new Map(await inventory(manifest));
  const snapshots = new Map(document.report.inputs.sources.map(row => [row.id, row]));
  const grouped = new Map<string, typeof session.events>();
  for (const record of session.events) {
    const group = grouped.get(record.span.source) ?? [];
    group.push(record);
    grouped.set(record.span.source, group);
  }
  const frames = [];
  for (const [id, records] of grouped) {
    const source = files.get(id);
    const expected = snapshots.get(id);
    if (!source || !expected) throw new Error("missing evidence source");
    const wire = await originals(source, expected, records.map(row => row.span));
    frames.push(...records.map((row, index) => ({
      sequence: row.sequence, ...row.span, type: row.type, wire: wire[index],
    })));
  }
  frames.sort((a, b) => a.sequence - b.sequence);
  return { checksum: document.checksum, id, frames };
}

export async function publicList(path: string) {
  const { checksum, report } = await archived(path);
  return { checksum, show: report.show, cutoff: report.cutoff,
    available: report.clips.filter(x => x.status === "public").map(x => ({
      session: x.session, clip: x.id, window: x.window,
    })) };
}

/**
 * Staff-only trace of one seat's clock material: every calibration record and
 * every successful operation is re-read from its original half-open byte
 * span, so chunking during ingestion can never change the wire bytes shown.
 */
export async function clockEvidence(path: string, manifest: string, seatId: string) {
  const seat = key(seatId, "seat");
  const document = await archived(path);
  const audit = document.report.clocks as unknown as Awaited<ReturnType<typeof auditClocks>>;
  const model = audit.clocks.find(row => row.seat === seat);
  if (!model) throw new Error("missing seat calibration");
  const files = new Map(await inventory(manifest));
  const snapshots = new Map(document.report.inputs.sources.map(row => [row.id, row]));
  const syncRows = document.report.calibrations
    .filter((row): row is Extract<Activity, { type: "sync" }> => row.type === "sync" && row.seat === seat);
  const stepRows = document.report.sessions
    .flatMap(session => session.events)
    .filter((row): row is Extract<Activity, { type: "step" }> => row.type === "step" && row.seat === seat);
  const wanted = new Map<string, Activity["span"][]>();
  const remember = (span: Activity["span"]) => {
    const list = wanted.get(span.source) ?? [];
    list.push(span);
    wanted.set(span.source, list);
  };
  syncRows.forEach(row => remember(row.span));
  stepRows.forEach(row => remember(row.span));
  const wires = new Map<string, string>();
  for (const [id, spans] of wanted) {
    const source = files.get(id);
    const expected = snapshots.get(id);
    if (!source || !expected) throw new Error("missing evidence source");
    const rows = await originals(source, expected, spans);
    spans.forEach((span, index) => wires.set(id + "/" + span.begin + "/" + span.end, rows[index]));
  }
  const pick = (span: Activity["span"]) => wires.get(span.source + "/" + span.begin + "/" + span.end)!;
  return {
    checksum: document.checksum, seat,
    offset: model.offset, calibrated: model.calibrated, reliable: model.reliable,
    calibrations: syncRows.map(row => ({
      source: row.span.source, begin: row.span.begin, end: row.span.end,
      received: row.received, minute: row.minute, clock: row.clock, reliable: row.reliable,
      wire: pick(row.span),
    })),
    operations: stepRows.map(row => ({
      source: row.span.source, begin: row.span.begin, end: row.span.end,
      sequence: row.sequence, minute: row.minute, result: row.result, wire: pick(row.span),
    })),
  };
}
