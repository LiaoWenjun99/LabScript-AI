# Biomek i7 — virtual run

Run:

    cd biomek-viewer && python -m http.server 8899 --bind 127.0.0.1
    # open http://127.0.0.1:8899/

Three.js (r170, MIT) is vendored in `vendor/`, copied from `labscriptai-ot`.
No build step, no network, no physics engine.

**First, the geometry.** `workstation.glb`, `biomek_deck.glb` and
`biomek_deckplate.glb` are ~49 MB of exported geometry and are **not in git** —
they are derived files, and this repository keeps bulk out. Regenerate them from
the supplied `.blend` with `../biomek-tools/blender/` (see its README) before the
page will show anything but empty tiles.

## What this is

A non-physics replay. Two independent sources are combined, and it matters which
is which:

| | Where it comes from | Role |
|---|---|---|
| Deck coordinates, position names, ALP types | Beckman's published i7 deck-layout docs | **authoritative** |
| All 3D geometry, materials and the pod motion rig | `NUS_Biofoundry_3D_Model/NUS_Biofoundry_Workstation.blend` | as supplied, unmodified |
| Step list, volumes, pass/fail | `../biomek-tools/simulate_method.py` running the method | **authoritative** |

Nothing here is modelled or re-drawn by hand: the geometry is exported from the
supplied `.blend` untouched, and the tile grid is read from the deck layout.

### Deck coordinates

`deck_i7_multichannel.json` (37 positions, cm -> mm) is transcribed from the i7
Multichannel deck-layout page of `becls/biomek-software-web-api`. Note what that
page says about itself: *"Illustrative, not a literal export"* — `$id`/`$ref`
references are resolved inline and hardware-internal keys are stripped. So these
are Beckman's published figures for a stock Multichannel deck, **not** an export
from your instrument. The pitch is uniform and consistent across all four deck
variants in those docs (145.8 mm x 104.14 mm), which is why it is trusted over
the model. Confirm against your own Instrument Settings export before using it
for anything that touches hardware.

### The run

The step list is **not** read from the method file. `run_virtual.py` validates
the method, simulates it, and writes `run_trace.json`; the viewer replays that.
So what you scrub through is the simulated run — tip state, per-well volumes and
all — not a re-reading of the method text.

## Views

A **View** dropdown switches the geometry, following the same deck/machine pattern as
LabscriptAI's Opentrons viewer (`automation/flex3d/viewer.html`, `<select id="view">`):

| View | Geometry | Download |
|---|---|---|
| Deck only (schematic) | labelled tiles on a plain slab | — |
| Deck tray | `biomek_deckplate.glb` | 8.7 MB |
| Whole machine | `biomek_deck.glb` — gantry, pod head, frame | 13.5 MB |
| Full workstation | `workstation.glb` — benches, shelving, transfer arm | 26 MB |

Each model is fetched once on first selection and cached; the camera reframes on
every switch, and **Reset view** re-frames the current one. All of it is the NUS
`.blend`, rescaled per axis to sit under the tiles — scenery, never a source of
coordinates, because its deck grid does not match the official export:

| | NUS .blend model | Official i7 export |
|---|---|---|
| Plate-position grid | 9 x 5 = 45, uniform | 6 x 5 = 30 `P` positions + TL/TR/WS |
| Column pitch | 168.0 mm | 145.8 mm |
| Row pitch | 126.0 mm | 104.14 mm |
| Position types | all drawn identically | `Static1x1`, `Static1x3`, `TipLoad1x1`, `WashStation96`, `TrashLeftSlide` |

**The model's layout topology is right; only its scale is wrong.** Anchoring the
model's 4th column on P1 and applying the per-axis scale lands its remaining columns
on the real deck to within ~0.1 mm — the TL column, and all six plate columns, match
exactly; all five rows match exactly. Only its leftmost column (-33.5 mm) has no
counterpart. So the reconstruction captured the deck's real structure and got the
pitch wrong by 1.152x in x and 1.210x in y.

The ratios (1.152 x, 1.210 y) are not a uniform scale, so this is not a unit
conversion error — the model's grid is a photo-based approximation, consistent
with its own guide ("Dimensions and some device identities are approximate").

**Use the .blend for renders and communication; use the export for coordinates.**

## What the machines are

Read off the model's own object names. The model is honest about its confidence
and so is this table — two devices the author marked "(candidate)", and two that
carry no identity at all. `workcell_nus.json` holds the evidence for each.

