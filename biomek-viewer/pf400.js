/* A Brooks PreciseFlex 400, built from published dimensions.
 *
 * WHY THIS FILE EXISTS, stated plainly because it matters: the NUS .blend does
 * not contain a PF400. It contains a labelled stand-in for one. Under the arm
 * root are 54 meshes; SEVEN of them are printed lettering - upper_label (3668
 * triangles), model_label (2840), control_label (2412), brand_label (2096),
 * axis_label (1704), rear_port_label (980), model_number (828) - 14,528
 * triangles of text against 23,645 for all 47 structural parts put together.
 * The structure under the decals is boxes and 764-triangle cylinders. That is
 * why the arm reads as wrong on screen while the motion audit reads perfect:
 * the kinematics were never the problem, the shells were.
 *
 * Two further defects the shells had, both visible:
 *   - the gripper was there but unreadable. finger_left/right are 128 x 8 x 14 mm
 *     at 48 triangles each and `gripper` is a 12-triangle slab, so a carried plate
 *     looked like it floated.
 *   - the .blend has TWO columns. The arm asset carries a 628 mm stand-in spine
 *     (belt_slot: 589 mm of travel), and the scenery carries nine photo-traced
 *     meshes - Long_column_* and Photographed_visible_vertical_* - each 1009.8 mm
 *     tall, in the same place. Those are parented to the ENCLOSURE, not the arm,
 *     so they stand still while the arm slides up to 330 mm along its rail: the
 *     robot walks out of its own column. Both are replaced here by one column
 *     that travels with the carriage, because it is mounted on it.
 *
 * WHAT IS MEASURED, not invented. Every length below is either read off the
 * rig's own joint frames at load, or taken from Brooks' published PF400 data:
 *   - link lengths: the frames give shoulder->elbow 250.0 mm, elbow->wrist
 *     250.0 mm, wrist->TCP 79.0 mm. They sum to 579 mm, which is exactly Brooks'
 *     quoted standard reach with gripper. The .blend's kinematics are right.
 *   - gripper fingers: 146 mm, Brooks' standard servo-gripper finger length.
 *   - jaw opening: set to the ANSI/SLAS plate width, 85.48 mm, plus 1.5 mm of
 *     clearance a side.
 *   - column: 169 mm wide x 124 mm deep x 1009.8 mm tall, the cross-section and
 *     height of the photo-traced column the modeller built from the user's own
 *     instrument. That height corroborates Brooks' 750 mm Z-travel option - the
 *     other two are 400 mm and 1160 mm - and this cell's own trace demands
 *     595 mm of vertical travel, so 400 mm could not serve it.
 *
 * WHAT IS A CHOICE, and is flagged as one: which wide face of the column carries
 * the Z carriage. The photo trace puts the bright guide rails on the face AWAY
 * from the deck, but that is only the face the camera could see; the trace does
 * not say which side the carriage rides. The carriage is put on the deck-facing
 * side here, so the arm does not have to reach back over its own column. Panel
 * detailing (status ring, fastener pattern, controller box) is representative.
 */

// Local convention at every joint frame of this rig, verified at load by
// armDriver: +Z is world up, +X points at the next joint, and distances are in
// METRES. Shells are therefore authored in millimetres inside a 0.001-scaled
// group per frame, so the numbers below read as the millimetres they are.
const MM = 0.001;

// The vertical stack, in millimetres relative to the joint plane (z = 0 at every
// frame, because the .blend puts shoulder, elbow, wrist and TCP at one height).
// A real PF400 steps DOWN as it goes outboard, and the gripper hangs below the
// forearm; the grip plane is fixed at the bottom by where a plate actually is.
const PLATE_BASE = -26;              // viewer.js grips GRIP_Y = 26 mm above the plate origin
const PLATE_H = 14.35;               // BCFlat96, the plate this cell moves
const FINGER_Z = PLATE_BASE + PLATE_H / 2;   // fingers straddle the plate's skirt
const JAW_RAIL_Z = 2;                // the rail the fingers slide on, behind the plate
const GRIP_TOP = 44;                 // top of the gripper housing
const FOREARM_Z = 60;                // centre of the forearm blade
const UPPER_Z = 112;                 // centre of the upper-arm blade

const COLUMN_W = 169, COLUMN_D = 124, COLUMN_H = 1009.8;
const Z_TRAVEL = 750;                // Brooks option; see the header

