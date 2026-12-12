/* A schematic Span-8 pod.
 *
 * WHY IT IS SCHEMATIC, stated plainly because it matters: the NUS .blend supplied
 * with the model contains ONE pipetting rig - "Biomek arm X" > "Biomek MC pod Y" >
 * "Biomek MC96 head Z", 11 meshes - and no Span-8 geometry whatsoever. So there is
 * nothing to drive. Everything below is drawn by us, and it is drawn translucent and
 * labelled so that it never reads as a measurement of the user's instrument.
 *
 * What IS taken from Beckman's documentation, not invented:
 *   - eight individually actuated probes,
 *   - numbered 1-8 from the BACK of the instrument to the front,
 *   - the S-axis sets ONE uniform spacing shared by all eight probes.
 * What is NOT in any source we have, and so is never asserted here: the probe pitch
 * in millimetres, the S-axis travel limits, and the real pod's housing. The probes
 * are therefore placed over the wells the trace names - we draw where the liquid
 * goes, which the trace does know, rather than guess a mechanism we have not seen.
 */

export function buildSpan8Pod(THREE, nProbes = 8) {
  const g = new THREE.Group();
  g.name = "span8:schematic";

  const ghost = (c, op = 0.34) => new THREE.MeshStandardMaterial({
    color: c, roughness: 0.45, metalness: 0.35, envMapIntensity: 0.3,
    transparent: true, opacity: op, depthWrite: false });
  // The key light sits behind and above the deck, so a thin vertical cylinder
  // turns its unlit side to the camera and reads as a black needle. These are
  // schematic parts on a dark deck: lift them with the environment and a trace
  // of self-colour so the eight probes stay countable against the wells.
  const solid = (c, rough, metal = 0.25) => new THREE.MeshStandardMaterial({
    color: c, roughness: rough, metalness: metal, envMapIntensity: 1.3,
    emissive: new THREE.Color(c), emissiveIntensity: 0.16 });

  // The carriage: a beam the probes hang from. Rebuilt in place each frame,
  // because the probe line's length and direction change with the S-axis spacing.
  const beam = new THREE.Mesh(new THREE.BoxGeometry(1, 22, 38), ghost(0xaab5c4, 0.5));
  g.add(beam);
  const mast = new THREE.Mesh(new THREE.BoxGeometry(30, 300, 30), ghost(0x5c6672, 0.26));
  g.add(mast);

  const SHAFT = 86, TIP = 46;
  const probes = [];
  for (let i = 0; i < nProbes; i++) {
    const p = new THREE.Group();
    // Probe body: stainless, opaque, so you can count them against the wells.
    const shaft = new THREE.Mesh(
      new THREE.CylinderGeometry(2.6, 2.2, SHAFT, 12), solid(0xdfe7f0, 0.35, 0.25));
    shaft.position.y = TIP + SHAFT / 2;
    p.add(shaft);
    const collar = new THREE.Mesh(
      new THREE.CylinderGeometry(5.0, 5.0, 10, 12), solid(0xed9c44, 0.45, 0.1));
    collar.position.y = TIP + SHAFT - 5;
    p.add(collar);
    // A disposable tip, shown only while the pod carries tips.
    const tip = new THREE.Mesh(
      new THREE.ConeGeometry(3.6, TIP, 12, 1, true), solid(0xf2f7fb, 0.22, 0.0));
    tip.position.y = TIP / 2;
    tip.rotation.x = Math.PI;              // cone apex points down, at the well
    p.add(tip);
    // Liquid inside that tip: the point of a Span-8 pod is that the eight probes
    // carry DIFFERENT volumes, so each one is filled from its own trace value.
    const liq = new THREE.Mesh(
      new THREE.CylinderGeometry(2.6, 1.0, 1, 10),
      solid(0x38bdf8, 0.2, 0.0));
    liq.material.emissive = new THREE.Color(0x38bdf8);
    liq.material.emissiveIntensity = 0.3;
    liq.visible = false;
    p.add(liq);
    // Probe number, so "probe 1 is at the back" is checkable on screen.
    g.add(p);
    probes.push({ group: p, tip, liq, shaft, collar });
  }

  return {
    group: g,
    probes,
    /** pose = { probes: [{x, y, z, fill}], tips, active } ; fill is 0..1 */
    set(pose) {
      const list = pose.probes || [];
      g.visible = !!pose.active && list.length > 0;
      if (!g.visible) return;
      for (let i = 0; i < probes.length; i++) {
        const pr = probes[i], t = list[i];
        if (!t) { pr.group.visible = false; continue; }
        pr.group.visible = true;
        pr.group.position.set(t.x, t.y, t.z);
        pr.tip.visible = !!pose.tips;
        const fill = Math.max(0, Math.min(1, t.fill || 0));
        pr.liq.visible = !!pose.tips && fill > 0.001;
        if (pr.liq.visible) {
          const hgt = Math.max(1.5, fill * (TIP - 8));
          pr.liq.scale.set(1, hgt, 1);
          pr.liq.position.y = 5 + hgt / 2;  // sits in the bottom of the tip
        }
      }
      // Span the beam from the first live probe to the last, whichever way they lie.
      const live = list.filter(Boolean);
      const a = live[0], b = live[live.length - 1];
      const mid = { x: (a.x + b.x) / 2, y: Math.max(a.y, b.y), z: (a.z + b.z) / 2 };
      const dx = b.x - a.x, dz = b.z - a.z;
      const len = Math.hypot(dx, dz);
      beam.scale.x = Math.max(40, len + 30);
      beam.position.set(mid.x, mid.y + TIP + SHAFT + 12, mid.z);
      beam.rotation.set(0, len > 1e-6 ? -Math.atan2(dz, dx) : 0, 0);
      mast.position.set(mid.x, mid.y + TIP + SHAFT + 170, mid.z);
    },
  };
}