| Device | Identity | Evidence | Confidence |
|---|---|---|---|
| Biomek i7 | Beckman Coulter liquid handler, MC96 pod | `beckman_biomek_i7` | named |
| PF400 | Brooks PreciseFlex 400 transfer arm on a rail | `brooks_preciseflex_400__urdf__j1_z … j4_wrist` | named (URDF-derived) |
| Sealer | Azenta A4S automated roll heat sealer | `azenta_automated_roll_heat_sealer_a4s`, `ahs__plate_carriage` | **candidate** |
| Peeler | Azenta XPeel automated seal remover | `custom-biomek-photo-xpeel-v2`, "Azenta rear logo", "Dark purple takeup reel", "Open tray tunnel" | **candidate** |
| Aqua unit | **unidentified** — lidded benchtop unit | `custom-biomek-photo-aqua-v2`: hinged cream lid, recessed handle, side grilles | **none** |
| White unit | **unidentified** — shelf instrument | `custom-biomek-photo-white-v2`: rear fan, service connector | **none** |

Nothing in the file names a vendor or model for the last two, so the protocol
uses the aqua unit as a timed hold and says so in a warning. It is not called an
incubator here, because the model does not say it is one.

## What the arm can and cannot reach

This is the most useful thing the geometry has to say, so it is not buried.

The rail runs along **x only**, so the shoulder's deck y is fixed at
**1082.9 mm** whatever the carriage does, and the binding constraint on any
target is its gap in deck y.

**The deck's front row is in reach.** P5, P10, P15, P20, P25, P30 sit at deck
y = 572.04 mm, a gap of **510.9 mm** against a **579 mm** arm — 68 mm *inside*
reach. All four device nests are in reach too. Every pick and place in the
shipped seal-peel workflow lands at **0.0 mm**.

**The other four deck rows are not.** Row 2 is 615 mm out, and it gets worse
behind that, so any plate the arm must collect has to be staged on the front row.
That is why the shipped protocol puts the assay plate on P5 and the reservoir,
which never travels, on P1.

**And the carriage cannot use the whole rail.** The column is about a metre tall
and travels with the carriage, so the rail is only usable where the column has
somewhere to be — and the shelving tower and its instruments stand on the rail's
own line from deck x = 1622 mm, with obstructions as low as y = −133 mm. The
carriage therefore stops at **x = 1525 mm** and the arm spends reach on the rest.
Nothing is lost by it: the furthest nest is 522 mm from the last clear carriage
position against a 579 mm arm. The window is *measured* off the scenery at load
by `railClearance` in `pf400.js` rather than typed, and recorded in
`workcell_nus.json` so `workcell.py` checks against the same figure.

> An earlier version of this file said the front row was **short by 90 mm** and
> that `calibration.rail_shift_y_m: 0.10` was needed to close the gap. Both were
> wrong, and the shortfall was ours, not the model's: the simulator was running
> its reach check in the `.blend`'s own grid, whose deck pitch (168 × 126 mm) is
> 13–17% coarser than the real i7 deck (145.8 × 104.14 mm), so it compared an
> inflated distance against Brooks' real-world 579 mm. That is a unit mismatch,
> not a reach test. The check now runs in deck millimetres on both sides,
> `rail_shift_y_m` is **0.0**, and the arm is drawn exactly where the model puts
> it. See JOURNAL §11.4–11.5.

## Labware

Drawn from `labware_specs.json`, not from blocks. Footprint, 9.00 mm pitch and
the A1 offset are the ANSI/SLAS 1-2004 and 4-2004 standard; heights, bore
diameters and working volumes are typical values for the class, flagged as such
in the file, and worth correcting against your real consumables.

| Class | Kind | Wells | Capacity |
|---|---|---|---|
| `BCFlat96` | 96-well flat bottom | 96 | 360 µL/well |
| `BCPCR96` | 96-well skirted PCR | 96 | 200 µL/well |
| `BCRes300` | single-trough reservoir | 1 | 300 mL |
| `BC230` | tip box | 96 | 230 µL/tip |

Each is an open tray — four walls and a floor, never a closed box — with
translucent well walls, because an opaque bore reads as a black hole and hides
the liquid the trace exists to show. Liquid height comes from the simulator's
volume for that well, so the plate fills as the run plays and the reservoir
drops. The `.blend`'s own generic plate and tip-box blocks are hidden in favour
of these; they carry no state and these do.

