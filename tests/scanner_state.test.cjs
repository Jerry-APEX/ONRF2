// Camera-state regression checks without hardware. Run: node --test tests/scanner_state.test.cjs
const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");

function setup() {
  let stamp = 0,
    current = "",
    canRead = true,
    decoded = 0;
  const context = {
    window: {},
    document: {
      hidden: false,
      createElement: () => ({ getContext: () => ({}) }),
    },
    performance: { now: () => stamp },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync("static/scanner.js", "utf8"), context);
  const calls = [];
  const video = { readyState: 4, currentTime: 0, pause() {}, videoWidth: 1000, videoHeight: 1000 };
  const camera = new context.window.TicketCamera({
    video,
    onRead: async (value) => calls.push(value),
    onState: () => {},
    canRead: () => canRead,
  });
  camera.running = true;
  camera.generation = 1;
  camera.lastFrameAt = 0;
  camera.lastVideoTime = -1;
  camera.decodeCanvas = () => {
    decoded++;
    return current;
  };
  return {
    camera,
    calls,
    video,
    window: context.window,
    get decoded() {
      return decoded;
    },
    set ready(value) {
      canRead = value;
    },
    async step(value, advance = 200, frozen = false) {
      stamp += advance;
      current = value;
      if (!frozen) video.currentTime += advance / 1000;
      await camera.tick(stamp, 1);
    },
  };
}

test("A stationary QR does not resubmit after eight seconds; removal re-arms it", async () => {
  const fixture = setup();
  for (let i = 0; i < 60; i++) await fixture.step("sample");
  assert.deepEqual(fixture.calls, ["sample"]);
  for (let i = 0; i < 13; i++) await fixture.step("");
  await fixture.step("sample");
  await fixture.step("sample");
  assert.deepEqual(fixture.calls, ["sample", "sample"]);
});

test("A slow verification followed by one empty frame does not release the QR latch", async () => {
  const fixture = setup();
  await fixture.step("sample");
  await fixture.step("sample");
  await fixture.step("", 15000);
  await fixture.step("sample");
  await fixture.step("sample");
  assert.deepEqual(fixture.calls, ["sample"]);
});

test("Two tickets in frame are each submitted once, without alternating", async () => {
  const fixture = setup();
  for (const value of ["A", "A", "A", "A", "B", "B", "A", "A", "B", "B", "A", "A"]) await fixture.step(value);
  assert.deepEqual(fixture.calls, ["A", "B"]);
});

test("A code leaving view for one frame needs two fresh consecutive frames", async () => {
  const fixture = setup();
  for (const value of ["A", "", "A", "B", "A"]) await fixture.step(value);
  assert.deepEqual(fixture.calls, []);
});

test("A latched ticket re-arms independently after leaving view", async () => {
  const fixture = setup();
  for (const value of ["A", "A", "B", "B"]) await fixture.step(value);
  for (let i = 0; i < 13; i++) await fixture.step("B");
  await fixture.step("A");
  await fixture.step("A");
  assert.deepEqual(fixture.calls, ["A", "B", "A"]);
});

test("Only a centred, large enough code counts as the presented ticket", async () => {
  const fixture = setup();
  const square = (x, y, size) => [
    { x, y }, { x: x + size, y }, { x: x + size, y: y + size }, { x, y: y + size },
  ];
  const code = (rawValue, x, y, size) => ({ rawValue, cornerPoints: square(x, y, size) });
  const pick = (codes) => fixture.camera.pickDetected(codes);
  assert.equal(pick([code("edge", 900, 900, 90)]), "");
  assert.equal(pick([code("distant", 480, 480, 40)]), "");
  assert.equal(pick([code("presented", 400, 400, 200)]), "presented");
  assert.equal(pick([code("edge", 900, 20, 90), code("presented", 400, 400, 200)]), "presented");
  assert.equal(pick([code("near", 250, 250, 150), code("centre", 420, 420, 160)]), "centre");
  assert.equal(pick([{ rawValue: "no-corners" }]), "");
});

test("A frozen stream restarts once, then reports a camera error", async () => {
  const fixture = setup();
  const states = [];
  fixture.camera.onState = (state) => states.push(state);
  fixture.camera.start = async () => {
    states.push("restart");
    fixture.camera.running = true;
    fixture.camera.generation = 1;
    fixture.camera.resetWatchdog();
  };
  for (let i = 0; i < 23; i++) await fixture.step("", 200, true);
  assert.ok(states.includes("restart"));
  assert.ok(!states.includes("error"));
  for (let i = 0; i < 23; i++) await fixture.step("", 200, true);
  assert.equal(states.at(-1), "error");
  assert.equal(fixture.camera.running, false);
});

