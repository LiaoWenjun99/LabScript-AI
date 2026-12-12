// Headless-browser check of the PF400 arm in biomek-viewer: it measures the
// rig's real geometry and then audits the motion the viewer actually draws.
//
//   python -m http.server 8899 --bind 127.0.0.1      (from biomek-viewer/)
//   node check_arm.mjs
//
// Needs playwright + a chromium build; point PW at an install if node cannot
// resolve it, e.g. PW=/path/to/node_modules/playwright/index.js node this.mjs
//
// Why this is committed rather than left as a one-off measurement: the figures
// under workcell_nus.json -> calibration.measured are INPUTS to the simulator's
// reach check (biomek-tools/workcell.py). If they cannot be re-derived they are
// magic numbers, so this script re-derives them and asserts them.
//
// The motion audit mirrors applyPose() exactly, blend included. An earlier
// version called arm.reach(pose.tcp) directly, which audited a path the viewer
// never draws and reported a fix as a regression. The defect metric is a
// DISCONTINUITY -- the gripper moves less than 5 mm between frames while some
// joint swings more than 8 degrees -- not raw miss, because a large miss during
// the lead-in ramp is deliberate travel, not a solver fault.
const PW = await import(process.env.PW
  ? ("file:///" + process.env.PW.replace(/\\/g, "/"))
  : "playwright");
const { chromium } = PW.default ?? PW;
const BASE = "http://127.0.0.1:8899/";

const fail = [];
const ok = [];
const check = (name, cond, got) => (cond ? ok : fail).push(`${name}${got === undefined ? "" : "  -> " + got}`);

// The numbers this asserts, and where each comes from.
const BROOKS_REACH_MM = 579.0;   // Brooks PF400 datasheet: standard reach with gripper
const SHOULDER_DECK_Y = 1082.9;  // probed; recorded in workcell_nus.json
const P5 = { x: 403.9, y: 572.04 };               // deck_i7_multichannel.json
const FRONT_ROW_GAP_MM = SHOULDER_DECK_Y - P5.y;  // 510.9

const b = await chromium.launch({ args: ["--use-gl=swiftshader", "--enable-unsafe-swiftshader"] });
const pg = await b.newPage({ viewport: { width: 1200, height: 760 } });
const errs = [];
pg.on("pageerror", e => errs.push(e.message));
await pg.goto(BASE + "?run=mc96", { waitUntil: "load" });
await pg.waitForFunction(() => window.__dbg && window.__dbg.tiles.size > 0, null, { timeout: 25000 });
// The PF400 driver is only built for the full workstation view.
await pg.evaluate(() => {
  const v = document.getElementById("view");
  v.value = "workstation"; v.dispatchEvent(new Event("change"));
});
await pg.waitForFunction(() => window.__dbg.arms.workstation, null, { timeout: 180000 });

// ---------------------------------------------------------------- geometry
const geo = await pg.evaluate(() => {
  const d = window.__dbg, a = d.arms.workstation, V = d.THREE.Vector3;
  let sh = null;
  d.shells.workstation.traverse(o => {
    const n = (o.name || "").toLowerCase();
    if (!sh && n.includes("urdf") && n.endsWith("j2_shoulder")) sh = o;
  });
  const at = () => { const p = sh.getWorldPosition(new V()); return [+p.x.toFixed(2), +p.z.toFixed(2)]; };
  // The rail runs along deck x, so the shoulder's deck z must not move with the
  // carriage. Sample it parked and at both ends of the deck's front row.
  a.park();                                         const parked = at();
  a.reach(new V(403.9, 900, 572.04));               const overP5 = at();
  a.reach(new V(1132.88, 900, 572.04));             const overP30 = at();
  a.park();
  const place = w => { const p = d.placeOf(w); return [+p.x.toFixed(2), +p.z.toFixed(2)]; };
  return {
    maxPlanar: +a.maxPlanar.toFixed(2), parked, overP5, overP30,
    devices: Object.fromEntries(["sealer", "peeler", "green_unit", "white_unit"]
      .map(k => [k, place(["device", k])])),
    deckRows: [572.04, 467.9, 363.76, 259.62, 155.48],
  };
});

check("arm reach measures Brooks' published standard reach with gripper",
      Math.abs(geo.maxPlanar - BROOKS_REACH_MM) < 0.5, `${geo.maxPlanar} mm vs ${BROOKS_REACH_MM} mm`);
check("shoulder sits where workcell_nus.json says it was probed",
      Math.abs(geo.parked[1] - SHOULDER_DECK_Y) < 0.5, `deck y ${geo.parked[1]}`);
check("shoulder's deck y is invariant under carriage travel (the rail is x only)",
      geo.parked[1] === geo.overP5[1] && geo.parked[1] === geo.overP30[1],
      `${geo.parked[1]} / ${geo.overP5[1]} / ${geo.overP30[1]}`);
check("the carriage really does track the target's x",
      Math.abs(geo.overP5[0] - 403.9) < 1 && Math.abs(geo.overP30[0] - 1132.88) < 1,
      `x ${geo.overP5[0]} and ${geo.overP30[0]}`);
