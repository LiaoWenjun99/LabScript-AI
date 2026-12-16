import * as THREE from "three";
import { OrbitControls } from "./vendor/OrbitControls.js";
import { buildLabware, setVolumes, buildSeal } from "./labware.js";
import { armDriver } from "./arm.js";
import { buildSpan8Pod } from "./span8.js";
import { buildPF400, hideStandIn, railClearance } from "./pf400.js";

window.addEventListener("error", e => {
  const s = document.getElementById("subtitle");
  if (s) { s.textContent = "load error: " + (e.message || e); s.style.color = "#fca5a5"; }
});

const COLOR = {
  base: 0x7c8794, Static1x1: 0x7c8794, Static1x3: 0x66707c,
  TipLoad1x1: 0x2f7f66, WashStation96: 0x3f6392, TrashLeftSlide: 0x8a4747,
  src: 0x38bdf8, dst: 0xfbbf24, tip: 0x34d399, wash: 0x60a5fa,
  trash: 0xf87171, at: 0xcbd5e1,
};

// Which simulated run to play. One trace per method; the page reloads on change,
// which is honest about the fact that every bit of scene state comes from the trace.
const RUNS = {
  mc96:  { file: "./run_trace.json",       label: "MC96 head + PF400" },
  span8: { file: "./run_trace_span8.json", label: "Span-8 cherry-pick" },
};
const askedRun = new URLSearchParams(location.search).get("run");
const runKey = RUNS[askedRun] ? askedRun : "mc96";

const [deck, trace, ALP, WORKCELL, SPECS] = await Promise.all([
  fetch("./deck_i7_multichannel.json").then(r => r.json()),
  fetch(RUNS[runKey].file).then(r => r.json()),
  fetch("./alp_positions.json").then(r => r.json()),
  fetch("./workcell_nus.json").then(r => r.json()),
  fetch("./labware_specs.json").then(r => r.json()),
]);
const P = deck.positions;

/** The one place deck millimetres, the .blend's metres and viewer world
 *  coordinates are reconciled. Everything else asks this. */
const FRAME = (() => {
  const cols = ALP.grid.column_x, rows = ALP.grid.row_y;
  const ps = P.filter(p => /^p\d+$/.test(p.id));
  const pxs = [...new Set(ps.map(p => Math.round(p.x * 100) / 100))].sort((a, b) => a - b);
  const pys = [...new Set(ps.map(p => Math.round(p.y * 100) / 100))].sort((a, b) => a - b);
  const sx = (pxs[1] - pxs[0]) / ((cols[1] - cols[0]) * 1000);
  const sz = (pys[1] - pys[0]) / ((rows[1] - rows[0]) * 1000);
  const sy = (sx + sz) / 2;
  return {
    sx, sy, sz,
    px: pxs[0] - cols[3] * 1000 * sx,
    pz: pys[pys.length - 1] + rows[0] * 1000 * sz,
    py: -(ALP.alps[0].top_z) * 1000 * sy - 4,
    // model metres -> viewer millimetres
    toWorld(bx, by, bz) {
      return new THREE.Vector3(bx * 1000 * sx + this.px,
                               bz * 1000 * sy + this.py,
                               -by * 1000 * sz + this.pz);
    },
  };
})();

// The simulator (biomek-tools/simulate_method.py) is the source of truth: it
// executed the method, tracked volumes and tip state, and wrote this trace.
const STEPS = trace.steps;
const DURATION = trace.duration;

const badge = document.getElementById("status");
badge.textContent = trace.status;
badge.className = "badge " + (trace.status === "pass" ? "pass"
                 : trace.status === "fail" ? "fail" : "unk");
document.getElementById("subtitle").textContent =
  `${trace.method} \u2014 ${STEPS.length} steps, ${DURATION.toFixed(1)}s, ` +
  `${trace.errors} error(s), ${trace.warnings} warning(s)`;

// ---- scene -----------------------------------------------------------------
const canvas = document.getElementById("canvas");
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.toneMapping = THREE.NeutralToneMapping;
renderer.toneMappingExposure = 0.92;
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x14181d);

/** The .blend's materials are PBR — "Biomek i7 steel" is metalness 0.80, and a
 *  metal with nothing to reflect renders black. So light the scene with an
 *  environment instead of lamps alone: a small emissive room, prefiltered. This
 *  is RoomEnvironment's trick, built inline so nothing extra is vendored. */
function studioEnvironment(r) {
  const room = new THREE.Scene();
  const geo = new THREE.BoxGeometry();
  geo.deleteAttribute("uv");
  const walls = new THREE.Mesh(geo, new THREE.MeshStandardMaterial(
    { side: THREE.BackSide, color: 0x2b323b, roughness: 1, metalness: 0 }));
  walls.scale.setScalar(12); room.add(walls);
  const panel = (hex, power, pos, scale) => {
    const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial(
      { color: 0x000000, emissive: hex, emissiveIntensity: power, roughness: 1 }));
    m.position.set(...pos); m.scale.set(...scale); room.add(m);
  };
  panel(0xffffff, 14, [ 0,  5.4,  0], [7.5, 0.3, 7.5]);   // soft box overhead
  panel(0xd3e2ff,  7, [-4.6, 2.0,  1.6], [0.3, 3.4, 5.0]); // cool from the left
  panel(0xffe6c8,  5, [ 4.6, 1.6, -1.8], [0.3, 3.0, 4.4]); // warm from the right
  panel(0xffffff,  3, [ 0,  1.2,  5.2], [6.0, 3.0, 0.3]);  // front fill
  const pmrem = new THREE.PMREMGenerator(r);
  const tex = pmrem.fromScene(room, 0.04).texture;
  pmrem.dispose(); geo.dispose();
  return tex;
}
scene.environment = studioEnvironment(renderer);
scene.environmentIntensity = 0.7;

const xs = P.map(p => p.x), ys = P.map(p => p.y);
const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
const spanX = Math.max(...xs) - Math.min(...xs);
const spanY = Math.max(...ys) - Math.min(...ys);

