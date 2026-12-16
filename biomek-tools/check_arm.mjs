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
// Since the arm was rebuilt (biomek-viewer/pf400.js) this also pins the SHELL:
// that the .blend's labelled stand-in is really gone, that the gripper fingers
// are drawn at Brooks' 146 mm, and that a carried plate is actually inside the
// jaws rather than floating near them. Those were all true-by-inspection before,
// which is exactly how they would rot.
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

// ------------------------------------------------------------------- shell
const BROOKS_FINGER_MM = 146.0;   // Brooks PF400: standard servo-gripper finger
const PLATE_W_MM = 85.48;         // ANSI/SLAS 1-2004 microplate width

const shell = await pg.evaluate(() => {
  const d = window.__dbg, T = d.THREE, V = T.Vector3;
  let armRoot = null;
  d.shells.workstation.traverse(o => {
    if (!armRoot && /^Rail.mounted/i.test(o.name || "")) armRoot = o; });
  const built = new Set();
  armRoot.traverse(o => { if (/^pf400__shell_/.test(o.name || "")) o.traverse(c => built.add(c)); });
  let standInVisible = 0, decals = 0, newMeshes = 0;
  armRoot.traverse(o => {
    if (!o.isMesh) return;
    if (built.has(o)) { if (o.visible) newMeshes++; return; }
    if (!o.visible) return;
    standInVisible++;
    if (/_label$|_number$/.test(o.name || "")) decals++;
  });
  let scenery = 0;
  d.shells.workstation.traverse(o => {
    if (o.isMesh && /^(Long_column|Photographed_visible_vertical)/.test(o.name || "") && o.visible)
      scenery++;
  });
  // The fingers, measured in the wrist's own frame so the numbers are the
  // designed millimetres and not a world bounding box at some pose.
  let wrist = null;
  d.shells.workstation.traverse(o => { if (o.name === "pf400__j4_wrist") wrist = o; });
  const fing = [];
  armRoot.traverse(o => {
    if (!/^pf400__finger_(left|right)$/.test(o.name || "") || !o.visible) return;
    o.geometry.computeBoundingBox();
    const bb = o.geometry.boundingBox, sz = bb.getSize(new V());
    fing.push({ name: o.name, len: +sz.x.toFixed(1), thick: +sz.y.toFixed(1),
                tall: +sz.z.toFixed(1), y: +o.position.y.toFixed(2) });
  });
  return { standInVisible, decals, newMeshes, scenery, fing };
});

check("the .blend's stand-in PF400 is no longer drawn",
      shell.standInVisible === 0 && shell.decals === 0,
      `${shell.standInVisible} stand-in meshes still visible, ${shell.decals} of them printed text`);
check("the enclosure's photo-traced column, which never travelled with the arm, is gone too",
      shell.scenery === 0, `${shell.scenery} still visible`);
check("a rebuilt PF400 is drawn in its place",
      shell.newMeshes > 30, `${shell.newMeshes} meshes`);
check("gripper fingers are drawn at Brooks' standard finger length",
      shell.fing.length === 2 && shell.fing.every(f => Math.abs(f.len - BROOKS_FINGER_MM) < 1),
      shell.fing.map(f => `${f.name} ${f.len}x${f.thick}x${f.tall} mm`).join(", ") || "none found");
const jaw = shell.fing.length === 2
  ? Math.abs(shell.fing[0].y - shell.fing[1].y) - shell.fing[0].thick : NaN;
check("the jaw opens onto an ANSI/SLAS plate with a little clearance, not a lot",
      jaw > PLATE_W_MM + 1 && jaw < PLATE_W_MM + 8,
      `${jaw.toFixed(2)} mm jaw against an ${PLATE_W_MM} mm plate`);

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

