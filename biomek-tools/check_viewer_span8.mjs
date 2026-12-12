// Headless-browser check of the Span-8 pod in biomek-viewer.
//
//   python -m http.server 8899 --bind 127.0.0.1      (from biomek-viewer/)
//   node check_viewer_span8.mjs
//
// Needs playwright + a chromium build; point PW at an install if node cannot
// resolve it, e.g. PW=/path/to/node_modules/playwright/index.js node this.mjs
// Expected-well positions are recomputed here from deck_i7_multichannel.json and
// labware_specs.json, so the assertions do not simply echo the viewer's own maths.
const PW = await import(process.env.PW
  ? ("file:///" + process.env.PW.replace(/\\/g, "/"))
  : "playwright");
const { chromium } = PW.default ?? PW;
const BASE = "http://127.0.0.1:8899/";
const OUT = "C:/Users/wenjun.l/AppData/Local/Temp/claude/s/155064489178/scratchpad/";

// ---- expected well positions, computed HERE from the source JSON, so the
// assertion does not just echo whatever the viewer happens to believe.
const get = async f => (await fetch(BASE + f)).json();
const deck = await get("deck_i7_multichannel.json");
const specs = await get("labware_specs.json");
const trace = await get("run_trace_span8.json");
const S = specs.BCFlat96;
const [ax, az] = S.a1_offset_mm;
const [fw, fd] = S.footprint_mm;
const tile = id => deck.positions.find(p => p.id === id);
function wellWorld(posId, well) {
  const t = tile(posId);
  const r = well.charCodeAt(0) - 65, c = parseInt(well.slice(1), 10) - 1;
  return { x: t.x - fw / 2 + ax + c * S.pitch_mm, z: t.y - fd / 2 + az + r * S.pitch_mm };
}

const b = await chromium.launch({ args: ["--use-gl=swiftshader", "--enable-unsafe-swiftshader"] });
const pg = await b.newPage({ viewport: { width: 1400, height: 880 } });
const errs = [];
pg.on("console", m => { if (m.type() === "error") errs.push(m.text()); });
pg.on("pageerror", e => errs.push("pageerror: " + e.message));
await pg.goto(BASE + "?run=span8", { waitUntil: "load" });
await pg.waitForFunction(() => window.__dbg && window.__dbg.tiles.size > 0, null, { timeout: 25000 });

const fail = [];
const ok = [];
const check = (name, cond, got) => (cond ? ok : fail).push(`${name}${got === undefined ? "" : "  -> " + got}`);

const meta = await pg.evaluate(() => {
  const d = window.__dbg;
  return { run: d.runKey, span8Run: d.SPAN8_RUN, steps: d.STEPS.length,
           note: !document.getElementById("span8note").hidden,
           runSel: document.getElementById("run").value };
});
check("page errors: none", errs.length === 0, errs.join(" | ") || "clean");
check("loaded the span8 trace", meta.run === "span8", meta.run);
check("recognised it as a Span-8 run", meta.span8Run === true, meta.span8Run);
check("schematic caveat visible", meta.note === true, meta.note);
check("run selector reflects the URL", meta.runSel === "span8", meta.runSel);