const camera = new THREE.PerspectiveCamera(42, 1, 10, 20000);
camera.position.set(cx, 920, cy + 1150);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(cx, 0, cy);
controls.enableDamping = true;

scene.add(new THREE.AmbientLight(0xffffff, 0.22));
const key = new THREE.DirectionalLight(0xffffff, 1.5);
key.position.set(cx - 600, 1400, cy - 400); scene.add(key);
const fill = new THREE.DirectionalLight(0x93b4d8, 0.45);
fill.position.set(cx + 700, 500, cy + 900); scene.add(fill);

const pad = 110;
const slab = new THREE.Mesh(
  new THREE.BoxGeometry(spanX + pad * 2.4, 16, spanY + pad * 2.4),
  new THREE.MeshStandardMaterial({ color: 0x252c35, roughness: 0.95, envMapIntensity: 0.15 }));
slab.position.set(cx, -8, cy); scene.add(slab);

const PLATE = { w: 127.76, d: 85.48 };
const tiles = new Map();
for (const p of P) {
  const wide = p.alpType === "Static1x3";
  const geo = new THREE.BoxGeometry(PLATE.w, 12, wide ? PLATE.d * 2.1 : PLATE.d);
  const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
    color: COLOR[p.alpType] ?? COLOR.base, roughness: 0.6, metalness: 0.15,
    emissive: 0x000000, envMapIntensity: 0.12 }));
  m.position.set(p.x, 6, p.y); m.userData = p;
  scene.add(m); tiles.set(p.id, m);
  const e = new THREE.LineSegments(new THREE.EdgesGeometry(geo),
    new THREE.LineBasicMaterial({ color: 0x0d1115 }));
  e.position.copy(m.position); scene.add(e);
  scene.add(label(p.name, p.x, 14, p.y));
}

function label(text, x, y, z) {
  const c = document.createElement("canvas");
  c.width = 256; c.height = 128;
  const g = c.getContext("2d");
  // Shrink to fit rather than clip: "MediaReservoir" does not fit at 62px.
  let size = 62;
  do {
    g.font = `bold ${size}px ui-sans-serif, system-ui, sans-serif`;
    if (g.measureText(text).width <= 236) break;
    size -= 3;
  } while (size > 20);
  g.textAlign = "center"; g.textBaseline = "middle";
  g.lineWidth = Math.max(5, size / 6); g.lineJoin = "round"; g.strokeStyle = "#0b0e12";
  g.strokeText(text, 128, 64);
  g.fillStyle = "#f2f6fa";
  g.fillText(text, 128, 64);
  const tex = new THREE.CanvasTexture(c); tex.anisotropy = 4;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial(
    { map: tex, transparent: true, depthTest: false, toneMapped: false }));
  sp.position.set(x, y, z); sp.scale.set(96, 48, 1);
  return sp;
}

// ---- UI --------------------------------------------------------------------
const stepsEl = document.getElementById("steps");
STEPS.forEach((s, i) => {
  const d = document.createElement("div");
  d.className = "step";
  const msgs = [...(s.errors ?? []).map(m => `<div class="msg e">${m}</div>`),
                ...(s.warnings ?? []).map(m => `<div class="msg w">${m}</div>`)].join("");
  if ((s.errors ?? []).length) d.classList.add("bad");
  d.innerHTML = `<span class="i">${i}</span><span><span class="k">${s.kind}</span>
                 <div class="d">${s.detail}</div>${msgs}</span>`;
  d.onclick = () => { setTime(s.t0 + 0.01); playing = false; btn.textContent = "Play"; };
  stepsEl.appendChild(d);
});
const stepEls = [...stepsEl.children];

let now = 0, playing = false, last = performance.now();
const btn = document.getElementById("play");
const scrub = document.getElementById("scrub");
const clock = document.getElementById("clock");
const stateEl = document.getElementById("state");
scrub.max = DURATION.toFixed(2);
btn.onclick = () => {
  playing = !playing;
  if (playing && now >= DURATION - 1e-3) now = 0;
  btn.textContent = playing ? "Pause" : "Play";
};
scrub.oninput = () => { setTime(parseFloat(scrub.value)); playing = false; btn.textContent = "Play"; };
function setTime(t) { now = Math.max(0, Math.min(DURATION, t)); apply(); }

function apply() {
  const i = STEPS.findIndex(s => now >= s.t0 && now < s.t1);
  const cur = i < 0 ? STEPS.length - 1 : i;
  for (const m of tiles.values()) {
    m.material.color.setHex(COLOR[m.userData.alpType] ?? COLOR.base);
    m.material.emissive.setHex(0x000000);
    m.position.y = 6;
  }
  const s = STEPS[cur];
  const mark = (ids, hex, lift = 13) => (ids ?? []).forEach(id => {
    const m = tiles.get(id); if (!m) return;
    m.material.color.setHex(hex); m.material.emissive.setHex(hex);
    m.material.emissiveIntensity = 0.7; m.position.y = lift;
  });
  mark(s.at, COLOR.at, 9);
  mark(s.src, COLOR.src); mark(s.dst, COLOR.dst);
  mark(s.tip, COLOR.tip); mark(s.wash, COLOR.wash); mark(s.trash, COLOR.trash);
  const st = s.state ?? {};
  const lw = Object.entries(st.labware ?? {})
    .map(([n, d]) => `${n} <b>${d.min === d.max ? d.min : d.min + "\u2013" + d.max} \u00b5L</b> @${d.pos.toUpperCase()}`)
    .join(" \u00b7 ");
  if (st.span8) {
    const s8 = st.span8;
    const per = (s8.load || []).map((v, i) => `${i + 1}:<b>${v}</b>`).join(" ");
    const w = (s.span8 && s.span8.wells || []).join(", ");
    stateEl.innerHTML =
      `Span-8 tips <b>${s8.tips ? "on pod" : "none"}</b>` +
      (s8.tips ? ` (${s8.tipClass || "?"}, ${s8.cap ?? "?"} \u00b5L)` : "") +
      ` \u00b7 probe \u00b5L ${per || "\u2014"}` +
      (w ? ` \u00b7 at <b>${w}</b>` : "") + (lw ? " \u00b7 " + lw : "");
  } else {
    stateEl.innerHTML = `tips <b>${st.tips ? "on pod" : "none"}</b>` +
      (st.tips ? ` \u00b7 in tips <b>${st.tipLoad ?? 0} \u00b5L</b>` : "") +
      (lw ? " \u00b7 " + lw : "");
  }
  stepEls.forEach((el, k) => el.classList.toggle("on", k === cur));
  stepEls[cur]?.scrollIntoView({ block: "nearest" });
  scrub.value = now.toFixed(2); clock.textContent = now.toFixed(1) + "s";
  applyPose();
}