check("deck front row is inside reach, with the margin the journal claims",
      FRONT_ROW_GAP_MM < BROOKS_REACH_MM && Math.abs(FRONT_ROW_GAP_MM - 510.9) < 0.2,
      `${FRONT_ROW_GAP_MM.toFixed(1)} mm gap, ${(BROOKS_REACH_MM - FRONT_ROW_GAP_MM).toFixed(1)} mm spare`);
check("deck row 2 is genuinely out of reach (so the check is not vacuous)",
      SHOULDER_DECK_Y - geo.deckRows[1] > BROOKS_REACH_MM,
      `${(SHOULDER_DECK_Y - geo.deckRows[1]).toFixed(1)} mm gap`);
for (const [k, p] of Object.entries(geo.devices)) {
  const gap = Math.abs(p[1] - SHOULDER_DECK_Y);
  check(`device nest in reach: ${k}`, gap < BROOKS_REACH_MM, `${gap.toFixed(1)} mm gap in deck y`);
}

// ------------------------------------------------------------------ motion
const run = await pg.evaluate(() => {
  const d = window.__dbg, a = d.arms.workstation;
  const V = d.THREE.Vector3, Q = d.THREE.Quaternion;
  const joints = ["j2_shoulder", "j3_elbow", "j4_wrist"].map(k => {
    let node = null;
    d.shells.workstation.traverse(o => {
      const nm = (o.name || "").toLowerCase();
      if (!node && nm.includes("urdf") && nm.endsWith(k)) node = o;
    });
    return node;
  });
  const out = [];
  const DUR = d.STEPS[d.STEPS.length - 1].t1;
  const N = 1400;
  for (let i = 0; i <= N; i++) {
    const t = DUR * i / N;
    const ap = d.armPoseAt(t);
    let miss = null, parked = true;
    if (ap.tcp) {
      // mirror applyPose exactly, blend included
      const goal = (ap.blend === undefined || ap.blend >= 1 || !a.parkedTcp)
        ? ap.tcp : a.parkedTcp.clone().lerp(ap.tcp, ap.blend);
      a.reach(goal);
      miss = a.tcpWorld().distanceTo(ap.tcp);   // honest: miss against the REAL target
      parked = false;
    } else { a.park(); }
    const tw = a.tcpWorld();
    out.push({ t: +t.toFixed(3), miss: miss === null ? null : +miss.toFixed(2), parked,
               step: ap.step ?? null, carrying: ap.carrying || null,
               q: joints.map(n => (n ? n.quaternion.clone() : new Q())).map(q => [q.x, q.y, q.z, q.w]),
               tcp: [+tw.x.toFixed(1), +tw.y.toFixed(1), +tw.z.toFixed(1)] });
  }
  return out;
});
await b.close();

const dist = (a, c) => Math.hypot(a[0] - c[0], a[1] - c[1], a[2] - c[2]);
const quatAngle = (a, c) => {
  const dot = Math.min(1, Math.abs(a[0] * c[0] + a[1] * c[1] + a[2] * c[2] + a[3] * c[3]));
  return 2 * Math.acos(dot) * 180 / Math.PI;
};

const jumps = [];
const parkExits = [];
for (let i = 1; i < run.length; i++) {
  const p = run[i - 1], c = run[i];
  const dt = dist(p.tcp, c.tcp);
  const dq = Math.max(...p.q.map((q, k) => quatAngle(q, c.q[k])));
  if (dt < 5 && dq > 8) jumps.push(`t=${c.t} gripper ${dt.toFixed(1)} mm but joint ${dq.toFixed(1)} deg`);
  if (p.parked && !c.parked) parkExits.push(dt);
}
const live = run.filter(r => r.miss !== null).map(r => r.miss).sort((a, c) => a - c);
const median = live[Math.floor(live.length / 2)];
// Settled miss: the last frame of each contiguous carry, i.e. the moment the
// plate has arrived at its destination. Grouping by step instead would miss it,
// because 'carrying' goes null well before the step boundary does.
const settled = [];
for (let i = 1; i < run.length; i++) {
  if (run[i].carrying && !run[i + 1]?.carrying) settled.push(run[i].miss);
}

check("no solver discontinuity anywhere in the run (was 34, worst 18.8 deg)",
      jumps.length === 0, jumps.length ? jumps.slice(0, 3).join("; ") : "0 in 1400 frames");
check("the gripper does not teleport on leaving park (was 753 mm)",
      parkExits.every(d => d < 20), parkExits.map(d => d.toFixed(1) + " mm").join(", ") || "never parked");
check("median miss across the run is zero", median < 0.5, `${median.toFixed(2)} mm`);
check("every carry settles on its target", settled.length > 0 && settled.every(m => m < 0.5),
      settled.length + " carries, worst " + Math.max(...settled).toFixed(2) + " mm");
check("no page errors", errs.length === 0, errs.join(" | ") || "clean");

console.log("PASS (" + ok.length + ")");
for (const l of ok) console.log("  ok   " + l);
if (fail.length) { console.log("FAIL (" + fail.length + ")"); for (const l of fail) console.log("  FAIL " + l); }
console.log(fail.length ? "RESULT: FAILURES" : "RESULT: ALL CHECKS PASS");
process.exit(fail.length ? 1 : 0);