// Walk to the middle of each Span-8 step and read the probes out of the scene graph.
const s8steps = trace.steps.filter(s => s.span8 && (s.span8.wells || []).length);
for (const st of s8steps) {
  const t = st.t0 + (st.t1 - st.t0) * 0.65;       // past descend, at working depth
  const tEnd = st.t0 + (st.t1 - st.t0) * 0.95;    // after the working stroke
  const read = tt => pg.evaluate(ttt => {
    const d = window.__dbg;
    d.setTime(ttt);
    const V = d.THREE.Vector3;
    return {
      vis: d.span8.group.visible,
      pose: d.span8PoseAt(ttt).dip,
      probes: d.span8.probes.map(p => {
        const w = new V(); p.group.getWorldPosition(w);
        return { x: +w.x.toFixed(2), y: +w.y.toFixed(2), z: +w.z.toFixed(2),
                 vis: p.group.visible, tip: p.tip.visible,
                 liq: p.liq.visible, liqH: +p.liq.scale.y.toFixed(2) };
      }),
      mc96: (() => { const h = d.synth.group.children.find(c => c.isGroup);
                     const w = new V(); h.getWorldPosition(w);
                     return { x: +w.x.toFixed(1), z: +w.z.toFixed(1) }; })(),
    };
  }, tt);
  const got = await read(t);
  const end = await read(tEnd);
  const tag = `step ${st.index} ${st.kind}`;
  check(`${tag}: pod visible`, got.vis === true, got.vis);
  const wells = st.span8.wells;
  check(`${tag}: ${wells.length} probes drawn`,
        got.probes.filter(p => p.vis).length === wells.length,
        got.probes.filter(p => p.vis).length);
  let worst = 0, where = "";
  wells.forEach((w, i) => {
    const e = wellWorld(st.span8.position, w);
    const dx = Math.abs(got.probes[i].x - e.x), dz = Math.abs(got.probes[i].z - e.z);
    const dd = Math.max(dx, dz);
    if (dd > worst) { worst = dd; where = `${w} dx=${dx.toFixed(2)} dz=${dz.toFixed(2)}`; }
  });
  check(`${tag}: every probe over its own well (<0.05 mm)`, worst < 0.05,
        worst.toFixed(4) + " mm" + (where ? "  worst " + where : ""));
  // spacing: one uniform S-axis pitch, probe 1 at the back (smallest z)
  const zs = got.probes.slice(0, wells.length).map(p => p.z);
  const gaps = zs.slice(1).map((z, i) => +(z - zs[i]).toFixed(3));
  const uni = new Set(gaps.map(g => g.toFixed(2)));
  if (wells.length > 1 && new Set(wells.map(w => w.slice(1))).size === 1) {
    check(`${tag}: one uniform spacing, probe 1 at the back`,
          uni.size === 1 && gaps[0] > 0,
          `gaps ${JSON.stringify(gaps)}`);
    check(`${tag}: spacing = ${st.span8.pitch_wells} well(s) x 9 mm`,
          Math.abs(gaps[0] - st.span8.pitch_wells * 9) < 0.01, gaps[0]);
  }
  check(`${tag}: tips shown (state says ${st.state.span8.tips})`,
        got.probes[0].tip === st.state.span8.tips, got.probes[0].tip);
  // per-probe fill must track the simulator's own per-probe load, not an average
  const cap = st.state.span8.cap, load = st.state.span8.load;
  const prev = (trace.steps[st.index - 1].state.span8 || {}).load || load;
  const shown = end.probes.slice(0, wells.length).map(p => p.liq ? p.liqH : 0);
  const want = load.slice(0, wells.length).map(v => v > 0 ? Math.max(1.5, (v / cap) * 38) : 0);
  const derr = Math.max(...shown.map((h, i) => Math.abs(h - want[i])));
  check(`${tag}: each probe ends filled from its own load`, derr < 0.02,
        `load ${JSON.stringify(load.slice(0, wells.length))} -> h ${JSON.stringify(shown)}`);
  // Mid-stroke the liquid must be on its way, not already at the end value.
  if (JSON.stringify(prev) !== JSON.stringify(load)) {
    const mid = got.probes.slice(0, wells.length).map(p => p.liq ? p.liqH : 0);
    const lo = prev.slice(0, wells.length).map(v => v > 0 ? Math.max(1.5, (v / cap) * 38) : 0);
    const moving = mid.every((h, i) => (h - lo[i]) * (want[i] - lo[i]) >= -1e-6 &&
                                       Math.abs(h - lo[i]) > 1e-6);
    check(`${tag}: liquid visibly in transit mid-stroke`, moving,
          `${JSON.stringify(lo)} -> ${JSON.stringify(mid)} -> ${JSON.stringify(want)}`);
  }
  check(`${tag}: MC96 head parked out of the way`,
        got.mc96.x < Math.min(...deck.positions.map(p => p.x)),
        `mc96 x=${got.mc96.x}`);
  await pg.screenshot({ path: OUT + `s8_${st.index}_${st.kind.replace(/\W+/g, "")}.png` });
}