// ---- labware and the devices around the deck -------------------------------
// Everything here is placed from the trace, so what you see is the simulated
// state: which plate is where, how much is in each well, and whether it is sealed.

const TILE_TOP = 13;                       // labware sits just clear of the tile

/** Where in the world is a location the trace names? */
function placeOf(at) {
  if (!at) return null;
  const [kind, val] = at;
  if (kind === "deck") {
    const t = tiles.get(val);
    return t ? new THREE.Vector3(t.userData.x, TILE_TOP, t.userData.y) : null;
  }
  if (kind === "device") {
    const nest = (WORKCELL.devices[val] || {}).nest;
    return nest ? FRAME.toWorld(nest[0], nest[1], nest[2]) : null;
  }
  return null;                              // gripper: resolved against the arm
}

// --- device nests: a marker and a label, so the arm's destinations are visible
const deviceMarks = new Map();
for (const [id, dev] of Object.entries(WORKCELL.devices)) {
  if (!dev.nest) continue;
  const at = FRAME.toWorld(dev.nest[0], dev.nest[1], dev.nest[2]);
  const g = new THREE.Group();
  const unknown = /unidentified/i.test(dev.confidence || "");
  const pad = new THREE.Mesh(
    new THREE.BoxGeometry(136, 3, 94),
    new THREE.MeshStandardMaterial({
      color: unknown ? 0x8a6d3b : 0x3f6392, roughness: 0.6, metalness: 0.1,
      transparent: true, opacity: 0.55, envMapIntensity: 0.2 }));
  g.add(pad);
  const ring = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(136, 3, 94)),
    new THREE.LineBasicMaterial({ color: unknown ? 0xe3b341 : 0x8ab4f8 }));
  g.add(ring);
  const short = (dev.label || id).replace(/^UNIDENTIFIED — /, "? ").split(",")[0];
  g.add(label(short, 0, 42, 0));
  g.position.copy(at);
  scene.add(g);
  deviceMarks.set(id, g);
}

// --- labware instances, built once from the specs ---------------------------
const lwNodes = new Map();                  // instance name -> { group, seal, spec }
function labwareFor(name, klass) {
  if (lwNodes.has(name)) return lwNodes.get(name);
  const spec = SPECS[klass];
  if (!spec) { console.warn(`no spec for labware class ${klass}`); return null; }
  const group = buildLabware(THREE, klass, spec);
  const seal = buildSeal(THREE, spec);
  seal.visible = false;
  group.add(seal);
  const tag = label(name, 0, spec.height_mm + 26, -spec.footprint_mm[1] / 2 - 8);
  tag.scale.set(62, 31, 1);
  group.add(tag);
  scene.add(group);
  const rec = { group, seal, spec, klass };
  lwNodes.set(name, rec);
  return rec;
}
// Tip boxes are deck furniture, not tracked instances; draw them from the trace.
const tipBoxState = (STEPS.find(s => (s.state || {}).tipBoxes &&
                                     Object.keys(s.state.tipBoxes).length) || {})
                    .state?.tipBoxes || {};
for (const [pid, klass] of Object.entries(tipBoxState)) {
  const rec = labwareFor(`tips@${pid}`, klass);
  const at = placeOf(["deck", pid]);
  if (rec && at) rec.group.position.copy(at);
}

/** Put every labware where the trace says it is at this step, with its volumes. */
function applyLabware(step, armPose) {
  const st = step.state || {};
  for (const [name, d] of Object.entries(st.labware || {})) {
    const rec = labwareFor(name, d.class);
    if (!rec) continue;
    let at = placeOf(d.at);
    if (armPose && armPose.plateName === name && armPose.plate) at = armPose.plate;
    if (at) rec.group.position.copy(at);
    // A plate in the jaws turns with the hand, which now points radially out from
    // the shoulder (see arm.js). Off the gripper it sits square to the deck, so
    // the yaw is blended over the lifted part of the carry rather than snapped on
    // at the moment of pick-up.
    rec.group.rotation.y = (armPose && armPose.plateName === name)
      ? (armPose.plateYaw || 0) : 0;
    rec.seal.visible = !!d.sealed;
    setVolumes(THREE, rec.group, d.wells);
  }
}

// ---- pod motion ------------------------------------------------------------
// The .blend ships a three-axis rig: "Biomek arm X" > "Biomek MC pod Y" >
// "Biomek MC96 head Z". We drive those three nodes straight from the trace, so
// the pod goes where the simulator says the step happened. Any view that has no
// rig (the schematic) gets the synthetic gantry built below instead.
const PARK = { x: Math.min(...xs) - 40, z: Math.min(...ys) - 30 };

function tileXZ(id) {
  const t = tiles.get(id);
  return t ? { x: t.userData.x, z: t.userData.y } : null;
}

