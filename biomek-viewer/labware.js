/** Labware drawn from the SLAS standard in labware_specs.json, not from boxes.
 *
 *  One group per labware instance: a body, the well bores, and a liquid column
 *  per well whose height comes from the simulator's volume for that well. The
 *  .blend's own generic plate/tip-box blocks are hidden in favour of these,
 *  because these carry state and those cannot.
 */

/** Beckman indexes a 96-well plate column-major: A1..H1, then A2..H2.
 *  So well (row r, col c) is at index c*rows + r. */
export function wellIndex(r, c, rows) { return c * rows + r; }

const TAU = Math.PI * 2;

function mat(THREE, hex, rough, metal, opts = {}) {
  return new THREE.MeshStandardMaterial({
    color: new THREE.Color(hex), roughness: rough, metalness: metal,
    envMapIntensity: 0.45, ...opts });
}

export function buildLabware(THREE, klass, spec) {
  const g = new THREE.Group();
  g.name = `labware:${klass}`;
  const [fw, fd] = spec.footprint_mm;
  const h = spec.height_mm;
  const body = mat(THREE, spec.body_colour || "#e6ecf2", 0.45, 0.05);
  // Well walls are translucent polystyrene, as a real plate is — an opaque bore
  // reads as a black hole and hides the very thing the trace is here to show.
  const dark = mat(THREE, "#9fb0c4", 0.25, 0.0,
                   { transparent: true, opacity: 0.30, side: THREE.DoubleSide,
                     depthWrite: false });
  const liqMat = mat(THREE, spec.liquid_colour || "#38bdf8", 0.2, 0.0,
                     { emissive: new THREE.Color(spec.liquid_colour || "#38bdf8"),
                       emissiveIntensity: 0.22 });

  // A real open-topped tray: four walls and a floor. A solid box would seal the
  // wells inside it, which is exactly what made the first version useless — you
  // could not see the liquid the simulator had just put there.
  const T = 2.6;
  const wall = (w, d, x, z) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), body);
    m.position.set(x, h / 2, z);
    g.add(m);
  };
  wall(fw, T, 0, -fd / 2 + T / 2);
  wall(fw, T, 0, fd / 2 - T / 2);
  wall(T, fd - 2 * T, -fw / 2 + T / 2, 0);
  wall(T, fd - 2 * T, fw / 2 - T / 2, 0);
  const floorH = spec.kind === "tipbox" ? 3.0 : 1.8;
  const floor = new THREE.Mesh(new THREE.BoxGeometry(fw, floorH, fd), body);
  floor.position.y = floorH / 2;
  g.add(floor);
  const skirt = new THREE.Mesh(new THREE.BoxGeometry(fw + 0.6, 2.2, fd + 0.6), body);
  skirt.position.y = 1.1; g.add(skirt);

  let liquid = null, capacity = 0, count = 1;

  if (spec.kind === "plate96" || spec.kind === "tipbox") {
    const { rows, cols, pitch_mm: pitch } = spec;
    const [ax, az] = spec.a1_offset_mm;
    count = rows * cols;
    const isTips = spec.kind === "tipbox";
    const bore = isTips ? spec.tip_dia_mm : spec.well_dia_mm;
    const depth = isTips ? spec.tip_length_mm : spec.well_depth_mm;
    capacity = isTips ? spec.tip_volume_ul : spec.well_volume_ul;

    const holeGeo = isTips
      ? new THREE.ConeGeometry(bore / 2, depth, 10, 1, true)
      : new THREE.CylinderGeometry(bore / 2, bore / 2 * 0.94, depth, 14, 1, true);
    const holes = new THREE.InstancedMesh(holeGeo, isTips ? body : dark, count);
    holes.frustumCulled = false;
    holes.renderOrder = 2;                 // after the liquid inside them

    const liqGeo = new THREE.CylinderGeometry(bore / 2 * 0.9, bore / 2 * 0.86, 1, 14);
    liquid = new THREE.InstancedMesh(liqGeo, liqMat, count);
    liquid.frustumCulled = false;
    liquid.renderOrder = 1;
    liquid.count = 0;                    // nothing in it until the trace says so
    if (isTips) liquid.visible = false;  // a tip box holds tips, never liquid

    const m = new THREE.Matrix4(), pos = [];
    for (let c = 0; c < cols; c++) {
      for (let r = 0; r < rows; r++) {
        // A1 is the back-left well: +x across the columns, +z toward the operator.
        const x = -fw / 2 + ax + c * pitch;
        const z = -fd / 2 + az + r * pitch;
        const i = wellIndex(r, c, rows);
        pos[i] = [x, z];
        m.makeTranslation(x, isTips ? h + depth / 2 - 6 : h - depth / 2 + 0.6, z);
        holes.setMatrixAt(i, m);
      }
    }
    holes.instanceMatrix.needsUpdate = true;
    g.add(holes, liquid);
    g.userData.wellPos = pos;
    g.userData.wellFloor = h - depth;
    g.userData.wellDepth = depth;
    g.userData.bore = bore;
  } else if (spec.kind === "reservoir") {
    const [tw, td] = spec.trough_mm;
    const depth = spec.trough_depth_mm;
    capacity = spec.well_volume_ul;
    count = 1;
    const trough = new THREE.Mesh(new THREE.BoxGeometry(tw, depth, td), dark);
    trough.renderOrder = 2;
    trough.position.y = h - depth / 2 + 0.1;
    g.add(trough);
    liquid = new THREE.Mesh(new THREE.BoxGeometry(tw - 2, 1, td - 2), liqMat);
    g.add(liquid);
    g.userData.troughFloor = h - depth;
    g.userData.troughDepth = depth;
  }

  g.userData.spec = spec;
  g.userData.liquid = liquid;
  g.userData.capacity = capacity;
  g.userData.count = count;
  g.userData.height = h;
  return g;
}

