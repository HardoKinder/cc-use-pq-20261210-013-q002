import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFile } from "node:fs/promises";
import { clockEvidence, issue, preview, verify } from "../src/dispatch.js";
import { auditClocks, buildClocks } from "../src/clock-audit.js";
import { fixture, frame, open } from "./fixture.js";

function sync(sequence: number, opts: { seat: string; minute: number; clock: number; reliable: boolean; received?: number }, id = "Demo") {
  return frame("sync", sequence, {
    seat: opts.seat, minute: opts.minute, clock: opts.clock,
    reliable: opts.reliable, received: opts.received ?? opts.minute,
  }, id);
}

function stepAt(sequence: number, minute: number, received = minute) {
  return frame("step", sequence, {
    seat: "Presenter", tool: "Graph", result: "done", note: "现场演示操作",
    minute, received,
  });
}

function clipAt(sequence: number, start: number, end: number, minute = end + 1) {
  return frame("clip", sequence, {
    seat: "Presenter", clip: "Main", start, end, access: "public", minute, received: minute,
  });
}

function answerAt(sequence: number, minute = 40) {
  return frame("answer", sequence, { seat: "Host", topic: "Limits", text: "答辩内容", minute, received: minute });
}
function closeAt(sequence: number, minute = 41) {
  return frame("close", sequence, { seat: "Host", outcome: "complete", minute, received: minute + 3 });
}
const check = { id: "Check", clip: "Main", session: "Demo", seat: "Guest", seen: 45, start: 0, end: 40, verdict: "confirmed" as const };

test("reliable calibration corrects a slow operator clock and keeps the operation in window", async t => {
  // The operator clock reads 15 while the reference says 20: local is 5 slow.
  const calibration = sync(2, { seat: "Presenter", minute: 20, clock: 15, reliable: true });
  // Reported 17 is inside clip 15..25; corrected 22 stays inside too.
  const tail = answerAt(5) + closeAt(6);
  const w = await fixture(open + calibration + stepAt(3, 17), clipAt(4, 15, 25) + tail, [check]);
  t.after(w.close);
  const report = await preview(w.input, 50);
  const [finding] = report.clocks.findings;
  assert.equal(finding.reported, 17);
  assert.equal(finding.corrected, 22); // 17 + (20 - 15)
  assert.equal(finding.status, "inside");
  assert.equal(report.clips[0].status, "public");
  assert.equal(report.clips[0].clock, undefined);
});

test("the same self-reported minute is outside once the corrected time leaves the window", async t => {
  const calibration = sync(2, { seat: "Presenter", minute: 20, clock: 15, reliable: true });
  // Reported 18 sits inside clip 15..21, but corrected 23 leaves it.
  const tail = answerAt(5) + closeAt(6);
  const w = await fixture(open + calibration + stepAt(3, 18), clipAt(4, 15, 21) + tail, [check]);
  t.after(w.close);
  const report = await preview(w.input, 50);
  assert.equal(report.clocks.findings[0].status, "outside");
  assert.equal(report.clips[0].status, "clock_outside");
  assert.deepEqual(report.clips[0].clock, { seat: "Presenter", reported: 18, corrected: 23, status: "outside" });
});

test("an unreliable calibration never corrects the clock and leaves release pending", async t => {
  // Only a later-confirmed-unreliable reading exists for this seat.
  const calibration = sync(2, { seat: "Presenter", minute: 20, clock: 9, reliable: false });
  const tail = answerAt(5) + closeAt(6);
  const w = await fixture(open + calibration + stepAt(3, 16), clipAt(4, 10, 26) + tail, [check]);
  t.after(w.close);
  const report = await preview(w.input, 50);
  assert.equal(report.clocks.findings[0].status, "clock_uncalibrated");
  assert.equal(report.clips[0].status, "clock_uncalibrated");
  assert.equal(report.clips[0].clock?.corrected, null);
});

test("a later reliable reading supersedes an earlier unreliable one", async t => {
  const bad = sync(2, { seat: "Presenter", minute: 20, clock: 9, reliable: false, received: 20 });
  const good = sync(3, { seat: "Presenter", minute: 30, clock: 25, reliable: true, received: 30 });
  // Reported 26 inside clip 25..35; corrected 31 stays inside.
  const tail = answerAt(6) + closeAt(7);
  const w = await fixture(open + bad + good + stepAt(4, 26), clipAt(5, 25, 35) + tail, [check]);
  t.after(w.close);
  const report = await preview(w.input, 50);
  const model = report.clocks.clocks.find(row => row.seat === "Presenter");
  assert.ok(model);
  assert.equal(model!.calibrated, true);
  assert.equal(model!.offset, 5);
  assert.equal(report.clocks.findings[0].corrected, 31);
  assert.equal(report.clips[0].status, "public");
});

test("contradictory latest reliable readings hold the release for more evidence", async t => {
  const first = sync(2, { seat: "Presenter", minute: 30, clock: 25, reliable: true, received: 30 });
  const second = sync(3, { seat: "Presenter", minute: 30, clock: 20, reliable: true, received: 30 });
  const tail = answerAt(6) + closeAt(7);
  const w = await fixture(open + first + second + stepAt(4, 26), clipAt(5, 25, 35) + tail, [check]);
  t.after(w.close);
  const report = await preview(w.input, 50);
  assert.equal(report.clocks.findings[0].status, "clock_conflict");
  assert.equal(report.clips[0].status, "clock_conflict");
});