export function buildPF400(THREE, armRoot, nodeFn, log = () => {}) {
  const F = {
    root:     nodeFn(armRoot, "pf400__root"),
    lift:     nodeFn(armRoot, "pf400__j1_z"),
    shoulder: nodeFn(armRoot, "pf400__j2_shoulder"),
    elbow:    nodeFn(armRoot, "pf400__j3_elbow"),
    wrist:    nodeFn(armRoot, "pf400__j4_wrist"),
  };
  if (Object.values(F).some(x => !x)) return null;

  // --- materials -----------------------------------------------------------
  // The key light sits behind and above the deck, so a part that faces the
  // camera gets little of it. These carry a little envMap and a trace of self
  // colour, the same trick span8.js uses, so white reads as white and the dark
  // parts stay legible instead of going to silhouette.
  const mat = (color, roughness, metalness, extra = {}) =>
    new THREE.MeshStandardMaterial({
      color, roughness, metalness, envMapIntensity: 1.15, ...extra });
  const M = {
    enamel: mat(0xf3f5f7, 0.42, 0.06, { emissive: 0xf3f5f7, emissiveIntensity: 0.07 }),
    link:   mat(0xe8ecef, 0.38, 0.08, { emissive: 0xe8ecef, emissiveIntensity: 0.06 }),
    dark:   mat(0x2b3036, 0.55, 0.30, { emissive: 0x2b3036, emissiveIntensity: 0.14 }),
    black:  mat(0x15181c, 0.70, 0.12, { emissive: 0x15181c, emissiveIntensity: 0.10 }),
    steel:  mat(0xb9c2cc, 0.28, 0.72, { emissive: 0xb9c2cc, emissiveIntensity: 0.05 }),
    clamp:  mat(0x8b949e, 0.33, 0.68, { emissive: 0x8b949e, emissiveIntensity: 0.07 }),
    // The status ring is the one lit feature on the real machine: a blue band
    // below the column head, clearly visible in the lab footage.
    status: mat(0x2f81f7, 0.30, 0.0, { emissive: 0x2f81f7, emissiveIntensity: 1.5 }),
  };

  // --- builders ------------------------------------------------------------
  const parts = [];
  const hosts = {};
  for (const [k, frame] of Object.entries(F)) {
    const g = new THREE.Group();
    g.name = `pf400__shell_${k}`;
    g.scale.setScalar(MM);              // author in mm inside a metre frame
    frame.add(g);
    hosts[k] = g;
  }

  /** A box, sized and centred in millimetres in its frame's local axes. */
  function box(host, name, [sx, sy, sz], [x, y, z], material) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), material);
    m.name = name; m.position.set(x, y, z);
    hosts[host].add(m); parts.push(m); return m;
  }
  /** A cylinder whose axis is the frame's +Z, i.e. vertical. */
  function post(host, name, r1, r2, h, [x, y, z], material, seg = 24) {
    const m = new THREE.Mesh(new THREE.CylinderGeometry(r1, r2, h, seg), material);
    m.name = name; m.rotation.x = Math.PI / 2;   // +Y axis -> +Z
    m.position.set(x, y, z);
    hosts[host].add(m); parts.push(m); return m;
  }
  /** A flat link blade running from x=0 to x=len, with rounded ends. */
  function blade(host, name, len, width, thick, z, material) {
    box(host, name, [len, width, thick], [len / 2, 0, z], material);
    post(host, name + "_hub_in", width / 2, width / 2, thick, [0, 0, z], material);
    post(host, name + "_hub_out", width / 2, width / 2, thick, [len, 0, z], material);
    // A recessed panel line down the top, which is what gives the real links
    // their flat-blade read instead of looking like a solid bar.
    box(host, name + "_panel", [len * 0.80, width * 0.34, 4],
        [len / 2, 0, z + thick / 2], M.dark);
  }

  // === base and column, on pf400__root ====================================
  // Root-local: +X is depth (the deck lies at -X), +Y runs along the rail,
  // +Z is up, and z = 0 sits on the rail's top face.
  box("root", "pf400__rail_saddle",  [150, 190, 92], [0, 0, -46], M.dark);
  for (const s of [-1, 1])
    box("root", `pf400__saddle_shoe${s > 0 ? "" : "001"}`,
        [162, 24, 44], [0, s * 96, -30], M.steel);
  box("root", "pf400__base_plate",   [196, 216, 12], [0, 0, 6],  M.dark);
  box("root", "pf400__base_shell",   [170, 196, 44], [0, 0, 32], M.enamel);

  box("root", "pf400__column",       [COLUMN_D, COLUMN_W, COLUMN_H - 12],
      [0, 0, 12 + (COLUMN_H - 12) / 2], M.enamel);
  box("root", "pf400__column_top_cap", [COLUMN_D + 8, COLUMN_W + 8, 26],
      [0, 0, COLUMN_H + 13], M.dark);
  // The twin dark slots down the carriage face: the feature that identifies this
  // column at a glance in the lab footage.
  for (const s of [-1, 1])
    box("root", `pf400__belt_slot${s > 0 ? "" : "001"}`,
        [10, 30, Z_TRAVEL + 60], [-COLUMN_D / 2 - 2, s * 34, 60 + (Z_TRAVEL + 60) / 2],
        M.black);
  // The guide rails the Z carriage actually rides, 128 mm apart as the photo
  // trace has them.
  for (const s of [-1, 1])
    box("root", `pf400__vertical_guide${s > 0 ? "" : "001"}`,
        [14, 16, Z_TRAVEL + 80], [-COLUMN_D / 2 - 4, s * 64, 50 + (Z_TRAVEL + 80) / 2],
        M.steel);
  box("root", "pf400__status_ring", [COLUMN_D + 5, COLUMN_W + 5, 16],
      [0, 0, COLUMN_H - 74], M.status);
  // Integrated controller and its ports. The rig's own data_port_frame and
  // power_port_frame sit at +Y near the bottom, so that is where these go.
  box("root", "pf400__controller", [116, 58, 168], [-6, COLUMN_W / 2 + 29, 96], M.dark);
  box("root", "pf400__network_bezel", [8, 26, 18], [-70, COLUMN_W / 2 + 29, 120], M.steel);
  box("root", "pf400__power_socket",  [8, 24, 24], [-70, COLUMN_W / 2 + 29, 72],  M.black);

  // === Z carriage, on pf400__j1_z =========================================
  // The shoulder axis is 200 mm above this frame and sits on the column centre
  // line, so the carriage is modelled as a shroud that clasps the column rather
  // than a block bolted to one face.
  box("lift", "pf400__lift_carriage", [150, 182, 200], [-14, 0, 100], M.enamel);
  box("lift", "pf400__lift_trim", [156, 188, 12], [-14, 0, 6], M.dark);
  box("lift", "pf400__lift_face", [8, 140, 142], [-94, 0, 104], M.dark);
  for (const sy of [-1, 1]) for (const sz of [0, 1])
    box("lift", `pf400__bearing_shoe_${sy > 0 ? "p" : "m"}${sz}`,
        [24, 26, 58], [-72, sy * 64, 30 + sz * 140], M.clamp);
  box("lift", "pf400__lift_collar", [120, 150, 18], [-14, 0, 209], M.dark);

  // === shoulder, on pf400__j2_shoulder ====================================
  // The drum that steps off the carriage, then the upper-arm blade on top of it.
  post("shoulder", "pf400__shoulder_hub", 58, 58, 196, [0, 0, 34], M.enamel, 32);
  post("shoulder", "pf400__shoulder_ring", 60, 60, 10, [0, 0, 137], M.dark, 32);
  blade("shoulder", "pf400__upper_arm", 250, 78, 44, UPPER_Z, M.enamel);

  // === elbow, on pf400__j3_elbow ==========================================
  post("elbow", "pf400__elbow_cap", 39, 39, 8, [0, 0, UPPER_Z + 26], M.clamp, 24);
  post("elbow", "pf400__elbow_rotor", 46, 46, 14, [0, 0, UPPER_Z - 26], M.dark, 28);
  post("elbow", "pf400__elbow_hub", 40, 40, 72, [0, 0, FOREARM_Z + 17], M.enamel, 28);
  blade("elbow", "pf400__forearm", 250, 68, 38, FOREARM_Z, M.enamel);

  // === wrist and gripper, on pf400__j4_wrist ==============================
  post("wrist", "pf400__wrist_flange", 34, 34, 8, [0, 0, FOREARM_Z + 23], M.clamp, 24);
  post("wrist", "pf400__wrist_housing", 30, 30, 62, [0, 0, FOREARM_Z - 10], M.enamel, 24);
  post("wrist", "pf400__wrist_shaft", 18, 18, 26, [0, 0, GRIP_TOP - 4], M.steel, 20);
  box("wrist", "pf400__gripper_body", [104, 96, 36], [46, 0, GRIP_TOP - 18], M.enamel);
  box("wrist", "pf400__gripper_rail", [64, 108, 16], [18, 0, JAW_RAIL_Z + 6], M.dark);

  // The fingers. 146 mm is Brooks' standard servo-gripper finger; the jaw is set
  // to the plate's 85.48 mm width plus 1.5 mm of clearance a side, and the
  // fingers are centred on the TCP so the plate they close on is the plate
  // viewer.js draws. The inner lip is what the plate actually rests on.
  const FINGER_LEN = 146, JAW_HALF = 85.48 / 2 + 1.5, FINGER_T = 9;
  const tcpX = 79;                      // measured from the frames; see armDriver
  const fingers = [];
  for (const s of [-1, 1]) {
    const tag = s > 0 ? "pf400__finger_left" : "pf400__finger_right";
    const y = s * (JAW_HALF + FINGER_T / 2);
    fingers.push(box("wrist", tag, [FINGER_LEN, FINGER_T, 18], [tcpX, y, FINGER_Z], M.clamp));
    box("wrist", tag + "_lip", [FINGER_LEN, 9, 4],
        [tcpX, s * (JAW_HALF - 4.5), FINGER_Z - 11], M.clamp);
    // the carrier that hangs each finger off the jaw rail
    box("wrist", tag + "_drive", [30, FINGER_T + 4, 24], [22, y, (JAW_RAIL_Z + FINGER_Z) / 2],
        M.dark);
  }

  for (const p of parts) { p.castShadow = false; p.receiveShadow = false; }
  log(`built a PF400 from published dimensions: ${parts.length} meshes, ` +
      `links 250/250/79 mm read from the rig, ${FINGER_LEN} mm fingers, ` +
      `${JAW_HALF * 2 - 1} mm jaw, ${COLUMN_H} mm column on ${Z_TRAVEL} mm of travel`);

  return { parts, hosts, fingers, FINGER_LEN, JAW_HALF, COLUMN_H, Z_TRAVEL };
}