A reservoir is one well, and the simulator knows it: a 96-channel aspirate of
150 µL takes **14.4 mL** out of it, not 150 µL. Declare 10 mL and the run fails.

## The transfer arm

`arm.js` drives the PF400's own `j1_z → j2_shoulder → j3_elbow → j4_wrist` chain,
after sliding the carriage along the rail to put the **shoulder** — not the
resting gripper — opposite its target. Nothing about the rig is assumed: each
revolute joint's axis is found by asking which of its local axes points most
nearly straight up (all three of a SCARA's joints turn about a vertical axis —
measured at 1.000 for all three here), the direction each joint turns is found by
nudging it, the prismatic lift is calibrated by the same probe used for the
Biomek pod, and the link lengths are read off the frames: **250 / 250 / 79 mm**,
which sum to the 579 mm Brooks publishes as the PF400's standard reach with
gripper.

There is no iterative solver. A PF400 is a 4-axis SCARA whose wrist exists to
point the hand, not to help it reach, so the wrist is an **orientation joint**:
the hand points radially out from the shoulder, which leaves shoulder and elbow
an exactly-determined two-link reach solved in closed form. Accuracy at the
nests: **0.00 mm**, median miss across 1,400 frames **0.00 mm**.

Leaving and re-entering park, the hand's heading is interpolated from the rest
pose's own heading to the one the job needs, across the whole ramp. Taking it
from the moving goal instead made the hand jump 90° the moment the ramp began
and then sweep 180° in a tenth of a second as the goal crossed the rail line.
Worst turn between frames at 60 fps is now **18.5°**.

### The robot you see is drawn by us

The `.blend` contains no PreciseFlex — only a labelled stand-in. Under the arm
root sit 54 meshes, **seven of them printed lettering** (14,528 triangles of text
against 23,645 for all 47 structural parts), over boxes and 764-triangle
cylinders. The model also carries **two** columns: a 628 mm stand-in on the arm,
and nine photo-traced meshes 1009.8 mm tall parented to the *enclosure*, so they
stand still while the arm travels along its rail.

`pf400.js` hides both and draws one robot to Brooks' published figures — 146 mm
gripper fingers on an 88.5 mm jaw, and the photo-traced column's
169 × 124 × 1010 mm section, a height that fits Brooks' 750 mm Z-travel option
and neither of the other two. The joint frames are the `.blend`'s and are
untouched; they were always right. Which wide face carries the Z carriage is a
choice, and panel detail is representative. See JOURNAL §12.

The arm only exists in `workstation.glb`, so arm steps are visible in the
**Full workstation** view.

## Colour and lighting

The machines wear the `.blend`'s own materials — 17 named PBR materials, used
unmodified: `Biomek i7 white` / `cream` / `black` / `dark` / `steel` / `silver` /
`orange` / `red` / `tip`, the Contact B and gripper metals, and
`Biomek i7 clear polycarbonate` at 13% alpha. That last one is why the pod is
visible working inside the enclosure in the workstation view.

Those materials are PBR, and `Biomek i7 steel` is metalness 0.80 — **a metal with
nothing to reflect renders black**, so lamps alone are not enough. The viewer
builds a small emissive room and prefilters it with `PMREMGenerator`
(`studioEnvironment()`), which is RoomEnvironment's trick written inline so
nothing extra has to be vendored, then adds a key and fill light on top. Output is
`NeutralToneMapping` at 0.92 exposure.

The schematic overlay has to stay readable against a white machine, so:

- deck tiles and the slab take `envMapIntensity` 0.12-0.15, holding their own colour
- position labels are stroked dark then filled light, legible on either background
- the synthetic gantry is translucent (opacity 0.4) — the labelled tiles are the
  content in that view, and the gantry only shows where the pod is

## Pod motion

The `.blend` is **rigged**. Inside the `Biomek i7 liquid handler` collection the
pod hangs off a three-axis chain of empties:

    beckman_biomek_i7
      Biomek arm X          (49 children)  - travels left/right
        Biomek MC pod Y     (18 children)  - travels front/back
          Biomek MC96 head Z (11 children) - travels up/down

The viewer drives those three nodes straight from `run_trace.json`: for each step
it takes the position the simulator says the step happened at and moves the pod
there, then dips the head, holds (a Mix oscillates), and lifts. Tips on the head
(`Biomek MC96 12x8 hollow fitted tips`) are shown only while the trace says tips
are loaded, and the head is tinted so the motion reads against the grey shell.