/** Where does this step physically happen? null = nowhere (no pod work). */
function stepTarget(s) {
  for (const k of ["src", "dst", "tip", "trash", "wash"]) {
    const ids = s[k];
    if (ids && ids.length) {
      const p = tileXZ(ids[0]);
      if (p) return { ...p, act: k };
    }
  }
  return null;
}
const TGT = STEPS.map(stepTarget);
// Effective pod location per step: its own target, else park at the ends, else hold.
const EFF = [];
STEPS.forEach((s, i) => {
  if (TGT[i]) EFF[i] = TGT[i];
  else if (s.kind === "Start" || s.kind === "Finish") EFF[i] = PARK;
  else EFF[i] = EFF[i - 1] ?? PARK;
});

const ease = u => u * u * (3 - 2 * u);
const clamp01 = u => Math.max(0, Math.min(1, u));

/** Pod pose at time t: deck position, 0..1 dip, and whether tips are fitted. */
function poseAt(t) {
  let i = STEPS.findIndex(s => t >= s.t0 && t < s.t1);
  if (i < 0) i = STEPS.length - 1;
  const s = STEPS[i];
  const u = clamp01((t - s.t0) / Math.max(1e-6, s.t1 - s.t0));
  const from = i > 0 ? EFF[i - 1] : PARK, to = EFF[i];
  const k = ease(clamp01(u / 0.34));          // travel, then settle
  let dip = 0;
  if (TGT[i]) {
    if (u > 0.82)      dip = 1 - ease((u - 0.82) / 0.18);   // lift out
    else if (u > 0.48) dip = /Mix/i.test(s.kind)            // working depth
                             ? 0.55 + 0.45 * Math.cos((u - 0.48) / 0.34 * Math.PI * 6)
                             : 1;
    else if (u > 0.34) dip = ease((u - 0.34) / 0.14);        // descend
  }
  return {
    x: from.x + (to.x - from.x) * k,
    z: from.z + (to.z - from.z) * k,
    dip: clamp01(dip),
    tips: !!(s.state ?? {}).tips,
  };
}

// ---- Span-8 pod ------------------------------------------------------------
// A Span-8 step does not stamp a plate: it puts ONE probe in ONE named well, and
// the eight probes can hold eight different volumes. So this is solved per probe,
// from the well names the simulator wrote into the trace, and not from a tile
// centre the way the 96-tip head is.
const SPAN8_RUN = STEPS.some(s => s.span8);
const NOMINAL_PITCH = 9.0;    // ANSI/SLAS well pitch, used only when we have no wells

/** World x/z of each probe for one Span-8 step, or null if it places none. */
function span8Spots(step) {
  const s8 = step && step.span8;
  if (!s8) return null;
  const st = step.state || {};
  const n = (s8.wells || []).length;
  if (n && s8.labware && s8.labware_class && (s8.indices || []).length === n) {
    const rec = labwareFor(s8.labware, s8.labware_class);
    const base = placeOf((st.labware || {})[s8.labware]?.at) ||
                 placeOf(["deck", s8.position]);
    const wp = rec && rec.group.userData.wellPos;
    if (rec && base) {
      // Land near the bottom of the well, which is where a probe actually
      // pipettes from - resting on the rim looks like it is missing the plate.
      const top = TILE_TOP + 3;
      return s8.indices.map(ix => {
        const w = wp && wp[ix];
        return { x: base.x + (w ? w[0] : 0), z: base.z + (w ? w[1] : 0), land: top };
      });
    }
  }
  // Load Tips / Unload Tips name a position but no wells. Line the probes up over
  // it at the nominal pitch: honest about spacing, and it goes to the right tile.
  const t = s8.position ? tileXZ(s8.position) : null;
  if (!t) return null;
  const k = n || (st.span8 || {}).probes || 8;
  const half = (k - 1) * NOMINAL_PITCH / 2;
  return Array.from({ length: k }, (_, i) =>
    ({ x: t.x, z: t.z - half + i * NOMINAL_PITCH, land: TILE_TOP + 62 }));
}

const S8SPOT = STEPS.map(span8Spots);
// Hold the last known pattern across steps that place no probes, so the pod does
// not teleport home between an aspirate and the dispense that follows it.
const S8EFF = [];
STEPS.forEach((_s, i) => { S8EFF[i] = S8SPOT[i] || S8EFF[i - 1] || null; });

const S8_LIFT = 165;          // how far above the landing height the probes ride

/** Span-8 pose at time t: one entry per probe, plus tips and per-probe fill. */
function span8PoseAt(t) {
  let i = STEPS.findIndex(s => t >= s.t0 && t < s.t1);
  if (i < 0) i = STEPS.length - 1;
  const s = STEPS[i];
  const st = s.state || {};
  const s8st = st.span8 || null;
  const to = S8EFF[i], from = (i > 0 ? S8EFF[i - 1] : null) || to;
  if (!to) return { active: false, probes: [], tips: false, step: i };
  const u = clamp01((t - s.t0) / Math.max(1e-6, s.t1 - s.t0));
  const k = ease(clamp01(u / 0.34));
  let dip = 0;
  if (S8SPOT[i]) {                             // only dip on a step of its own
    if (u > 0.82)      dip = 1 - ease((u - 0.82) / 0.18);
    else if (u > 0.48) dip = /Mix/i.test(s.kind)
                             ? 0.55 + 0.45 * Math.cos((u - 0.48) / 0.34 * Math.PI * 6)
                             : 1;
    else if (u > 0.34) dip = ease((u - 0.34) / 0.14);
  }
  dip = clamp01(dip);
  const cap = (s8st && s8st.cap) || null;
  // The trace records state at the END of each step. Showing only that leaves a
  // dispense looking like it moved nothing: the tips are already empty by the time
  // the probes reach the well. So the fill is carried from the previous step's
  // reading to this one across the working part of the stroke, which is when the
  // liquid actually goes. Both ends are the simulator's numbers; only the ramp
  // between them is ours.
  const load = (s8st && s8st.load) || [];
  const was = (i > 0 ? ((STEPS[i - 1].state || {}).span8 || {}).load : null) || load;
  const flow = clamp01((u - 0.48) / 0.3);        // the 0.48..0.78 working window
  const probes = to.map((b, ix) => {
    const a = from[ix] || from[from.length - 1] || b;
    const land = a.land + (b.land - a.land) * k;
    return {
      x: a.x + (b.x - a.x) * k,
      z: a.z + (b.z - a.z) * k,
      y: land + S8_LIFT * (1 - dip),
      fill: (v => cap ? v / cap : (v > 0 ? 0.5 : 0))(
        S8SPOT[i] ? (was[ix] || 0) + ((load[ix] || 0) - (was[ix] || 0)) * flow
                  : (load[ix] || 0)),
    };
  });
  return { active: true, probes, tips: !!(s8st && s8st.tips), dip, step: i };
}