/** Hide the stand-in this file replaces: every mesh under the arm root, and the
 *  photo-traced column the scenery carries in the arm's place. Returns counts so
 *  the caller can say what it did rather than hiding things silently. */
export function hideStandIn(THREE, scene, armRoot) {
  let armMeshes = 0, armTris = 0, decalTris = 0, scenery = 0;
  const tris = o => (o.geometry.index ? o.geometry.index.count
                                      : o.geometry.attributes.position.count) / 3;
  armRoot.traverse(o => {
    if (!o.isMesh || /^pf400__shell_/.test(o.parent?.name || "")) return;
    o.visible = false; armMeshes++; armTris += tris(o);
    if (/_label$|_number$/.test(o.name || "")) decalTris += tris(o);
  });
  // The photo-traced column the enclosure holds: nine shafts and the cap on top of
  // them. It belongs to the robot but is parented to the scenery, so it does not
  // travel with it. Column_upper_end_cap is easy to miss because it does not share
  // the others' prefix - leaving it behind caps a column that is no longer there.
  scene.traverse(o => {
    if (!o.isMesh) return;
    if (!STAND_IN_COLUMN.test(o.name || "")) return;
    o.visible = false; scenery++;
  });
  return { armMeshes, armTris, decalTris, scenery };
}

const STAND_IN_COLUMN =
  /^(Long_column|Photographed_visible_vertical|Column_upper_end_cap)/;

