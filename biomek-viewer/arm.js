/** Drives the PF400 in the .blend: carriage along the rail, then CCD inverse
 *  kinematics on the three revolute joints so the gripper actually arrives at
 *  the nest the trace names.
 *
 *  Nothing about the rig is assumed. The joint axes are discovered at load by
 *  asking which local axis points most nearly straight up in world space — all
 *  three of a SCARA's revolute joints turn about a vertical axis — and the
 *  prismatic lift is calibrated by the same probe used for the Biomek pod.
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

  const axes = {}, restQ = {};
  for (const k of ["shoulder", "elbow", "wrist"]) {
    axes[k] = verticalAxis(THREE, j[k]);
    restQ[k] = j[k].quaternion.clone();     // NOT identity: the rig has a rest pose
  }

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
  const shoulderRest = (() => {
    base.updateMatrixWorld(true);
    return j.shoulder.getWorldPosition(new THREE.Vector3());
  })();

  const v1 = new THREE.Vector3(), v2 = new THREE.Vector3(), v3 = new THREE.Vector3();
  const q1 = new THREE.Quaternion();

  function toRest() {
    for (const k of ["shoulder", "elbow", "wrist"]) j[k].quaternion.copy(restQ[k]);
  }

  function ccd(target, iterations = 26, fromRest = true) {
    // fromRest makes the pose a function of the target alone - deterministic, and
    // what the tests want. But between animation frames it is wrong: a two-link
    // arm has an elbow-up and an elbow-down solution for most targets, and
    // re-solving from rest lets the converged pose jump branches mid-sweep. That
    // is the 14-degree-per-frame snap you can see. Continuing from where the arm
    // already is keeps it on one branch; the caller falls back to rest if that
    // lands worse.
    if (fromRest) toRest();
    base.updateMatrixWorld(true);
    for (let it = 0; it < iterations; it++) {
      for (const k of ["elbow", "shoulder", "wrist"]) {
        const node = j[k], a = axes[k];
        node.updateWorldMatrix(true, false);
        const origin = node.getWorldPosition(v1);
        const axis = a.local.clone().applyQuaternion(node.getWorldQuaternion(q1)).normalize();
        const cur = tcp.getWorldPosition(v2).sub(origin);
        const want = v3.copy(target).sub(origin);
        cur.addScaledVector(axis, -cur.dot(axis));
        want.addScaledVector(axis, -want.dot(axis));
        if (cur.lengthSq() < 1e-8 || want.lengthSq() < 1e-8) continue;
        cur.normalize(); want.normalize();
        let ang = Math.acos(Math.max(-1, Math.min(1, cur.dot(want))));
        if (ang < 1e-5) continue;
        if (cur.clone().cross(want).dot(axis) < 0) ang = -ang;
        node.rotateOnAxis(a.local, ang);
        base.updateMatrixWorld(true);     // the arm subtree only: base itself is fixed
      }
    }
  }

  // How far the arm can actually extend, measured from the rig rather than taken
  // from a spec sheet. Needed because a target BEYOND that distance makes CCD
  // thrash: it spends 26 iterations chasing a point it cannot hold, and a tiny
  // move of the target lands it in a visibly different stretched pose. Clamping
  // the goal onto this circle makes the arm point steadily at what it cannot
  // reach, which is both smoother and more honest than twitching at it.
  const maxPlanar = (() => {
    toRest(); base.updateMatrixWorld(true);
    const sh = j.shoulder.getWorldPosition(new THREE.Vector3());
    const t0 = tcpWorld();
    ccd(new THREE.Vector3(sh.x, t0.y, sh.z + 1e5), 40);
    const e = tcpWorld();
    const r = Math.hypot(e.x - sh.x, e.z - sh.z);
    toRest(); base.updateMatrixWorld(true);
    return r;
  })();

  // Where the gripper sits when the arm is at rest, so a caller can ease out of
  // park instead of snapping to its first target.
  const parkedTcp = (() => {
    base.position.copy(baseRest);
    j.lift.position.copy(liftRest);
    toRest(); root.updateMatrixWorld(true);
    return tcpWorld();
  })();

  return {
    base, tcp, axes, lift, perRailUnit, maxPlanar, parkedTcp,
    tcpWorld,
    /** Put the gripper at a world point. Returns the miss distance, in mm. */
    reach(target) {
      // Carriage first: slide along the rail to put the arm opposite the target.
      if (Math.abs(perRailUnit) > 1e-6) {
        const want = baseRest.x + (target.x - shoulderRest.x) / perRailUnit;
        const lo = baseRest.x + (opts.railMin_m ?? -1.10);
        const hi = baseRest.x + (opts.railMax_m ?? 1.10);
        base.position.x = Math.max(lo, Math.min(hi, want));
      }
      // Lift to the target's height.
      if (lift && Math.abs(lift.perUnit) > 1e-6) {
        const d = (target.y + (opts.hover_mm || 0) - rest0.y) / lift.perUnit;
        j.lift.position.copy(liftRest).addScaledVector(lift.ax, Math.max(-0.35, Math.min(0.5, d)));
      }
      base.updateMatrixWorld(true);
      // Solve for a goal the arm can actually hold; report the miss against the
      // real one, so an out-of-reach target still reads as out of reach.
      let goal = target;
      const sh = j.shoulder.getWorldPosition(new THREE.Vector3());
      const dx = target.x - sh.x, dz = target.z - sh.z;
      const r = Math.hypot(dx, dz);
      if (maxPlanar > 0 && r > maxPlanar) {
        goal = target.clone();
        goal.x = sh.x + dx / r * maxPlanar;
        goal.z = sh.z + dz / r * maxPlanar;
      }
      // Continue from the current pose for smoothness; if that converges worse
      // than solving fresh, keep the fresh one. Accuracy never loses to prettiness.
      ccd(goal, 26, false);
      const warmMiss = this.tcpWorld().distanceTo(goal);
      if (warmMiss > 0.5) {
        const warmPose = {};
        for (const k of ["shoulder", "elbow", "wrist"]) warmPose[k] = j[k].quaternion.clone();
        ccd(goal, 26, true);
        if (this.tcpWorld().distanceTo(goal) > warmMiss) {
          for (const k of ["shoulder", "elbow", "wrist"]) j[k].quaternion.copy(warmPose[k]);
          base.updateMatrixWorld(true);
        }
      }
      return this.tcpWorld().distanceTo(target);
    },
    park() {
      base.position.copy(baseRest);
      j.lift.position.copy(liftRest);
      toRest();
      root.updateMatrixWorld(true);
    },
  };
}