const drivers = [];
const armDrivers = [];
const HOVER = 130, ARC = 150, GRIP_Y = 26;

/** Where is the transfer arm, and is it carrying anything, at time t? */
// The first and last steps that give the arm something to do. Outside that span
// the arm is genuinely idle and belongs at rest; the problem is the BOUNDARY,
// where it used to snap from rest to its first target in a single frame (measured:
// a 753 mm jump). So it walks out of park over the step before its first move,
// and walks back in over the last step. 'blend' is how far along that walk it is.
const ARM_FIRST = STEPS.findIndex(s => s.arm);
const ARM_LAST = ARM_FIRST < 0 ? -1 : STEPS.length - 1 -
                 [...STEPS].reverse().findIndex(s => s.arm);

function armPoseAt(t) {
  let i = STEPS.findIndex(s => t >= s.t0 && t < s.t1);
  if (i < 0) i = STEPS.length - 1;
  const s = STEPS[i];
  const u0 = clamp01((t - s.t0) / Math.max(1e-6, s.t1 - s.t0));
  if (ARM_FIRST > 0 && i < ARM_FIRST) {
    // Before the arm's first job: at rest, then reaching out over the last step.
    if (i < ARM_FIRST - 1) return { carrying: null, plate: null, tcp: null };
    const at = placeOf(STEPS[ARM_FIRST].arm.from);
    if (!at) return { carrying: null, plate: null, tcp: null };
    return { carrying: null, plate: null, blend: ease(u0),
             tcp: at.clone().setY(at.y + GRIP_Y + HOVER) };
  }
  if (ARM_LAST >= 0 && i > ARM_LAST) {
    // After the last one: ease back to rest over the final step, then stay there.
    if (i < STEPS.length - 1) {
      const at = placeOf(STEPS[ARM_LAST].arm.to);
      return at ? { carrying: null, plate: null,
                    tcp: at.clone().setY(at.y + GRIP_Y + HOVER) }
                : { carrying: null, plate: null, tcp: null };
    }
    const at = placeOf(STEPS[ARM_LAST].arm.to);
    if (!at) return { carrying: null, plate: null, tcp: null };
    return { carrying: null, plate: null, blend: 1 - ease(u0),
             tcp: at.clone().setY(at.y + GRIP_Y + HOVER) };
  }
  if (!s.arm) {
    // Between moves: hover over wherever the last move finished.
    for (let k = i; k >= 0; k--) {
      if (STEPS[k].arm) {
        const at = placeOf(STEPS[k].arm.to);
        if (at) return { carrying: null, plate: null,
                         tcp: at.clone().setY(at.y + GRIP_Y + HOVER) };
        break;
      }
    }
    return { carrying: null, plate: null, tcp: null };     // park
  }
  const from = placeOf(s.arm.from), to = placeOf(s.arm.to);
  if (!from || !to) return { carrying: null, plate: null, tcp: null };
  const u = clamp01((t - s.t0) / Math.max(1e-6, s.t1 - s.t0));

  let plate, carrying = null, lift = 0, gripBlend = 0;
  // The trace records state at the END of a step, so the plate is already listed
  // at its destination the moment the move begins. Drive it from the pose for the
  // whole step, not just the carried part, or it teleports on the first frame.
  if (u < 0.25) {
    plate = from.clone();
  } else if (u < 0.82) {
    const k = ease((u - 0.25) / 0.57);
    plate = from.clone().lerp(to, k);
    lift = Math.sin(Math.PI * k) * ARC;
    plate.y += lift;
    carrying = s.arm.labware;
    // How much of the hand's yaw the plate has taken on. It is square to the deck
    // on a nest and square again on the next one, so it turns while it is in the
    // air - over the first and last 15% of the carry, which the lift arc covers.
    gripBlend = ease(clamp01(Math.min((u - 0.25) / 0.15, (0.82 - u) / 0.15)));
  } else {
    plate = to.clone();
  }
  // The gripper rides a little above the plate, and stands off before and after.
  const tcp = plate.clone();
  tcp.y += GRIP_Y;
  if (u < 0.12)      tcp.y += HOVER * (1 - ease(u / 0.12));
  else if (u > 0.90) tcp.y += HOVER * ease((u - 0.90) / 0.10);
  return { carrying, plate, tcp, step: i, plateName: s.arm.labware, gripBlend };
}

/** Find a node by its Blender name. GLTFLoader runs names through
 *  PropertyBinding.sanitizeNodeName, which turns every space into an
 *  underscore, so "Biomek arm X" arrives as "Biomek_arm_X". Match either. */
function node(root, name) {
  const hit = root.getObjectByName(name) || root.getObjectByName(name.replace(/\s/g, "_"));
  if (hit) return hit;
  const want = name.replace(/[\s_]+/g, " ").toLowerCase();
  let found = null;
  root.traverse(o => {
    if (!found && o.name && o.name.replace(/[\s_]+/g, " ").toLowerCase() === want) found = o;
  });
  return found;
}

/** Bind the rig inside a loaded .glb.
 *
 *  The joint axes are NOT assumed to line up with world axes: this model's i7 is
 *  rotated, so "arm X" local +x runs along world -x. Instead each joint is probed
 *  once at load time — nudge it, measure how far the head actually moved — and the
 *  two deck-plane axes are then solved as a 2x2 system. That copes with any
 *  rotation, mirroring or axis swap, and nothing is hard-coded to one export.
 */