test("calibration arriving in arbitrary byte chunks yields identical findings and spans", async t => {
  const calibration = sync(2, { seat: "Presenter", minute: 20, clock: 15, reliable: true });
  const tail = answerAt(5) + closeAt(6);
  const w = await fixture(open + calibration + stepAt(3, 17), clipAt(4, 15, 25) + tail, [check]);
  t.after(w.close);
  const whole = await preview(w.input, 50);
  const bytewise = await preview({ ...w.input, width: 1 }, 50);
  const odd = await preview({ ...w.input, width: 7 }, 50);
  assert.deepEqual(bytewise, whole);
  assert.deepEqual(odd, whole);
  const [finding] = whole.clocks.findings;
  assert.ok(finding.span.end > finding.span.begin);
});

test("calibration arriving after the cutoff or the close cannot change a decision", async t => {
  // The session closes at 44; a duplicate calibration only arrives afterward at 60.
  const early = sync(2, { seat: "Presenter", minute: 20, clock: 15, reliable: true, received: 20 });
  const late = sync(2, { seat: "Presenter", minute: 20, clock: 15, reliable: true, received: 60 });
  const tail = answerAt(5) + closeAt(6);
  const w = await fixture(open + early + late + stepAt(3, 17), clipAt(4, 15, 25) + tail, [check]);
  t.after(w.close);
  // At the early cutoff the late copy is simply absent.
  const before = await preview(w.input, 50);
  assert.equal(before.clocks.clocks[0].readings.length, 1);
  assert.equal(before.clips[0].status, "public");
  // Once admitted it lands on a consumed slot of an already closed session.
  const after = await preview(w.input, 75);
  assert.equal(after.clocks.clocks[0].readings.length, 1);
  assert.ok(after.rejected.some(row => row.sequence === 2));
  assert.equal(after.clips[0].status, "public");
});

test("clock-evidence returns the exact original bytes regardless of chunk width", async t => {
  const calibration = sync(2, { seat: "Presenter", minute: 20, clock: 15, reliable: true });
  const step = stepAt(3, 17);
  const tail = answerAt(5) + closeAt(6);
  const w = await fixture(open + calibration + step, clipAt(4, 15, 25) + tail, [check]);
  t.after(w.close);
  const path = w.get("clock.json");
  await issue({ ...w.input, width: 3 }, 50, path);
  const traced = await clockEvidence(path, w.input.manifest, "Presenter");
  assert.equal(traced.calibrations.length, 1);
  assert.equal(traced.calibrations[0].wire, calibration);
  assert.equal(traced.operations.length, 1);
  assert.equal(traced.operations[0].wire, step);
  assert.equal(traced.calibrations[0].clock, 15);
  assert.equal(traced.calibrations[0].minute, 20);
  // The same sealed report verifies against a bytewise re-ingest.
  assert.equal((await verify({ ...w.input, width: 1 }, path)).verified, true);
  await assert.rejects(clockEvidence(path, w.input.manifest, "Nobody"), /missing seat calibration/);
  await appendFile(w.get("front.txt"), "\n");
  await assert.rejects(clockEvidence(path, w.input.manifest, "Presenter"), /different source byte count/);
});

test("a corrected operation landing outside the clip blocks publication while observer coverage is fine", async t => {
  const calibration = sync(2, { seat: "Presenter", minute: 20, clock: 10, reliable: true });
  // Reported minute 12 inside clip 10..20, corrected 22 leaves it.
  const tail = answerAt(5) + closeAt(6);
  const w = await fixture(open + calibration + stepAt(3, 12), clipAt(4, 10, 20) + tail, [check]);
  t.after(w.close);
  const report = await preview(w.input, 50);
  assert.equal(report.clips[0].status, "clock_outside");
  assert.equal(report.clips[0].clock?.corrected, 22);
});

test("a calibration dispute keeps a clip that would otherwise be ready in need of more evidence", async t => {
  // Two latest readings disagree: offsets +5 and 0 both arrive at received=30.
  const first = sync(2, { seat: "Presenter", minute: 30, clock: 25, reliable: true, received: 30 });
  const second = sync(3, { seat: "Presenter", minute: 30, clock: 30, reliable: true, received: 30 });
  const tail = answerAt(6) + closeAt(7);
  const w = await fixture(open + first + second + stepAt(4, 26), clipAt(5, 25, 35) + tail, [check]);
  t.after(w.close);
  const report = await preview(w.input, 50);
  assert.equal(report.clips[0].status, "clock_conflict");
  assert.equal(report.clips[0].clock?.corrected, null);
});

test("buildClocks treats duplicate byte-identical readings as one", () => {
  const span = { source: "Front", begin: 0, end: 10 };
  const row = (received: number, reliable: boolean) => ({
    type: "sync" as const, session: "Demo", sequence: 1, minute: 20, received, seat: "Presenter",
    clock: 15, reliable, span,
  });
  const clocks = buildClocks([row(20, true), row(20, true)]);
  const model = clocks.get("Presenter")!;
  assert.equal(model.calibrated, true);
  assert.equal(model.offset, 5);
  assert.equal(model.basedOn.length, 1);
});

test("auditClocks ignores seats that never received calibration material", () => {
  const span = { source: "Front", begin: 0, end: 10 };
  const sessions = [{
    id: "Demo", room: "Stage", team: "Math", outcome: "complete" as const,
    events: [{
      type: "step" as const, session: "Demo", sequence: 2, minute: 15, received: 15,
      seat: "Presenter", tool: "Graph", result: "done" as const, note: "x", span,
    }, {
      type: "clip" as const, session: "Demo", sequence: 3, minute: 16, received: 16,
      seat: "Presenter", clip: "Main", start: 10, end: 20, access: "public" as const, span,
    }],
  }];
  const seats = new Map([["Presenter", { id: "Presenter", room: "Stage", role: "operator" as const }]]);
  const audit = auditClocks(sessions, [], seats, 50);
  assert.deepEqual(audit.findings, []);
  assert.deepEqual(audit.clocks, []);
});