// -------------------------------------------------------- hand and payload
// A second pass, driven through setTime so the labware is placed the way the
// page places it. The first pass deliberately drives arm.reach() by hand to pin
// the solver; this one pins what the viewer actually shows.
const held = await pg.evaluate(() => {
  const d = window.__dbg, T = d.THREE, V = T.Vector3;
  const a = d.arms.workstation;
  let wrist = null;
  d.shells.workstation.traverse(o => { if (o.name === "pf400__j4_wrist") wrist = o; });
  const rows = [];
  const DUR = d.STEPS[d.STEPS.length - 1].t1, N = 900;
  let prevYaw = null;
  for (let i = 0; i <= N; i++) {
    const t = DUR * i / N;
    d.setTime(t);
    const ap = d.armPoseAt(t);
    const yaw = a.gripperYaw();
    let dYaw = null;
    if (prevYaw !== null) {
      const dd = yaw - prevYaw;
      dYaw = Math.abs(Math.atan2(Math.sin(dd), Math.cos(dd))) * 180 / Math.PI;
    }
    prevYaw = yaw;
    let inJaw = null, plateYaw = null;
    const rec = ap.plateName ? d.lwNodes.get(ap.plateName) : null;
    if (rec) {
      wrist.updateWorldMatrix(true, false);
      const p = wrist.worldToLocal(rec.group.getWorldPosition(new V()));
      inJaw = [p.x * 1000, p.y * 1000, p.z * 1000].map(v => +v.toFixed(1));
      plateYaw = rec.group.rotation.y;
    }
    rows.push({ t: +t.toFixed(3), dYaw: dYaw === null ? null : +dYaw.toFixed(2),
                carrying: !!ap.carrying, grip: +(ap.gripBlend || 0).toFixed(3),
                yaw: +yaw.toFixed(4), plateYaw: plateYaw === null ? null : +plateYaw.toFixed(4),
                inJaw });
  }
  return rows;
});

// The hand's turn, sampled at the 60 fps the page actually draws at rather than
// at whatever rate a test loop happens to use. A coarse sample cannot tell a
// sweep from a jump: it steps over the 158 mm band either side of the rail line
// that the turn happens in, and reports a clean 180 degrees either way.
const yawRun = await pg.evaluate(() => {
  const d = window.__dbg, a = d.arms.workstation;
  const DUR = d.STEPS[d.STEPS.length - 1].t1;
  let prev = null, worst = 0, at = 0;
  // The hand must leave park and come back to it at the heading the rig REST
  // pose holds, or it snaps there however smooth the rest of the run is.
  let exitFirst = null, returnLast = null;
  for (let t = 0; t <= DUR; t += 1 / 60) {
    d.setTime(t);
    const ap = d.armPoseAt(t);
    const y = a.gripperYaw();
    if (prev !== null) {
      const dd = y - prev;
      const step = Math.abs(Math.atan2(Math.sin(dd), Math.cos(dd))) * 180 / Math.PI;
      if (step > worst) { worst = step; at = t; }
    }
    prev = y;
    if (ap.tcp && ap.blend !== undefined) {
      if (ap.blend < 0.02 && exitFirst === null) exitFirst = y;
      if (ap.blend < 0.02) returnLast = y;
    }
  }
  return { worst: +worst.toFixed(2), at: +at.toFixed(2),
           parkedYaw: +a.parkedYaw.toFixed(4),
           exitFirst: exitFirst === null ? null : +exitFirst.toFixed(4),
           returnLast: returnLast === null ? null : +returnLast.toFixed(4) };
});