test("A pause in ticks, such as a locked phone, is not treated as a frozen stream", async () => {
  const fixture = setup();
  await fixture.step("", 200);
  await fixture.step("", 60000, true);
  await fixture.step("", 200, true);
  assert.equal(fixture.camera.running, true);
});

const entry = (firstTime, checkedAt, gate = "GATE A", user = "staff") => ({
  result: "ALREADY SCANNED",
  checked_at: checkedAt,
  ticket: { first_time: firstTime, first_gate: gate, first_user: user },
});
const T0 = "2026-12-01T10:00:00+00:00";
const after = (seconds) => new Date(Date.parse(T0) + seconds * 1000).toISOString();

test("A retry needs the server's exact successful request replay", () => {
  const memory = new (setup().window.ScanMemory)();
  memory.noteInterrupted("code", 1000);
  const response = { ...entry(T0, after(20)), result: "ACCESS GRANTED", replayed: true };
  const outcome = memory.classify("code", response, 21000, "GATE A", "staff");
  assert.equal(outcome.kind, "recovered");
});

test("Another phone at the same gate and account never produces a recovered green result", () => {
  const memory = new (setup().window.ScanMemory)();
  memory.noteInterrupted("code", 1000);
  assert.equal(memory.classify("code", entry(T0, after(1)), 2000, "GATE A", "staff").kind, "duplicate");
});

test("A retry stays a duplicate if the entry predates the interrupted attempt", () => {
  const memory = new (setup().window.ScanMemory)();
  memory.noteInterrupted("code", 1000);
  const outcome = memory.classify("code", entry(T0, after(600)), 21000, "GATE A", "staff");
  assert.equal(outcome.kind, "duplicate");
});

test("A retry stays a duplicate if another gate or account made the entry", () => {
  const memory = new (setup().window.ScanMemory)();
  memory.noteInterrupted("code", 1000);
  assert.equal(memory.classify("code", entry(T0, after(5), "GATE B"), 6000, "GATE A", "staff").kind, "duplicate");
  memory.noteInterrupted("code", 1000);
  assert.equal(memory.classify("code", entry(T0, after(5), "GATE A", "admin"), 6000, "GATE A", "staff").kind, "duplicate");
});

test("An interrupted attempt expires, and never outlives the next definite answer", () => {
  const memory = new (setup().window.ScanMemory)();
  memory.noteInterrupted("code", 0);
  assert.equal(memory.classify("code", entry(T0, after(130)), 130000, "GATE A", "staff").kind, "duplicate");
  memory.noteInterrupted("other", 0);
  assert.equal(memory.classify("other", { result: "ACCESS DENIED" }, 1000, "GATE A", "staff").kind, "other");
  assert.equal(memory.classify("other", entry(T0, after(1)), 2000, "GATE A", "staff").kind, "duplicate");
});

test("A rescan of this phone's recent grant is a warning only within the window", () => {
  const memory = new (setup().window.ScanMemory)();
  const granted = { result: "ACCESS GRANTED", checked_at: T0, ticket: { first_time: T0 } };
  assert.equal(memory.classify("code", granted, 0, "GATE A", "staff").kind, "granted");
  const repeat = memory.classify("code", entry(T0, after(5)), 5000, "GATE A", "staff");
  assert.equal(repeat.kind, "repeat");
  assert.equal(repeat.seconds, 5);
  assert.equal(memory.classify("code", entry(T0, after(31)), 31000, "GATE A", "staff").kind, "duplicate");
});

test("An entry made elsewhere is never softened by this phone's history", () => {
  const memory = new (setup().window.ScanMemory)();
  assert.equal(memory.classify("code", entry(T0, after(1)), 1000, "GATE A", "staff").kind, "duplicate");
});

test("Frozen video frames are skipped and manual verification pauses recognition", async () => {
  const fixture = setup();
  await fixture.step("sample");
  const count = fixture.decoded;
  await fixture.camera.tick(400, 1);
  assert.equal(fixture.decoded, count);
  fixture.ready = false;
  await fixture.step("other");
  await fixture.step("other");
  assert.equal(fixture.decoded, count);
  fixture.ready = true;
  await fixture.step("other");
  await fixture.step("other");
  assert.deepEqual(fixture.calls, ["other"]);
});
