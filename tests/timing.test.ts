import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { issue, preview, verify } from "../src/dispatch.js";
import { clockEvidence } from "../src/timing.js";
import { answer, available, close, frame, open, room, step, syncFrame } from "./fixture.js";

const clip = frame("clip", 3, { seat: "Presenter", clip: "Main", start: 12, end: 18,
  access: "public", minute: 19, received: 19 });

interface Desk {
  close: () => Promise<void>;
  input: { manifest: string; directory: string; observations: string; width: number };
  get: (name: string) => string;
  json: (name: string, value: unknown) => Promise<void>;
}

async function desk(front: string, sync: string, back = answer + close, checks = [available]): Promise<Desk> {
  const root = await mkdtemp(join(tmpdir(), "clock-"));
  const get = (name: string) => join(root, name);
  const json = (name: string, value: unknown) => writeFile(get(name), JSON.stringify(value));
  await Promise.all([
    writeFile(get("front.txt"), front), writeFile(get("sync.txt"), sync), writeFile(get("back.txt"), back),
    json("directory.json", room), json("observations.json", { checks }),
    json("sources.json", { sources: [
      { id: "Front", path: "front.txt" }, { id: "Clock", path: "sync.txt" }, { id: "Back", path: "back.txt" },
    ] }),
  ]);
  return { get, json, close: () => rm(root, { recursive: true, force: true }),
    input: { manifest: get("sources.json"), directory: get("directory.json"),
      observations: get("observations.json"), width: 4096 } };
}

test("two plausible clocks that change the release call hold the clip for more evidence", async t => {
  const w = await desk(open + step + clip, syncFrame(1, {
    seat: "Presenter", from: 14, to: 30, offset: 4, state: "sound", minute: 16, received: 17,
  }));
  t.after(w.close);
  const report = await preview(w.input, 30);
  const finding = report.clips[0];
  assert.equal(finding.status, "need_evidence");
  assert.deepEqual(finding.timing, [{
    sequence: 2, seat: "Presenter", result: "done", reported: 15, calibrated: 19, segment: "sound",
    within: { reported: true, calibrated: false },
  }]);
  assert.equal(report.timing.segments.length, 1);
  assert.equal(report.timing.segments[0].seat, "Presenter");
  assert.equal(report.timing.segments[0].offset, 4);
  assert.equal(report.timing.segments[0].spans.length, 1);
  assert.deepEqual(report.timing.placements, []);
});

test("the same disagreement in the other direction also stays held", async t => {
  const earlyClip = frame("clip", 3, { seat: "Presenter", clip: "Main", start: 11, end: 15,
    access: "public", minute: 19, received: 19 });
  const w = await desk(open + step + earlyClip, syncFrame(1, {
    seat: "Presenter", from: 14, to: 30, offset: -4, state: "sound", minute: 16, received: 17,
  }));
  t.after(w.close);
  const report = await preview(w.input, 30);
  const finding = report.clips[0];
  assert.equal(finding.status, "need_evidence");
  assert.deepEqual(finding.timing[0].within, { reported: false, calibrated: true });
});

test("agreeing clocks keep the clip public and place the operation on its air window", async t => {
  const w = await desk(open + step + clip, syncFrame(1, {
    seat: "Presenter", from: 0, to: 30, offset: 0, state: "sound", minute: 16, received: 17,
  }));
  t.after(w.close);
  const report = await preview(w.input, 30);
  assert.equal(report.clips[0].status, "public");
  assert.deepEqual(report.timing.placements, [{
    session: "Demo", clip: "Main", sequence: 2, seat: "Presenter",
    reported: 15, calibrated: 15, window: { start: 12, end: 18 },
  }]);
});