// The column is about a metre tall and travels with the carriage, so the rail is
// only usable where the column has somewhere to be. In this cell it is not usable
// along its whole length: the shelving tower and its instruments stand on the
// rail's line from x = 1622 mm. Before the carriage was taught that, serving a
// device put a metre of column through a shelf, an XPeel and a tray tunnel.
const clash = await pg.evaluate(() => {
  const d = window.__dbg, T = d.THREE, V = T.Vector3, a = d.arms.workstation;
  let armRoot = null, col = null;
  d.shells.workstation.traverse(o => {
    if (!armRoot && /^Rail.mounted/i.test(o.name || "")) armRoot = o; });
  armRoot.traverse(o => { if (o.name === "pf400__column") col = o; });
  const mine = new Set(); armRoot.traverse(o => mine.add(o));
  const scen = [];
  d.shells.workstation.traverse(o => {
    if (o.isMesh && o.visible && !mine.has(o))
      scen.push({ n: o.name, b: new T.Box3().setFromObject(o) });
  });
  const hits = [];
  for (const s of d.STEPS) {
    if (!s.arm) continue;
    for (const k of ["from", "to"]) {
      const p = d.placeOf(s.arm[k]); if (!p) continue;
      a.reach(p.clone().setY(p.y + 26));
      const cb = new T.Box3().setFromObject(col);
      for (const o of scen) if (o.b.intersectsBox(cb)) hits.push(`${s.arm[k].join(":")} -> ${o.n}`);
    }
  }
  a.park();
  return { hits, scen: scen.length };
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

// The hand used to be driven as a third IK joint, which left a redundant degree
// of freedom for the solver to wander in: measured at 214 degrees between two
// adjacent frames, with two flips across +/-180. It is an orientation joint now.
check("the hand never jumps: its busiest turn at 60 fps (was 214 deg in one frame)",
      yawRun.worst < 25, `${yawRun.worst} deg between frames, at t=${yawRun.at}`);
const degOf = r => Math.abs(Math.atan2(Math.sin(r), Math.cos(r))) * 180 / Math.PI;
check("the hand leaves park at the heading the rig rests at, so it cannot snap there",
      yawRun.exitFirst !== null && degOf(yawRun.exitFirst - yawRun.parkedYaw) < 1,
      `ramp starts at ${(yawRun.exitFirst * 180 / Math.PI).toFixed(1)} deg, ` +
      `rest pose holds ${(yawRun.parkedYaw * 180 / Math.PI).toFixed(1)} deg`);
check("and it comes back to that same heading at the end of the run",
      yawRun.returnLast !== null && degOf(yawRun.returnLast - yawRun.parkedYaw) < 1,
      `ends at ${(yawRun.returnLast * 180 / Math.PI).toFixed(1)} deg`);

check("the column never travels into the scenery (it used to, at every device)",
      clash.hits.length === 0,
      clash.hits.length ? `${clash.hits.length} clashes, e.g. ${clash.hits.slice(0, 4).join("; ")}`
                        : `clear at every target, against ${clash.scen} scenery meshes`);

// A plate is only held if it is between the fingers. Measured in the wrist's own
// frame: x is along the hand, y across the jaw, z the grip plane.
const JAW_HALF = PLATE_W_MM / 2 + 1.5;
const carried = held.filter(r => r.carrying && r.inJaw);
const outside = carried.filter(r => Math.abs(r.inJaw[0] - 79) > 15 ||
                                    Math.abs(r.inJaw[1]) > JAW_HALF ||
                                    Math.abs(r.inJaw[2] + 26) > 10);
check("every carried plate is actually between the fingers, not floating near them",
      carried.length > 0 && outside.length === 0,
      outside.length ? `${outside.length}/${carried.length} frames outside the jaw, ` +
        `first ${JSON.stringify(outside[0].inJaw)} mm` : `${carried.length} carried frames, all in the jaw`);

// three.js rotation.y turns +x toward -z, so a hand heading of g is a plate yaw
// of -g. Only checked where the blend is complete; it is eased in deliberately.
const gripped = held.filter(r => r.grip > 0.999 && r.plateYaw !== null);
const askew = gripped.filter(r =>
  Math.abs(Math.atan2(Math.sin(r.plateYaw + r.yaw), Math.cos(r.plateYaw + r.yaw))) > 0.02);
check("a plate in the jaws turns with the hand",
      gripped.length > 0 && askew.length === 0,
      askew.length ? `${askew.length}/${gripped.length} frames askew` : `${gripped.length} frames aligned`);
const onNest = held.filter(r => !r.carrying && r.plateYaw !== null);
check("a plate off the gripper sits square to the deck",
      onNest.length > 0 && onNest.every(r => Math.abs(r.plateYaw) < 1e-9),
      `${onNest.length} frames, worst |yaw| ` +
      Math.max(...onNest.map(r => Math.abs(r.plateYaw))).toExponential(1));

check("no page errors", errs.length === 0, errs.join(" | ") || "clean");

console.log("PASS (" + ok.length + ")");
for (const l of ok) console.log("  ok   " + l);
if (fail.length) { console.log("FAIL (" + fail.length + ")"); for (const l of fail) console.log("  FAIL " + l); }
console.log(fail.length ? "RESULT: FAILURES" : "RESULT: ALL CHECKS PASS");
process.exit(fail.length ? 1 : 0);