function rigDriver(root) {
  const armX  = node(root, "Biomek arm X");
  const podY  = node(root, "Biomek MC pod Y");
  const headZ = node(root, "Biomek MC96 head Z");
  if (!armX || !podY || !headZ) return null;

  const rest = { ax: armX.position.x, pz: podY.position.z, hy: headZ.position.y };
  const originNow = () => {
    root.updateMatrixWorld(true);
    return headZ.getWorldPosition(new THREE.Vector3());
  };
  const H0 = originNow();
  const box = new THREE.Box3().setFromObject(headZ);   // rest extent, for the drop
  const mid = box.getCenter(new THREE.Vector3());

  const EPS = 0.05;
  const probe = set => { set(EPS); const p = originNow(); set(0); return p.sub(H0).divideScalar(EPS); };
  const ux = probe(d => { armX.position.x  = rest.ax + d; });   // world mm per local unit
  const uz = probe(d => { podY.position.z  = rest.pz + d; });
  const uy = probe(d => { headZ.position.y = rest.hy + d; });
  root.updateMatrixWorld(true);

  const det = ux.x * uz.z - uz.x * ux.z;
  if (!isFinite(det) || Math.abs(det) < 1e-9 || Math.abs(uy.y) < 1e-9) {
    console.warn("rig axes are degenerate; not driving it", { ux, uz, uy });
    return null;
  }
  // Offset from the head node's origin to the middle of the head, held constant.
  const off = { x: mid.x - H0.x, z: mid.z - H0.z };
  const drop = Math.max(0, box.min.y - 30);            // stop just above the labware

  const tipMesh = node(headZ, "Biomek MC96 12x8 hollow fitted tips");

  return {
    axes: { ux, uz, uy, det, drop },                   // exposed for the tests
    set(pose) {
      const wx = pose.x - off.x - H0.x, wz = pose.z - off.z - H0.z;
      armX.position.x  = rest.ax + (wx * uz.z - uz.x * wz) / det;
      podY.position.z  = rest.pz + (ux.x * wz - wx * ux.z) / det;
      headZ.position.y = rest.hy - (pose.dip * drop) / uy.y;
      if (tipMesh) tipMesh.visible = pose.tips;
    },
  };
}

/** A schematic gantry, so the deck-only view moves without a 13 MB download. */
function synthDriver() {
  const g = new THREE.Group();
  // Kept deliberately slight and see-through: in this view the labelled tiles are
  // the content, and the gantry is only there to show where the pod is.
  const frameMat = c => new THREE.MeshStandardMaterial({
    color: c, roughness: 0.5, metalness: 0.3, envMapIntensity: 0.3,
    transparent: true, opacity: 0.4, depthWrite: false });
  const solid = (c, rough) => new THREE.MeshStandardMaterial(
    { color: c, roughness: rough, metalness: 0.2, envMapIntensity: 0.4 });
  const beamZ = Math.min(...ys) - 190;
  const rear = new THREE.Mesh(new THREE.BoxGeometry(spanX + 420, 34, 44), frameMat(0x6b7684));
  rear.position.set(cx, 470, beamZ); g.add(rear);
  for (const sx of [-1, 1]) {
    const post = new THREE.Mesh(new THREE.BoxGeometry(44, 470, 44), frameMat(0x5c6672));
    post.position.set(cx + sx * (spanX + 420) / 2, 235, beamZ); g.add(post);
  }
  const arm = new THREE.Mesh(new THREE.BoxGeometry(62, 26, spanY + 380), frameMat(0x7d8795));
  arm.position.set(cx, 452, cy); g.add(arm);
  const head = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(128, 74, 96), solid(0x414b57, 0.55));
  body.position.y = 44; head.add(body);
  const nose = new THREE.Mesh(new THREE.BoxGeometry(136, 20, 102), solid(0xed9c44, 0.42));
  head.add(nose);
  const tipBlock = new THREE.Mesh(new THREE.BoxGeometry(118, 52, 82), solid(0xd5e1e4, 0.3));
  tipBlock.position.y = -38; head.add(tipBlock);
  const neck = new THREE.Mesh(new THREE.BoxGeometry(34, 300, 34), frameMat(0x5c6672));
  neck.position.y = 230; head.add(neck);
  g.add(head);
  scene.add(g);
  const TOP = 340, DROP = 280;
  return {
    group: g,
    set(pose) {
      arm.position.x = pose.x;
      head.position.set(pose.x, TOP - pose.dip * DROP, pose.z);
      tipBlock.visible = pose.tips;
    },
  };
}

const synth = synthDriver();
// The Span-8 pod is ours, not the model's: only raise it for a run that uses one.
const span8 = buildSpan8Pod(THREE, 8);
span8.group.visible = false;
scene.add(span8.group);
drivers.push(synth);

const S8_PARK = { x: PARK.x, z: PARK.z, dip: 0, tips: false };

function applyPose() {
  // On a Span-8 run the 96-tip head is not the pod doing the work, so it parks
  // instead of being dragged to wells it never visits. (The i7 Hybrid carries
  // both pods; only one of them moves per step.)
  const pose = SPAN8_RUN ? S8_PARK : poseAt(now);
  for (const d of drivers) d.set(pose);
  span8.set(SPAN8_RUN ? span8PoseAt(now) : { active: false, probes: [] });
  const ap = armPoseAt(now);
  for (const d of armDrivers) {
    if (!ap.tcp) { d.park(); continue; }
    // Part-way out of (or back into) rest: aim at a point on the way there, and
    // turn the hand over the whole ramp rather than letting it follow the moving
    // goal, which used to leave it still for most of the ramp and then sweep 180
    // degrees in a tenth of a second. See rampHeading in arm.js.
    const ramp = (ap.blend === undefined || !d.parkedTcp) ? 1 : ap.blend;
    const goal = ramp >= 1 ? ap.tcp : d.parkedTcp.clone().lerp(ap.tcp, ramp);
    d.reach(goal, ramp >= 1 ? undefined : d.rampHeading(ap.tcp, ramp));
  }
  // The hand's heading is only known once it has moved, so the plate's yaw is
  // taken from the arm after it reaches, not guessed before. three.js rotation.y
  // turns +x toward -z, so a world heading of g is a yaw of -g.
  if (ap.carrying && ap.gripBlend && armDrivers.length && armDrivers[0].gripperYaw)
    ap.plateYaw = -armDrivers[0].gripperYaw() * ap.gripBlend;
  const i = STEPS.findIndex(s => now >= s.t0 && now < s.t1);
  applyLabware(STEPS[i < 0 ? STEPS.length - 1 : i], ap);
}

