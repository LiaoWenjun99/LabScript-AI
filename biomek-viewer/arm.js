/** Drives the PF400 in the .blend: carriage along the rail, prismatic lift, then
 *  an exact solve for the three revolute joints so the gripper arrives at the
 *  nest the trace names.
 *
 *  Nothing about the rig is assumed. The joint axes are discovered at load by
 *  asking which local axis points most nearly straight up in world space - all
 *  three of a SCARA's revolute joints turn about a vertical axis - the direction
 *  each joint turns is calibrated by nudging it, and the prismatic lift is
 *  calibrated by the same probe used for the Biomek pod. The link lengths are
 *  read off the frames: 250.0, 250.0 and 79.0 mm, which sum to the 579 mm Brooks
 *  publishes as the PF400's standard reach with gripper. The .blend's kinematics
 *  were always right; it was the shells that were wrong (see pf400.js).
 *
 *  WHY THERE IS NO LONGER ANY CCD HERE. A PF400 is a 4-axis SCARA: Z, shoulder,
 *  elbow, wrist. Its wrist exists to point the hand, not to help reach - so
 *  driving all three revolute joints at a 2-D target leaves one degree of freedom
 *  unspent, and the iterative solver wandered in it. Measured over the seal-peel
 *  run, the gripper's yaw swung 214 degrees between two adjacent frames and
 *  flipped across +/-180 twice. With invisible fingers that only looked like a
 *  faint shimmer; with the fingers drawn at their real 146 mm it would read as
 *  the hand spinning on the end of the arm.
 *
 *  So the wrist is now what it is on the real machine - an orientation joint. The
 *  hand points radially out from the shoulder, which is the posture that presents
 *  a plate to a nest, and that leaves shoulder and elbow with a two-link reach to
 *  a two-dimensional point: exactly determined, solved in closed form, no
 *  iteration and no branch to flip. It also makes the reach exactly
 *  250 + 250 + 79 = 579 mm, because the hand is then collinear with the arm.
 */

const JOINTS = {
  lift:     "brooks_preciseflex_400__urdf__j1_z",
  shoulder: "brooks_preciseflex_400__urdf__j2_shoulder",
  elbow:    "brooks_preciseflex_400__urdf__j3_elbow",
  wrist:    "brooks_preciseflex_400__urdf__j4_wrist",
};

function find(root, name, nodeFn) { return nodeFn(root, name); }

/** Which local axis of this node is most vertical in world space? */
function verticalAxis(THREE, obj) {
  obj.updateWorldMatrix(true, false);
  const q = obj.getWorldQuaternion(new THREE.Quaternion());
  let best = null, bestDot = -1;
  for (const [i, v] of [[0, [1, 0, 0]], [1, [0, 1, 0]], [2, [0, 0, 1]]]) {
    const w = new THREE.Vector3(...v).applyQuaternion(q);
    const d = Math.abs(w.y);
    if (d > bestDot) { bestDot = d; best = { index: i, local: new THREE.Vector3(...v), world: w }; }
  }
  best.vertical = bestDot;
  return best;
}

/** Shortest signed difference between two angles. */
function wrap(a) { return Math.atan2(Math.sin(a), Math.cos(a)); }