test("a calibration segment later declared unreliable forces the same hold", async t => {
  const first = syncFrame(1, { seat: "Presenter", from: 14, to: 30, offset: 4,
    state: "sound", minute: 16, received: 17 });
  const retraction = syncFrame(2, { seat: "Presenter", from: 14, to: 30, offset: 4,
    state: "doubtful", minute: 20, received: 21 });
  const w = await desk(open + step + clip, first + retraction);
  t.after(w.close);
  const report = await preview(w.input, 30);
  assert.equal(report.clips[0].status, "need_evidence");
  assert.equal(report.timing.segments[0].state, "doubtful");
  assert.equal(report.timing.segments[0].offset, null);
  assert.deepEqual(report.clips[0].timing[0], {
    sequence: 2, seat: "Presenter", result: "done", reported: 15, calibrated: null,
    segment: "doubtful", within: { reported: true, calibrated: null },
  });
});

test("contradictory offsets and overlapping windows cannot be trusted", async t => {
  const a = syncFrame(1, { seat: "Presenter", from: 14, to: 30, offset: 4,
    state: "sound", minute: 16, received: 17 });
  const b = syncFrame(2, { seat: "Presenter", from: 14, to: 30, offset: 6,
    state: "sound", minute: 16, received: 18 });
  let w = await desk(open + step + clip, a + b);
  t.after(w.close);
  let report = await preview(w.input, 30);
  assert.equal(report.timing.segments[0].state, "conflicted");
  assert.equal(report.clips[0].status, "need_evidence");

  const overlap = a + syncFrame(2, { seat: "Presenter", from: 16, to: 22, offset: 0,
    state: "sound", minute: 16, received: 18 });
  w = await desk(open + step + clip, overlap);
  report = await preview(w.input, 30);
  assert.equal(report.timing.segments.every(row => row.state === "conflicted"), true);
  assert.equal(report.clips[0].status, "need_evidence");
});

test("calibration material is independent of read chunking and survives sealing and replay", async t => {
  const material = syncFrame(1, { seat: "Presenter", from: 14, to: 30, offset: 4,
    state: "sound", minute: 16, received: 17 });
  const w = await desk(open + step + clip, material);
  t.after(w.close);
  const whole = await preview(w.input, 30);
  for (const width of [1, 7, 19, 4096]) {
    assert.deepEqual(await preview({ ...w.input, width }, 30), whole);
  }
  const sealed = w.get("sealed.json");
  await issue(w.input, 30, sealed);
  assert.equal((await verify(w.input, sealed)).verified, true);
});

test("sessions without any calibration still trust the seat minute as before", async t => {
  const w = await desk(open + step + clip, "");
  t.after(w.close);
  const report = await preview(w.input, 30);
  assert.equal(report.clips[0].status, "public");
  assert.deepEqual(report.clips[0].timing[0], {
    sequence: 2, seat: "Presenter", result: "done", reported: 15, calibrated: null,
    segment: "uncovered", within: { reported: true, calibrated: null },
  });
  assert.deepEqual(report.timing.placements.map(row => row.sequence), [2]);
});

test("calibration from an unknown seat is registered but never applied", async t => {
  const w = await desk(open + step + clip, syncFrame(1, {
    seat: "Ghost", from: 14, to: 30, offset: 4, state: "sound", minute: 16, received: 17,
  }));
  t.after(w.close);
  const report = await preview(w.input, 30);
  assert.equal(report.clips[0].status, "public");
  assert.deepEqual(report.timing.rejected.map(row => row.reason), ["seat_not_authorized"]);
  assert.deepEqual(report.timing.segments, []);
});

test("clock evidence reopens the exact operation and calibration bytes from any chunking", async t => {
  const material = syncFrame(1, { seat: "Presenter", from: 14, to: 30, offset: 4,
    state: "sound", minute: 16, received: 17 });
  const w = await desk(open + step + clip, material);
  t.after(w.close);
  const sealed = w.get("sealed.json");
  await issue({ ...w.input, width: 1 }, 30, sealed);
  const traced = await clockEvidence(sealed, w.input.manifest, "Demo");
  assert.equal(traced.operations.length, 1);
  assert.equal(traced.operations[0].wire, step);
  assert.equal(traced.operations[0].reported, 15);
  assert.equal(traced.operations[0].calibrated, 19);
  assert.equal(traced.calibration.length, 1);
  assert.equal(traced.calibration[0].records[0].wire, material);
  await assert.rejects(clockEvidence(sealed, w.input.manifest, "Other"), /missing session/);
});