// ---- optional geometry from the NUS .blend ---------------------------------
// Illustrative scenery. The .blend grid pitch (168 x 126 mm) differs from this deck
// export (145.8 x 104.14 mm), so every model is rescaled per axis and anchored with
// its 4th column on P1. The labelled tiles stay authoritative.
const SHELLS = {
  none:        null,
  tray:        { file: "./biomek_deckplate.glb", mb: 8.7 },
  machine:     { file: "./biomek_deck.glb",      mb: 13.5 },
  workstation: { file: "./workstation.glb",      mb: 26 },
};
const loaded = {};
const rigs = {};
const arms = {};
let busy = false;
const viewSel = document.getElementById("view");
const viewNote = document.getElementById("viewnote");

function deckBox() {
  const b = new THREE.Box3();
  for (const m of tiles.values()) b.expandByObject(m);
  return b;
}

/** Frame the camera on a box, the way the Opentrons viewer reframes per view. */
function frame(box) {
  const size = box.getSize(new THREE.Vector3());
  const mid = box.getCenter(new THREE.Vector3());
  const radius = Math.max(size.x, size.y, size.z) * 0.5;
  const dist = radius / Math.sin(THREE.MathUtils.degToRad(camera.fov * 0.5)) * 1.35;
  const dir = new THREE.Vector3(0.05, 0.62, 1).normalize();
  camera.position.copy(mid).addScaledVector(dir, dist);
  camera.near = Math.max(1, dist / 500);
  camera.far = dist * 12;
  camera.updateProjectionMatrix();
  controls.target.copy(mid);
  controls.update();
}

/** The .blend's own plate and tip-box blocks: generic, stateless, and replaced
 *  by spec-built labware that can show volumes. */
const GENERIC = /^Biomek[_ ](sample[_ ]plate|tip[_ ]box)/i;

function applyTransform(m, alp) {
  // glTF export already maps Blender Z-up to Y-up (gltf z = -blender y): no extra flip.
  m.scale.set(1000 * FRAME.sx, 1000 * FRAME.sy, 1000 * FRAME.sz);
  m.position.set(FRAME.px, FRAME.py, FRAME.pz);
  let hidden = 0;
  m.traverse(o => { if (GENERIC.test(o.name || "")) { o.visible = false; hidden++; } });
  if (hidden) console.info(`hid ${hidden} generic plate/tip-box block(s) from the .blend`);
  unsquashArm(m);
  rebuildArm(m);
  // Materials are left exactly as the .blend exported them: 17 named PBR
  // materials (i7 black / dark / steel / white / cream / orange / red / silver,
  // tip polymer, gripper stainless, clear polycarbonate at 13% alpha). The
  // polycarbonate being genuinely transparent is what lets you see the pod
  // working inside the enclosure.
}

/** Give the PF400 back its true proportions.
 *
 * applyTransform fits the whole .blend to this deck by scaling it PER AXIS
 * (0.868, 0.847, 0.827). That is fine for scenery. It is wrong for a robot:
 *
 *   - it removes 17% of the arm's reach (579 mm of PF400 renders as 478.5 mm), and
 *   - the arm root is rotated 90 deg about Y UNDER that scale, and a non-uniform
 *     scale applied outside a rotation is a shear - so the arm does not merely
 *     render small, it distorts as its joints turn.
 *
 * Scaling the arm node itself cannot fix the shear, because the parent's scale is
 * applied after the child's rotation either way. So we insert a node between them
 * whose scale cancels the per-axis fit and restores a uniform 1000 (metres to
 * millimetres, i.e. the real machine against a deck measured in real millimetres).
 * Its position is chosen so the arm does not MOVE: where the fit puts the robot in
 * the room is still the fit's business, only its size and squareness are ours.
 *
 * Deliberately left alone: the rail, benches and enclosure around it. Those are
 * scenery, they have no kinematics to distort, and un-scaling them would shift
 * every device nest the arm is calibrated against.
 */
function unsquashArm(m) {
  const armRoot = node(m, "Rail-mounted transfer arm") || node(m, "pf400__root");
  if (!armRoot || !armRoot.parent) return null;   // the deckplate and machine exports carry no arm
  const parent = armRoot.parent;
  const S = parent.scale, u = 1000;
  if (Math.abs(S.x - u) < 1e-6 && Math.abs(S.y - u) < 1e-6 && Math.abs(S.z - u) < 1e-6) return null;
  const p = armRoot.position.clone();
  const fix = new THREE.Group();
  fix.name = "pf400__uniform_scale_fix";
  fix.scale.set(u / S.x, u / S.y, u / S.z);
  // world = parent + S*(fix.pos + fix.scale*armPos); solve for world = parent + S*armPos
  fix.position.set(p.x * (S.x - u) / S.x, p.y * (S.y - u) / S.y, p.z * (S.z - u) / S.z);
  parent.add(fix);
  fix.add(armRoot);          // three.js keeps the child's LOCAL transform, which is what we want
  parent.updateMatrixWorld(true);
  console.info(`un-squashed the PF400: per-axis fit ${S.x.toFixed(1)}/${S.y.toFixed(1)}/` +
               `${S.z.toFixed(1)} -> uniform ${u}`);
  return fix;
}