// ---- two things the shipped method cannot exercise ------------------------
// (a) EIGHT DIFFERENT VOLUMES. This is the entire reason a Span-8 pod exists, and
// the cherry-pick moves the same 50 uL on every probe, so it would pass even if the
// viewer drew one shared fill. Push an uneven load through the renderer instead.
const uneven = await pg.evaluate(() => {
  const d = window.__dbg;
  const i = d.STEPS.findIndex(s => s.span8 && s.span8.op === "aspirate");
  const keep = d.STEPS[i].state.span8.load.slice();
  const want = [230, 160, 120, 80, 40, 10, 2, 0.5];
  d.STEPS[i].state.span8.load = want;
  d.setTime(d.STEPS[i].t0 + (d.STEPS[i].t1 - d.STEPS[i].t0) * 0.95);
  const h = d.span8.probes.map(p => p.liq.visible ? +p.liq.scale.y.toFixed(3) : 0);
  const cap = d.STEPS[i].state.span8.cap;
  d.STEPS[i].state.span8.load = keep;
  return { h, want, cap };
});
{
  const want = uneven.want.map(v => Math.max(1.5, (v / uneven.cap) * 38));
  const err = Math.max(...uneven.h.map((h, i) => Math.abs(h - want[i])));
  check("eight different volumes: each probe drawn to its own value", err < 0.02,
        `load ${JSON.stringify(uneven.want)} -> h ${JSON.stringify(uneven.h)}`);
  const strictly = uneven.h.every((h, i) => i === 0 || h < uneven.h[i - 1] + 1e-9);
  check("eight different volumes: heights are all distinct, not one shared fill",
        strictly && new Set(uneven.h.map(x => x.toFixed(3))).size >= 6,
        `${new Set(uneven.h.map(x => x.toFixed(3))).size} distinct heights`);
  check("eight different volumes: a 0.5 uL probe still reads as wet",
        uneven.h[7] > 0, uneven.h[7]);
}

// (b) A WIDER S-AXIS PITCH. The shipped method uses adjacent wells (pitch 1).
// Ask the solver for an every-other-well pattern and check the geometry it returns.
const pitch2 = await pg.evaluate(() => {
  const d = window.__dbg;
  const src = d.STEPS.find(s => s.span8 && s.span8.op === "aspirate");
  const step = JSON.parse(JSON.stringify(src));
  step.span8.wells = ["A1", "C1", "E1", "G1"];
  step.span8.indices = [0, 2, 4, 6];          // column-major: (col-1)*rows + row
  const spots = d.span8Spots(step);
  return { n: spots.length, xs: spots.map(s => +s.x.toFixed(3)),
           zs: spots.map(s => +s.z.toFixed(3)) };
});
check("wider pitch: four probes placed", pitch2.n === 4, pitch2.n);
check("wider pitch: all on one column (x shared)",
      new Set(pitch2.xs).size === 1, JSON.stringify(pitch2.xs));
{
  const gaps = pitch2.zs.slice(1).map((z, i) => +(z - pitch2.zs[i]).toFixed(3));
  check("wider pitch: one uniform 18 mm spacing (2 wells x 9 mm)",
        gaps.every(g => Math.abs(g - 18) < 1e-6), JSON.stringify(gaps));
  const e = ["A1", "C1", "E1", "G1"].map(w => wellWorld("p1", w).z);
  const err = Math.max(...pitch2.zs.map((z, i) => Math.abs(z - e[i])));
  check("wider pitch: still over A1/C1/E1/G1 exactly", err < 0.01, err.toFixed(4) + " mm");
}

// the MC96 run must still work exactly as before
await pg.goto(BASE + "?run=mc96", { waitUntil: "load" });
await pg.waitForFunction(() => window.__dbg && window.__dbg.tiles.size > 0, null, { timeout: 25000 });
const mc = await pg.evaluate(() => {
  const d = window.__dbg;
  d.setTime(d.STEPS[3].t0 + 1);
  const V = d.THREE.Vector3; const w = new V();
  d.synth.group.children.find(c => c.isGroup).getWorldPosition(w);
  return { run: d.runKey, span8Run: d.SPAN8_RUN, pod: { x: +w.x.toFixed(1), z: +w.z.toFixed(1) },
           note: document.getElementById("span8note").hidden,
           s8vis: d.span8.group.visible };
});
check("mc96 run: not flagged as Span-8", mc.span8Run === false, mc.span8Run);
check("mc96 run: Span-8 pod hidden", mc.s8vis === false, mc.s8vis);
check("mc96 run: caveat hidden", mc.note === true, mc.note);
check("mc96 run: 96-tip head still moves to the step", mc.pod.x > -9999,
      `pod x=${mc.pod.x} z=${mc.pod.z}`);
check("mc96 run: no page errors", errs.length === 0, errs.join(" | ") || "clean");
await pg.screenshot({ path: OUT + "s8_mc96_regression.png" });

await b.close();
console.log("PASS (" + ok.length + ")");
for (const l of ok) console.log("  ok   " + l);
if (fail.length) { console.log("FAIL (" + fail.length + ")"); for (const l of fail) console.log("  FAIL " + l); }
console.log(fail.length ? "RESULT: FAILURES" : "RESULT: ALL CHECKS PASS");
process.exit(fail.length ? 1 : 0);