export function armDriver(THREE, root, nodeFn, opts = {}) {
  const base = find(root, "Rail-mounted transfer arm", nodeFn)
            || find(root, "pf400__root", nodeFn);
  const tcp = find(root, "pf400__tcp", nodeFn);
  const j = {};
  for (const [k, n] of Object.entries(JOINTS)) j[k] = find(root, n, nodeFn);
  if (!base || !tcp || Object.values(j).some(x => !x)) return null;

  // Shift the whole robot toward the bench if a calibration asks for it. The
  // model's rail is too far out for the arm to reach the deck at all.
  const shiftLocalZ = -(opts.railShiftY_m || 0);
  base.position.z += shiftLocalZ;
  const baseRest = base.position.clone();
  root.updateMatrixWorld(true);

  const TURN = ["shoulder", "elbow", "wrist"];
  const axes = {}, restQ = {};
  for (const k of TURN) {
    axes[k] = verticalAxis(THREE, j[k]);
    restQ[k] = j[k].quaternion.clone();     // NOT identity: the rig has a rest pose
  }

  const v1 = new THREE.Vector3();
  const q1 = new THREE.Quaternion();
  const world = n => { n.updateWorldMatrix(true, false);
                       return n.getWorldPosition(new THREE.Vector3()); };

  /** The world heading of a joint frame's local +X, i.e. where its link points. */
  function yawOf(node) {
    node.updateWorldMatrix(true, false);
    const f = v1.set(1, 0, 0).applyQuaternion(node.getWorldQuaternion(q1));
    return Math.atan2(f.z, f.x);
  }

  // Which way does each joint turn? Rotating about a local axis that maps to
  // world +Y decreases the world heading and one that maps to -Y increases it,
  // so rather than reason about the export's handedness we nudge each joint and
  // watch. Same philosophy as the lift probe below.
  const yawSign = {};
  for (const k of TURN) {
    const before = yawOf(j[k]);
    j[k].rotateOnAxis(axes[k].local, 0.08);
    base.updateMatrixWorld(true);
    const after = yawOf(j[k]);
    j[k].rotateOnAxis(axes[k].local, -0.08);
    base.updateMatrixWorld(true);
    yawSign[k] = wrap(after - before) >= 0 ? 1 : -1;
  }

  /** Turn a joint until its link points along `want` in world space. Exact in one
   *  step, because the axis is vertical and the map from joint angle to heading
   *  is then a straight +/-1. */
  function setYaw(k, want) {
    j[k].rotateOnAxis(axes[k].local, wrap(want - yawOf(j[k])) * yawSign[k]);
    base.updateMatrixWorld(true);
  }

  function toRest() { for (const k of TURN) j[k].quaternion.copy(restQ[k]); }

  // Link lengths, measured off the rig at its rest pose. These are the numbers
  // the whole reach argument rests on, so they are read, never typed.
  toRest(); base.updateMatrixWorld(true);
  const L1 = world(j.shoulder).distanceTo(world(j.elbow));
  const L2 = world(j.elbow).distanceTo(world(j.wrist));
  const L3 = world(j.wrist).distanceTo(world(tcp));
  const maxPlanar = L1 + L2 + L3;

  // Which way does the elbow bend? Take it from the rig's own rest pose, so the
  // arm leaves park the way the model was built rather than snapping to the
  // mirror-image solution.
  const elbowSign = (() => {
    const S = world(j.shoulder), W = world(j.wrist);
    const beta = Math.atan2(W.z - S.z, W.x - S.x);
    return wrap(yawOf(j.shoulder) - beta) >= 0 ? 1 : -1;
  })();

  // Prismatic lift: nudge each local axis, keep the one that moves the TCP vertically.
  const tcpWorld = () => { base.updateMatrixWorld(true); return tcp.getWorldPosition(new THREE.Vector3()); };
  const rest0 = tcpWorld();
  let lift = null;
  for (const v of [[0, 0, 1], [0, 1, 0], [1, 0, 0]]) {
    const ax = new THREE.Vector3(...v);
    const save = j.lift.position.clone();
    j.lift.position.addScaledVector(ax, 0.05);
    const moved = tcpWorld().sub(rest0);
    j.lift.position.copy(save);
    const perUnit = moved.y / 0.05;
    if (lift === null || Math.abs(perUnit) > Math.abs(lift.perUnit)) lift = { ax, perUnit };
  }
  root.updateMatrixWorld(true);
  const liftRest = j.lift.position.clone();

  // Rail travel, in the units this node moves in.
  const probe = base.position.x;
  base.position.x = probe + 1;
  root.updateMatrixWorld(true);
  const perRailUnit = tcpWorld().x - rest0.x;
  base.position.x = probe;
  root.updateMatrixWorld(true);

  // Where the shoulder sits with the carriage at rest. The rail slides in x only,
  // so the gap the arm must span is minimised by putting the SHOULDER over the
  // target's x - not the resting gripper, which leaves an x offset the arm then
  // has to spend reach on. That mistake cost about 50 mm of effective reach.
  const shoulderRest = world(j.shoulder);

  // Where the gripper sits when the arm is at rest, and which way its hand points
  // there, so a caller can ease out of park instead of snapping to its first
  // target. The heading matters as much as the position: the hand used to hold the
  // rest pose's 0 degrees and then jump to +/-90 the instant the ramp began, which
  // is a snap even though the gripper itself had barely moved.
  const parkedTcp = (() => {
    base.position.copy(baseRest);
    j.lift.position.copy(liftRest);
    toRest(); root.updateMatrixWorld(true);
    return tcpWorld();
  })();
  const parkedYaw = yawOf(j.wrist);

  const rmin = opts.rmin_mm ?? L3;

  /** Where the carriage goes for a target, and where that puts the shoulder's x.
   *  Shared by reach() and headingFor() so the two cannot drift apart. */
  function carriageFor(target) {
    const lo = baseRest.x + (opts.railMin_m ?? -1.10);
    const hi = baseRest.x + (opts.railMax_m ?? 1.10);
    // The column travels with the carriage, so the rail is only usable where the
    // column has somewhere to be; see railClearance in pf400.js.
    const clear = opts.clearX_mm;
    const cLo = clear ? baseRest.x + (clear[0] - shoulderRest.x) / perRailUnit : -Infinity;
    const cHi = clear ? baseRest.x + (clear[1] - shoulderRest.x) / perRailUnit : Infinity;
    const min = Math.max(lo, Math.min(cLo, cHi));
    const max = Math.min(hi, Math.max(cLo, cHi));
    let bx = base.position.x;
    if (Math.abs(perRailUnit) > 1e-6) {
      const want = baseRest.x + (target.x - shoulderRest.x) / perRailUnit;
      bx = Math.max(min, Math.min(max, want));
    }
    let sx = shoulderRest.x + (bx - baseRest.x) * perRailUnit;
    // A SCARA has a MINIMUM reach as well as a maximum, and the only thing that
    // can stand this one off is the rail. Folding the hand back on itself puts the
    // TCP L3 from the shoulder, which is exactly planar_reach_m.min in the workcell
    // file, so that is the floor. It is also what keeps the hand's heading
    // continuous: the carriage rule above puts the shoulder exactly over the
    // target's x, so a target level with the rail would land ON the shoulder,
    // where a radial heading is undefined. Standing off always the same way makes
    // the heading sweep from +90 through 0 to -90 instead of flipping.
    const dz = target.z - shoulderRest.z;
    if (Math.abs(dz) < rmin && Math.abs(perRailUnit) > 1e-6) {
      const off = Math.sqrt(Math.max(0, rmin * rmin - dz * dz)) / Math.abs(perRailUnit);
      const first = -Math.sign(perRailUnit) || 1;
      for (const dir of [first, -first]) {
        const want = bx + dir * off;
        if (want >= min && want <= max) { bx = want; break; }
      }
      sx = shoulderRest.x + (bx - baseRest.x) * perRailUnit;
    }
    return { bx, sx, dz };
  }

  return {
    base, tcp, axes, lift, perRailUnit, maxPlanar, parkedTcp, links: { L1, L2, L3 },
    tcpWorld, parkedYaw,
    /** The world heading the hand is pointing, in radians. */
    gripperYaw() { return yawOf(j.wrist); },
    /** The heading reach() would choose for this target, without moving anything.
     *  The hand points radially out from the shoulder: that is what makes the last
     *  79 mm count toward the reach, and it is the posture a plate is presented to
     *  a nest in. */
    headingFor(target) {
      const c = carriageFor(target);
      const phi = Math.atan2(c.dz, target.x - c.sx);
      return Number.isFinite(phi) ? phi : parkedYaw;
    },
    /** The heading to hold part-way out of (or back into) park.
     *
     *  Taken from where the ramp ENDS, not from the goal sliding along it. The
     *  goal's own radial heading turns through 180 degrees in the 158 mm band
     *  either side of the rail line, so following it meant the hand sat still for
     *  most of the ramp and then swept the lot in about a tenth of a second.
     *  Interpolating the endpoints instead spreads the same turn over the whole
     *  ramp, and at u = 0 it reproduces the rest pose exactly, so there is nothing
     *  left to snap. */
    rampHeading(endTarget, u) {
      const want = this.headingFor(endTarget);
      return parkedYaw + wrap(want - parkedYaw) * Math.max(0, Math.min(1, u));
    },
    /** Put the gripper at a world point. `heading`, if given, commands the hand's
     *  world heading instead of the radial one. Returns the miss distance, in mm. */
    reach(target, heading) {
      const c = carriageFor(target);
      base.position.x = c.bx;
      // Lift to the target's height.
      if (lift && Math.abs(lift.perUnit) > 1e-6) {
        const d = (target.y + (opts.hover_mm || 0) - rest0.y) / lift.perUnit;
        j.lift.position.copy(liftRest).addScaledVector(lift.ax, Math.max(-0.35, Math.min(0.5, d)));
      }
      base.updateMatrixWorld(true);
      const S = world(j.shoulder);

      let phi = Number.isFinite(heading)
        ? heading
        : Math.atan2(target.z - S.z, target.x - S.x);
      if (!Number.isFinite(phi)) phi = yawOf(j.wrist);

      // Wrist goal: back off the hand's own length along that heading.
      const wx = target.x - L3 * Math.cos(phi);
      const wz = target.z - L3 * Math.sin(phi);
      const beta = Math.atan2(wz - S.z, wx - S.x);
      // A target past the arm's reach is pointed at, steadily, rather than
      // twitched at: clamp the two-link span and report the miss honestly.
      const d = Math.min(L1 + L2, Math.max(1e-6, Math.hypot(wx - S.x, wz - S.z)));
      const cosA = (L1 * L1 + d * d - L2 * L2) / (2 * L1 * d);
      const alpha = Math.acos(Math.max(-1, Math.min(1, cosA)));

      setYaw("shoulder", beta + elbowSign * alpha);
      const E = world(j.elbow);
      setYaw("elbow", Math.atan2(wz - E.z, wx - E.x));
      setYaw("wrist", phi);
      return tcpWorld().distanceTo(target);
    },
    park() {
      base.position.copy(baseRest);
      j.lift.position.copy(liftRest);
      toRest();
      root.updateMatrixWorld(true);
    },
  };
}