/** Push the simulator's volumes into the geometry. `wells` is the trace array. */
export function setVolumes(THREE, g, wells) {
  const spec = g.userData.spec, liquid = g.userData.liquid;
  if (!liquid || !wells || !wells.length) return;
  const cap = g.userData.capacity || 1;

  if (spec.kind === "reservoir") {
    const frac = Math.max(0, Math.min(1, (wells[0] || 0) / cap));
    const d = g.userData.troughDepth, floor = g.userData.troughFloor;
    const hh = Math.max(0.01, frac * (d - 1.5));
    liquid.scale.y = hh;
    liquid.position.y = floor + hh / 2 + 0.6;
    liquid.visible = frac > 1e-6;
    return;
  }
  if (spec.kind === "tipbox") {              // tips are present or not, not partly full
    liquid.count = 0;
    return;
  }
  const m = new THREE.Matrix4();
  const pos = g.userData.wellPos, floor = g.userData.wellFloor, d = g.userData.wellDepth;
  let n = 0;
  for (let i = 0; i < pos.length; i++) {
    const v = wells[i] ?? wells[0] ?? 0;
    const frac = Math.max(0, Math.min(1, v / cap));
    if (frac <= 1e-6) continue;
    const hh = Math.max(0.05, frac * (d - 0.8));
    const [x, z] = pos[i];
    m.makeScale(1, hh, 1);
    m.setPosition(x, floor + hh / 2 + 0.3, z);
    liquid.setMatrixAt(n++, m);
  }
  liquid.count = n;
  liquid.instanceMatrix.needsUpdate = true;
}

/** A lid drawn when the trace says the plate carries a heat seal. */
export function buildSeal(THREE, spec) {
  const [fw, fd] = spec.footprint_mm;
  const m = new THREE.MeshStandardMaterial({
    color: new THREE.Color("#c7d2e0"), roughness: 0.2, metalness: 0.55,
    transparent: true, opacity: 0.75, envMapIntensity: 0.8 });
  const seal = new THREE.Mesh(new THREE.BoxGeometry(fw - 3, 0.5, fd - 3), m);
  seal.position.y = spec.height_mm + 0.3;
  return seal;
}