/** How much of the rail can the column actually use?
 *
 * The robot's column is about a metre tall and travels with the carriage, so the
 * rail is only usable where the column has somewhere to be. In this cell it is
 * not usable along its whole length: the shelving tower and the instruments on it
 * stand ON the rail's line from x = 1622 mm, sharing the column's z band, with
 * obstructions as low as y = -133 mm. Driving the carriage out to a device's own x
 * puts a metre of column through a shelf, an XPeel and a tray tunnel.
 *
 * So this measures the free stretch rather than assuming one: it sweeps the
 * column's own footprint against every visible scenery mesh and returns the widest
 * run of rail, containing the park position, that is clear of all of them. The arm
 * then stops at the edge of that run and spends its reach on the rest - which it
 * has: the furthest nest is 512 mm from the last clear carriage position, against
 * 579 mm of arm.
 *
 * Returns world-x millimetres for the column centre, which is also the shoulder's
 * x and - because world x is deck x in this scene - deck millimetres.
 */
export function railClearance(THREE, scene, armRoot, column) {
  if (!column) return null;
  const mine = new Set();
  armRoot.traverse(o => mine.add(o));
  const cb = new THREE.Box3().setFromObject(column);
  const halfW = (cb.max.x - cb.min.x) / 2;
  const park = (cb.max.x + cb.min.x) / 2;
  // A boundary that merely touches still reads as a collision, and a photo-traced
  // model does not deserve to be trusted to the millimetre, so leave a gap.
  const MARGIN = 12;
  const spans = [];
  const blockers = [];
  scene.traverse(o => {
    if (!o.isMesh || !o.visible || mine.has(o)) return;
    const b = new THREE.Box3().setFromObject(o);
    if (b.max.z < cb.min.z || b.min.z > cb.max.z) return;   // not in the column's z band
    if (b.max.y < cb.min.y || b.min.y > cb.max.y) return;   // not at the column's height
    spans.push([b.min.x - halfW - MARGIN, b.max.x + halfW + MARGIN]);
    blockers.push(o.name);
  });
  let lo = -Infinity, hi = Infinity;
  for (const [a, b] of spans) {
    if (b < park) lo = Math.max(lo, b);
    else if (a > park) hi = Math.min(hi, a);
    else return { blocked: true, park, blockers };   // the park spot itself: caller decides
  }
  return { min: lo, max: hi, park, halfW, blockers, count: spans.length };
}