`rigDriver()` calibrates itself rather than assuming an axis convention, because
the joint axes here do **not** line up with world axes — the i7 is rotated, so
`arm X` local +x runs along world **-x**. At load it nudges each joint and measures
how far the head actually moved:

    ux = [-867.86, 0, 0]      world mm per local unit, arm X
    uz = [0, 0, -826.51]      pod Y
    uy = [0, +847.18, 0]      head Z        drop = 142.6 mm

then solves the two deck-plane axes as a 2x2 system. Any rotation, mirroring or
axis swap is handled, and nothing is hard-coded to one export.

Two traps worth recording, both of which cost a debugging round:

- **GLTFLoader renames nodes.** `PropertyBinding.sanitizeNodeName` turns every
  space into an underscore, so `Biomek arm X` arrives as `Biomek_arm_X` and a
  lookup by the Blender name silently returns nothing. `node()` matches either.
- **A missing rig looks like a view that simply has no rig.** `rigDriver()`
  returning `null` is the correct, quiet answer for the deck tray, so the failed
  lookups above produced no error at all — just a machine that sat still.

**Deck only (schematic)** has no rig, so it gets a synthetic gantry built in
`synthDriver()` — a rear beam, an arm and a head that follow the same pose. That
means the motion is visible before downloading any geometry.

What does *not* move: the Biomek gripper (parked in the model, and the method
never uses it), and the rail-mounted transfer arm. That arm does carry a full
joint chain in the `.blend` (`pf400__j1_z` > `j2_shoulder` > `j3_elbow` >
`j4_wrist` > fingers), so it could be driven the same way — this method just has
no Move Labware step to drive it with.

## Files

- `index.html`, `viewer.js` — the viewer (trace replay, view switching, pod motion)
- `method_i7_dilution.json` — a Biomek Method JSON authored against the official spec
- `../biomek-tools/validate_method.py` — static validator for method JSON
- `deck_i7_multichannel.json` — official coordinates, mm
- `alp_positions.json` — positions measured out of the .blend (for comparison only)
- `workstation.glb` (26 MB), `biomek_deck.glb` (13.5 MB), `biomek_deckplate.glb` (8.7 MB)
  — glTF exports of the .blend, loaded on demand by the View dropdown
- `rig.json` — the rig's rest pose, measured out of the .blend (reference only;
  the viewer calibrates itself at load time)


## Running a method virtually

One command does validate -> simulate -> publish:

    python ../biomek-tools/run_virtual.py method_i7_dilution.json

Then refresh http://127.0.0.1:8899/. Two example methods ship here:

| Method | Result |
|---|---|
| `method_i7_dilution.json` | PASS — 8 steps, 14.0 s |
| `method_i7_overfill.json` | FAIL — 300 µL into a 230 µL tip, and a source short of volume |

`simulate_method.py` executes the method with no instrument: it tracks pod tip
state and per-well volumes across all 96 channels, and reports three states —
**pass**, **fail**, or **cannot verify** (a needed capacity is unknown; never a
silent pass). The viewer reads the resulting `run_trace.json`, so what you see
replayed is the simulated run, not a re-reading of the method.

Caught failures include: tip overfill, aspirating from wells short of volume,
dispensing past well capacity, pipetting with no tips, loading tips twice,
tip boxes on a non-`TipLoad1x1` ALP, a deck with no trash, and ending with
tips still on the pod.

Assumed capacities live at the top of `simulate_method.py`
(`WELL_UL`, `TIP_UL`, `BOX_TIP`). Anything absent from those tables yields
**cannot verify** rather than a pass — edit them when you have real figures.

## Validating a method

    python ../biomek-tools/validate_method.py method_i7_dilution.json deck_i7_multichannel.json

Checks the envelope (`format`, `formatVersion` exactly `"1.0"`), Start/Finish anchors,
container terminators, anchors-never-disabled, `comArray` wrapper subtypes, `_biomekType`
misuse, labware instance references, and the deck rules that matter on a Multichannel pod
(tip boxes must sit on a `TipLoad1x1`; the deck must have a Trash for tip discard).

**This is a linter, not an import.** Only Biomek Software can confirm a method actually
imports and runs. In particular the labware/tip class names used here
(`BCFlat96`, `BC230`, `T230`) are i3 defaults and may not exist in your i7 project.