/** Swap the .blend's labelled stand-in for a PF400 built to published dimensions.
 *
 * The stand-in's joint FRAMES are correct - they give 250/250/79 mm, which is the
 * 579 mm reach Brooks publishes - so this replaces only what is drawn, and the
 * kinematics, the calibration and every reach test are untouched by it. See
 * pf400.js for what is measured and what is a choice.
 */
function rebuildArm(m) {
  // The deckplate and machine exports carry no arm at all, which is not a fault.
  const armRoot = node(m, "Rail-mounted transfer arm") || node(m, "pf400__root");
  if (!armRoot) return null;
  const gone = hideStandIn(THREE, m, armRoot);
  const built = buildPF400(THREE, armRoot, node, s => console.info(s));
  if (!built) { console.warn("could not build the PF400 shell; keeping the stand-in");
                armRoot.traverse(o => { if (o.isMesh) o.visible = true; }); return null; }
  console.info(`replaced the stand-in PF400: hid ${gone.armMeshes} meshes ` +
               `(${gone.armTris} triangles, of which ${gone.decalTris} were printed text) ` +
               `and ${gone.scenery} photo-traced column meshes the enclosure was holding`);
  const col = armRoot.getObjectByName("pf400__column");
  // applyTransform has just rescaled the whole scene and nothing has flushed it,
  // so every world matrix below m is stale. railClearance compares world boxes
  // across the scene, which silently measures the unscaled model without this.
  m.updateMatrixWorld(true);
  const clear = railClearance(THREE, m, armRoot, col);
  if (clear && !clear.blocked && (isFinite(clear.min) || isFinite(clear.max))) {
    ARM_CLEAR_X = [clear.min, clear.max];
    const span = v => (isFinite(v) ? v.toFixed(0) + " mm" : "the rail's own end");
    console.info(`the column can travel from ${span(clear.min)} to ${span(clear.max)}; ` +
                 `${clear.count} scenery meshes stand in the rest of the rail, including ` +
                 `${clear.blockers.slice(0, 3).join(", ")}`);
  } else if (clear && clear.blocked) {
    console.warn("the park position itself is obstructed; leaving the carriage unconstrained");
  }
  return built;
}

// The stretch of rail the column can actually travel, measured at load from the
// scenery around it. Null until a view that contains the arm has been loaded.
let ARM_CLEAR_X = null;

async function setView(key) {
  const spec = SHELLS[key];
  for (const m of Object.values(loaded)) m.visible = false;
  slab.visible = (key === "none");
  // Only show the schematic gantry where the real one is absent.
  synth.group.visible = !rigs[key];
  if (!spec) { viewNote.textContent = ""; frame(deckBox()); return; }
  if (!loaded[key]) {
    if (busy) return;
    busy = true;
    viewNote.textContent = `loading ${spec.mb} MB\u2026`;
    try {
      const { GLTFLoader } = await import("./vendor/jsm/loaders/GLTFLoader.js");
      const alp = await (await fetch("./alp_positions.json")).json();
      const gltf = await new GLTFLoader().loadAsync(spec.file);
      applyTransform(gltf.scene, alp);
      loaded[key] = gltf.scene;
      scene.add(gltf.scene);
      const d = rigDriver(gltf.scene);
      if (d) { rigs[key] = d; drivers.push(d); }
      const cal = WORKCELL.calibration || {};
      const rail = (WORKCELL.arm || {}).rail || {};
      const a = armDriver(THREE, gltf.scene, node, {
        railShiftY_m: cal.rail_shift_y_m || 0,
        railMin_m: (rail.root_x_min ?? -1.3) - (WORKCELL.arm?.root?.[0] ?? -0.2),
        railMax_m: (rail.root_x_max ?? 0.9) - (WORKCELL.arm?.root?.[0] ?? -0.2),
        rmin_mm: (WORKCELL.arm?.planar_reach_m?.min ?? 0.079) * 1000,
        clearX_mm: ARM_CLEAR_X,
      });
      if (a) { arms[key] = a; armDrivers.push(a); }
      applyPose();
    } catch (e) {
      viewNote.textContent = "failed: " + e.message;
      viewSel.value = "none"; slab.visible = true; busy = false;
      return;
    }
    busy = false;
  }
  if (viewSel.value !== key) return;      // user changed it while loading
  loaded[key].visible = true;
  synth.group.visible = !rigs[key];
  viewNote.textContent = "";
  const box = new THREE.Box3().setFromObject(loaded[key]);
  box.union(deckBox());
  frame(box);
}

const runSel = document.getElementById("run");
runSel.value = runKey;
runSel.addEventListener("change", () => {
  const u = new URL(location.href);
  u.searchParams.set("run", runSel.value);
  location.href = u.toString();          // one trace per page: rebuild from scratch
});
document.getElementById("span8note").hidden = !SPAN8_RUN;

viewSel.addEventListener("change", () => setView(viewSel.value));
document.getElementById("reset").addEventListener("click", () => setView(viewSel.value));

function loop(ts) {
  const dt = (ts - last) / 1000; last = ts;
  if (playing) {
    now += dt;
    if (now >= DURATION) { now = DURATION; playing = false; btn.textContent = "Play"; }
    apply();
  }
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== w || canvas.height !== h) {
    renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
  }
  controls.update(); renderer.render(scene, camera);
  requestAnimationFrame(loop);
}
window.__dbg = { THREE, scene, camera, controls, renderer, slab, tiles, shells: loaded,
                 rigs, arms, synth, poseAt, armPoseAt, placeOf, FRAME,
                 lwNodes, deviceMarks, EFF, TGT, now: () => now,
                 runKey, RUNS, STEPS, SPAN8_RUN, span8, span8PoseAt, span8Spots,
                 S8SPOT, S8EFF, setTime, tileXZ, NOMINAL_PITCH };
apply();
setView(viewSel.value);          // frame whatever view the page opened on
requestAnimationFrame(loop);
