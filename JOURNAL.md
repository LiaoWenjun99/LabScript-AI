# Biomek i7 virtual cell — work journal

**2026-12-11 to 2026-12-15.** Covers `biomek-viewer/`, `biomek-tools/` and `renders/`. Nothing in
upstream LabscriptAI was modified. Sections 0–9 are the first day; 10 and 11 are the second; 12 is
the third, prompted by lab video of the real cell. 11.4–11.5 revise findings the earlier sections
state confidently and wrongly, and 12 does the same to 11.2 — where they do, the earlier text
carries a pointer forward rather than being quietly rewritten.

Times are file modification times from the working copy, used here as phase markers.

---

## 0. The question we started with

> Can the NUS Biofoundry Biomek i7 workstation be exercised with the tools in the LabScript-AI
> repo and the supplied 3D model?

**Partly, and not the way it looks.** LabscriptAI's skills and plugins are Opentrons-only — there
is no Biomek backend, no Biomek labware library, and no Biomek device profile anywhere in the
repo. So the honest answer was: the harness *shape* transfers (author → validate → simulate →
view a trace), the harness *code* does not. We rebuilt that shape for the Biomek and kept the
same four stages, which is why `biomek-tools/` looks the way it does.

Searching for an off-the-shelf Biomek device profile came up empty. The closest public artefact
is Beckman's own `becls/biomek-software-web-api`, which the user pointed us to. Its deck-layout
pages were useful for position naming and ALP classes, but that page **labels itself
"Illustrative, not a literal export."** Everything derived from it is treated as provisional in
the code and in `README.md`. (An earlier draft of the README called it an "official export
sample" — that was my overclaim and it is corrected.)

The live Biomek Web API was deliberately **not** brought up. Its own README warns: no HTTPS,
default port 8080, must never be exposed beyond a trusted local network. The user confirmed
virtual-only was the goal, so no instrument control path exists in any of this.

---

## 1. What we were given

| Thing | Detail |
|---|---|
| `NUS_Biofoundry_3D_Model/NUS_Biofoundry_Workstation.blend` | 8,158,257 B, exported from Blender 5.2 LTS |
| `NUS_Biofoundry_3D_Model_Guide.pdf` | 1,047,057 B |
| `LabscriptAI.pdf` | the preprint (bioRxiv 10.1101/2025.09.30.679666) |

The guide's own caveat, verbatim, and the single most important sentence in this whole journal:

> **"Photo-based layout. Dimensions and some device identities are approximate."**

The model is a photograph reconstructed by eye. It is not a survey of the bench. Every number
below inherits that, and the one hard geometric contradiction we found (§5) is almost certainly
a consequence of it rather than a fact about the real cell.

---

## 2. Render it (15:06 – 15:09)

Installed Blender 5.3.1 and drove it headless (`--background --python`). Nine renders into
`renders/`: author camera, front, both three-quarters, top-down, and four of the Biomek deck
including an orthographic top view. `05_biomek_deck.png` later became the colour reference for
the viewer's materials.

---

## 3. A deck and a browser viewer (15:47 – 16:25)

- Exported glTF/GLB with `export_apply=True`: `workstation.glb` (26,368,764 B) and
  `biomek_deckplate.glb` (8,725,304 B).
- Vendored **three.js r170** (MIT) into `biomek-viewer/vendor/` with a `VENDORED.txt` — ES-module
  import maps, `GLTFLoader`, `OrbitControls`. No CDN, no network at runtime.
- `deck_i7_multichannel.json` + `alp_positions.json` — deck positions and ALP classes.
- `biomek-tools/validate_method.py` and `simulate_method.py` — static checks, then a timed
  step-by-step simulation that emits `run_trace.json` for the viewer to play.
- Two methods to prove both verdicts: `method_i7_dilution.json` (passes) and
  `method_i7_overfill.json` (fails on purpose).
- `python -m http.server 8899 --bind 127.0.0.1`, loopback only.

The viewer grew three selectable views — schematic deck, Biomek machine, full workstation —
after the user asked for the machine to be toggleable "just like how labscript ai did for
opentrons".

---

## 4. Making the machine actually move (17:07 – 18:22)

The user reported: *"i dont see the pipette or machine actually moving."* They were right, and
the cause was three separate bugs stacked on each other.

**Bug 1 — the Blender export silently dropped the rig.** The export selected
`[o for o in deck_col.all_objects if o.type == 'MESH']`. The Biomek's articulation is carried by
*empties*, not meshes, so the entire kinematic chain was filtered out. Re-exported selecting all
object types → `biomek_deck.glb` grew to 13,514,652 B, and `rig.json` records the rest pose
measured out of the .blend.

The chain that was missing: `beckman_biomek_i7 → Biomek arm X (49 children) → Biomek MC pod Y (18)
→ Biomek MC96 head Z (11)`.

**Bug 2 — the pod moved backwards.** With the rig present the head tracked `1436.1 − target_x`:
a 180° rotation somewhere up the parent chain. Rather than guess a sign, the viewer now
**probes** at load time — nudge each axis one unit, measure where the TCP went, solve a 2×2
linear system. The probe reports `ux = [-867.86, 0, 0]`, `uz = [0, 0, -826.51]`,
`uy = [0, +847.18, 0]`, drop 142.6 mm. No axis convention is hard-coded anywhere.

**Bug 3 — GLTFLoader renames nodes, and the failure was silent.** `PropertyBinding.sanitizeNodeName`
turns spaces into underscores, so `Biomek arm X` becomes `Biomek_arm_X`. Every lookup returned
`null`. And because a null rig is *legitimate* in the schematic deck view, nothing threw — the
machine just sat still, exactly as reported. Fixed with a `node()` helper that accepts either
spelling. **I then walked into the same trap in my own test harness** and had to fix it there too,
which is the clearest evidence that the silent-null design was the real defect.

**The transfer arm.** `arm.js` drives the PF400's own URDF-derived joint empties
(`j1_z / j2_shoulder / j3_elbow / j4_wrist`) with CCD inverse kinematics after sliding the
carriage along the rail. Each revolute joint's axis is discovered by asking which of its local
axes points most nearly straight up — measured **1.000 for all three**, confirming the SCARA
layout rather than assuming it. Accuracy at the nests started at 12.5 mm and reached **0–7 mm**
by raising CCD iterations from 14 to 26.

---

## 5. Reading the cell, and the reach problem (18:05 – 18:36)

### What the machines are

Read off the model's own object names, with confidence stated rather than smoothed over.
Recorded in `workcell_nus.json`.

| Device | Identity | Confidence | Evidence |
|---|---|---|---|
| Liquid handler | Beckman Coulter Biomek i7, MC96 pod | **named** | `beckman_biomek_i7` |
| Transfer arm | Brooks PreciseFlex 400 on a linear rail | **named** | `brooks_preciseflex_400__urdf__*` |
| Sealer | Azenta A4S roll heat sealer | candidate — *the model author's own label* | `azenta_automated_roll_heat_sealer_a4s`, `ahs__plate_carriage` |
| Peeler | Azenta XPeel seal remover | candidate — *the model author's own label* | `custom-biomek-photo-xpeel-v2`, "Dark purple takeup reel" |
| Aqua lidded unit | **UNIDENTIFIED** | unidentified | `custom-biomek-photo-aqua-v2` — no vendor string anywhere in the file |
| White shelf unit | **UNIDENTIFIED** | unidentified | `custom-biomek-photo-white-v2` — no vendor string anywhere in the file |

The aqua unit reads as a small incubator/shaker or a bench cycler from its parts (hinged cream
lid, side air grilles, rubber feet) but **it was not named**, and guessing it would have put a
fabricated instrument into a protocol.

### The arm cannot reach the deck

> **Retracted entirely (see 11.4 and 11.5).** There is no shortfall. The arm reaches the deck's
> front row with 68 mm to spare. Everything in this subsection is an artefact of two bugs in our
> own viewer and one unit mismatch in our own simulator; the figures below are kept only so the
> reasoning that produced them stays auditable. `rail_shift_y_m` is now `0.0` and the fudge is
> deleted.

This is the finding worth carrying to the real bench. The rail runs along **x only**, so the
shoulder's y is pinned at −0.32 m whatever the carriage does.

- Nearest deck row (ALP centres at y = +0.349) → **0.669 m** away, against a **0.579 m** arm.
  **Short by 90 mm.** No carriage position helps.
- Back row → 1.173 m, **594 mm** beyond reach.
- All four device nests *are* reachable.

`workcell_nus.json` carries `calibration.rail_shift_y_m: 0.10` to close the 90 mm with 10 mm to
spare, with a long `why` stating plainly that this is **a correction to a photo-based
reconstruction, not a measurement** — set it to `0.0` to see the model exactly as supplied. The
simulator reports the as-modelled shortfall either way, which is why the new workflow still
raises reach warnings on steps 7 and 13.

Even after the correction: **only the front row is ever reachable** (P5, P10, P15, P20, P25, P30).
Anything the arm must collect has to be staged front-row first. Tip-load and trash columns stay
out of reach, which is correct — those are the pod's business.

### Real labware instead of boxes

The user asked for microplates and reservoirs in place of "the current weird boxes". Built
`labware.js` + `labware_specs.json` to the **ANSI/SLAS 1-2004 / 4-2004** standard: 127.76 × 85.48 mm
footprint, 9.00 mm pitch, A1 centre at 14.38 / 11.24 mm. Four classes: `BCFlat96` (360 µL),
`BCPCR96` (200 µL), `BCRes300` (one well, 300 mL), `BC230` (230 µL tips). The .blend's own generic
plate blocks are hidden in favour of these, because these carry state and those do not.

The spec file's header flags that **heights, well diameters and working volumes are typical for
the class, not figures from a vendor drawing** — they drive the volume checks, so they need
correcting against real consumables before a capacity result is trusted. A class missing from the
file produces "cannot verify", never an assumption.

Three rendering bugs here: the plate body was a **closed box** that sealed the wells and liquid
inside it (rebuilt as four walls + a floor); the well bores were **opaque and rendered as black
holes** hiding the liquid (now translucent polystyrene, `#9fb0c4` at 0.30, DoubleSide); and tip
boxes drew **96 phantom liquid cylinders** because `setVolumes` never ran on them (`liquid.count = 0`
at build time).

**The reservoir is one well and the simulator knows it.** A 96-channel aspirate of 150 µL takes
**14.4 mL** out of it, not 150 µL. Declaring 10 mL fails the run — tested.

### The workflow

`method_nus_seal_peel.json` — 15 steps, real Biomek Method JSON
(`format: "Biomek Method"`, `formatVersion: "1.0"`, `_biomekType`, `comArray`, Start/Finish
anchors), with the arm and device steps carried in a declared `_extensions` block and per-step
`_extension` markers.

> **Correction (see 10.1).** What this section originally said — that *"`Move Labware` and
> `Device Operation` are not Biomek Software step types"* — is **wrong about `Move Labware`**.
> Beckman documents it as a native step that moves labware between **deck positions** with the
> instrument's own gripper. Only the off-deck moves, to the sealer and the peeler, are workcell
> scheduler operations on the PF400. `Device Operation` remains a scheduler operation. The
> simulator was reach-checking every move against the PF400's envelope because of this, and
> warned about a deck-local hop the PF400 never makes.

Reservoir at P1, assay plate at **P5** (front row, so the arm can reach it), tips at TL1:
load tips → aspirate 150 µL → dispense → mix 3 × 75 → unload → move to sealer → seal 26 s →
move to the aqua unit → hold 45 s → move to peeler → peel 18 s → move back to P5 → finish.

---

## 6. What is verified, and how

Every number below was produced by a command in this session, not from memory.

| Check | Result |
|---|---|
| `method_i7_dilution.json` validator | **PASS**, 0 warnings |
| `method_i7_dilution.json` simulator | **PASS**, 14.0 s, 0 errors, 0 warnings, 8 steps |
| `method_nus_seal_peel.json` simulator | **CANNOT VERIFY**, 121.0 s, 0 errors, **3** warnings (was 5; the two reach warnings were false — see 11.5) |
| Pod lands on TL1 / P1 / P6 / TR1 | **dx = dz = ±0.0 mm**, dip 1.00, bottom 30, tips toggle, parks at end |
| PF400 IK miss at the four nests | 7 / 7 / 7 / 3.1 / 0 mm — **superseded, see 11.2** |
| Joint verticality (3 revolute joints) | **1.000** each — SCARA confirmed |
| Rail / lift calibration | 867.9 mm and 847.2 mm per unit, probed |
| Reservoir arithmetic | 120000 → 105600 µL after one 96 × 150 µL aspirate |
| Labware state | tips@TL1 liq=0; reservoir liq=1; AssayPlate **0 → 96** liquid instances at dispense; SEAL appears at t=60 |
| Negative cases | **8 of 8 behaved as expected** |
| Arm geometry, drawn shells + 1400 frames of motion, in-browser | **27/27** — `check_arm.mjs`, see 11.4–11.5, 12.7 and 12.9 |
| Regression suite | **36/36 as expected**, exit 0 |

The 8 negative cases: pipetting a sealed plate → FAIL. Pipetting an off-deck plate → FAIL.
Double seal → FAIL. Peeling an unsealed plate → FAIL. Moving into an occupied nest → FAIL.
Reservoir short (10 mL declared against a 14.4 mL draw) → FAIL. Operating an unknown device →
FAIL. Control case → does not fail. Printed `ALL AS EXPECTED`.

**CANNOT VERIFY is the correct verdict for the new workflow, not a defect.** One step runs on a
device the model does not name. A simulator that returned PASS there would be lying. The named
reason it prints is: *"what device 'green_unit' actually is"*.

Verified visually by headless Playwright/Chromium screenshots: real i7 livery matching
`renders/05_biomek_deck.png`, open plates with cyan liquid, reservoir with green liquid, a tip box
with 96 tips, the arm extended carrying the plate, and the step list showing its amber warnings.

---

## 7. What we do not know

1. **Two devices are genuinely unidentified.** Named them "UNIDENTIFIED" rather than guessing.
   Resolving these turns the workflow's verdict from CANNOT VERIFY into a real one.
2. **Two more are the model author's candidates,** not confirmed — the sealer and peeler.
3. **Dimensions are approximate by the model's own statement.** ~~The 90 mm reach shortfall is
   most likely an artefact of the photo reconstruction.~~ **Settled, and it was neither:** the
   shortfall was ours, not the model's — see 11.4 and 11.5. The deck pitch in the `.blend`'s ALP
   grid *is* 13–17% coarse, which is why both the viewer and the simulator have to convert into
   deck millimetres rather than measure in model space. No tape measure needed.
4. **Labware heights and volumes are class-typical,** not vendor drawings.
5. **No Biomek Software import check has been run.** Everything here is our own static checking
   and simulation; `validate_method.py` says so in its own output footer.
6. **We do not know what is actually loaded on the real deck.** The labware in the viewer is what
   the protocol declares, which is a plausible configuration, not an inventory.

---

## 8. Open items

- **Draw-call performance.** Measured under software rendering (SwiftShader, CPU rasteriser):
  schematic 19.9 fps idle / 16.1 playing, whole machine 0.9, full workstation **0.4**. Attributed
  before reporting: idle workstation **with no IK running is also 0.4**, and one IK solve costs
  **1.03 ms** — so the cost is 2,137 meshes / 2,401 nodes of raw draw calls, not the new code. A
  real GPU will behave very differently. Merging the static GLB geometry by material (via the
  already-vendored `BufferGeometryUtils`) would cut ~2,137 calls to about 17. **Offered, not done
  — awaiting the go-ahead.** It is the only open item not blocked on information we do not have,
  and it may be solving a non-problem: 0.4 fps is a CPU rasteriser figure, and no measurement on
  real GPU hardware has been taken.
- **Identify the aqua lidded unit and the white shelf instrument,** then replace the timed holds
  with real operations.
- ~~**Measure the rail-to-deck distance on the real bench** and set `rail_shift_y_m` from the
  measurement, or to 0.0.~~ **Closed, no bench visit needed** — see 11.4 and 11.5. There was
  nothing to correct: `rail_shift_y_m` is `0.0` and the field is now a note explaining why it
  exists. Both the viewer and the simulator measure in deck millimetres and agree the arm
  reaches.
- **Correct `labware_specs.json`** against the actual consumables in use.

---

## 9. Upstream: contributing the Biomek target back to LabscriptAI

Having built the cell beside LabscriptAI, the question became whether it could go inside it.
Answer: mostly yes, and the architecture had the socket already.

### Correcting the record on "Opentrons-only"

Earlier in this work I said LabscriptAI's skills were Opentrons-only. **That was too blunt**, and
reading the code and the preprint together settled it. The accurate split:

| Layer | Platforms |
|---|---|
| Authoring / compile | Opentrons OT-2 + Flex (native Python API), Hamilton Vantage (PyLabRobot v0.1.6), Tecan Fluent (pyFluent -> `.gwl`) |
| **Execution-aware runtime** | **Opentrons Flex only** |

There is a platform-neutral core I had missed: `labscriptai/planir/schema.py` defines a Plan IR
(`bpl.plan_ir.lh.v0`) with six primitives — `ASPIRATE, DISPENSE, MIX, PICK_TIPS, DROP_TIPS, WAIT`
— and `PLR_BACKENDS = {serializing, hamilton, ot2, tecan_evo, tecan_fluent, auto}`. Per-platform
compilers hang off it. The package docstring warns: *"Do not invent a third IR."*

What stands is the part our work rested on: **`biomek` and `beckman` return zero hits across the
entire codebase and zero across the preprint.** The skills really are Flex-specific —
`plugins/skills/authoring-guide.md` is titled "# Authoring (Flex)".

### The paper says the same thing as the code

It is candid, which is worth recording. Its own limitations section:

> "Live runtime testing was confined to Opentrons Flex, whereas Hamilton recovery was assessed by
> shadow replay."

> "Validation covered selected liquid-handling configurations, not end-to-end control of all
> biofoundry instruments."

And the numbers match that shape. The headline **96.7% is 87/90 SimPass**, where SimPass means
running without errors **in the Opentrons v8.5.1 simulator** — so the flagship benchmark is
Opentrons-only. StatePass, the harder check, is 73/90. The 12/12 matched fault pairs ran on a
Flex. Hamilton was 16 community error logs replayed offline, 12/16, with *"no commands issued to
a Hamilton instrument."*

### What we built: `compile_biomek.py`

775 lines, plus 340 lines of tests, sitting alongside `compile_hamilton.py` and
`compile_fluent.py` with the identical stdin-JSON -> stdout-JSON contract and
`{ok, stage, error, hint}` failure envelope. **No IR change was needed** — `PLR_BACKENDS` already
had `serializing`, and `DeviceProfile.artifactExt` already allowed `".json"`.

**The finding that shaped the whole design.** Plan IR addresses individual wells. The i7
Multichannel pod is a 96-tip head that addresses whole columns through a tip pattern. Compiling
one into the other silently would turn `ASPIRATE plate:A1 50 uL` into 96 x 50 uL = **4.8 mL**.

So the compiler maps wells to a column selection plus a per-row tip pattern and **reports every
narrowing of the selection** instead of accepting it. It is demonstrable: feed it a per-well plan
and it compiles, warns that the head is 96 wide, and the resulting method then **fails our own
simulator** with `plate: 95 well(s) hold less than the 50.0 uL this step draws`. The warning
predicted the failure.

The honest conclusion: **the Span-8 pod is the correct target for per-well work, and it is not
implemented.** `--pod span8` refuses outright rather than faking it.

### Verified

- Whole-plate plan: compiles with **0 warnings**, then `validate_method.py` PASS and
  `simulate_method.py` **PASS, 14.0 s, 0 errors, 0 warnings**. That round trip is a real test in
  the suite, skipped automatically when `biomek-tools/` is absent.
- **9 negative cases** all fail with a human message and a hint, never a traceback.
- `test_compile_biomek.py` **13/13**; `tests/biomek_compile.test.ts` **9/9**; `tsc` clean for
  server and web; **295/296** node tests pass.
- `checks` is `["virtual_deck", "biomek_compile"]` — **`plr_sim` is deliberately absent**, because
  PyLabRobot has no Biomek backend and claiming it would be false. A test asserts it stays absent.

Three bugs the tests caught while wiring: `HARDWARE_PRESETS` is a separate map from
`DEVICE_REGISTRY`, and a missing entry there makes `POST /api/session` return 400 for the new
device (surfacing only as `AssertionError: biomek_i7`), plus two counts hardcoded at five devices.

### A bug found in their code, and PR #48

`compile_hamilton.py` and `compile_fluent.py` **both die on Windows.** They print their result
with `ensure_ascii=False` and both put a `->` (U+2192) in that payload; against a cp1252 console
that raises `UnicodeEncodeError`, so the process exits 1 with **empty stdout** — and the server
reads that as "compiler did not start", so the real reason never surfaces.

Proven rather than guessed: same input under `PYTHONIOENCODING=utf-8` exits 0, under `cp1252`
fails. A/B on the branch: `main` gives FAILED (4 failures + 1 error) and FAILED (1 failure); with
the fix both are **OK**, and both compilers exit 0 under utf-8, cp1252 and ascii. The payload
still carries its **3 intact U+2192 characters**, so the arrows survive rather than being
stripped — which is why `sys.stdout.reconfigure` was chosen over `ensure_ascii=True`, the latter
changing output on every platform rather than only fixing Windows.

**Opened as [PR #48](https://github.com/KRATSZ/LabScript-AI/pull/48)**, from a fork
(`LiaoWenjun99/LabScript-AI`) against `KRATSZ/LabScript-AI:main`. Twelve added lines, nothing
else. Left with the maintainers to take or leave.

The one claim in that PR resting on argument rather than measurement: that it is a **no-op on
Linux and macOS** because stdout is already UTF-8 there. No Linux or macOS machine was available
to check; a maintainer can confirm it in seconds.

Our own `compile_biomek.py` is immune by construction — **zero non-ASCII characters** in the whole
file, verified, and it reconfigures stdout anyway so it does not depend on staying that way.

### Repository mechanics worth knowing

- `origin` is `KRATSZ/LabScript-AI`, and our permissions on it are **`"push": false`** — pull
  only. Contributing means a fork plus a PR; nothing can be written to upstream directly.
- **The repo has no LICENSE file.** `git ls-files` finds none, despite the README describing the
  project as open source. That leaves the terms for outside contributions unclear, and it is
  reasonable to ask them to add one.
- `webdemo/package.json` runs its tests with `python3`, which does not exist on a default Windows
  install, so `npm test` will not complete on Windows even with PR #48 merged. Flagged in the PR,
  deliberately not fixed there.

### Branches

| Branch | Holds | State |
|---|---|---|
| `fix/windows-compiler-stdout-encoding` | the 12-line Windows fix | pushed to the fork, **PR #48 open** |
| `feat/biomek-i7-compiler` | `compile_biomek.py` + tests + web-demo wiring, 14 files, +1,606 lines | committed locally, **not pushed** |

Deliberately independent: the i7 branch is cut from `main` and does **not** carry the Windows
fix, so the Hamilton and Fluent Python suites still fail when run on it from Windows. On Linux or
macOS, or once #48 lands, they pass.

### What this does not solve

Their Plan IR is liquid-handling only. There is **no primitive for `Move Labware` or
`Device Operation`** — the workcell-scheduler steps that `method_nus_seal_peel.json` needs, and
the whole reason those ride in an `_extensions` block. Getting the PF400 and the sealer/peeler
into the IR proper is an architectural proposal to put to them, not a drop-in, and "do not invent
a third IR" means it has to be their call.

---

## 10. The second pod and the second mover (and one thing I had wrong)

The user, reading the earlier sections, said two things about the real instrument that the work
so far did not reflect: *"I believe my lab one is advanced, i even saw the tips expanding and
contracting. And there should be plate movers as well right"*. Both were right, and both
exposed a gap.

### 10.1 I had claimed `Move Labware` was not a Biomek step. It is.

In section 5 and in `method_nus_seal_peel.json` I had written that `Move Labware` is not a Biomek
Software step type and was ours. **That was wrong.** Beckman's Software Reference Manual
documents it as a native step: it moves labware from one *deck position* to another using the
instrument's **own gripper**. The consequence was not cosmetic. The simulator reach-checked
*every* move against the PF400's 579 mm envelope, so a deck-local P5 → P6 hop drew a bogus
*"594 mm beyond the arm"* warning for a move the PF400 never makes.

The fix is a single distinction that the trace now carries explicitly:

```python
on_deck = src[0] == "deck" and dest[0] == "deck"
ev["mover"] = "i7 gripper" if on_deck else "PF400"
```

Deck → deck is the i7's own gripper and is not reach-checked. Anything off-deck — to the sealer,
the peeler, a nest — is the PF400 on its rail, and *is* reach-checked. Every move in the trace now
says which mover did it, and the viewer's step detail shows `[i7 gripper]` or `[PF400]`.

So the cell has **two plate movers**, not one, and the earlier sections were describing only the
second. Seven step labels in `_extensions` were reworded accordingly.

### 10.2 The tips that expand and contract: a Span-8 pod

"Tips expanding and contracting" is the **Span-8** pod. An i7 can be ordered as i7 Hybrid
(MC + Span-8), i7 Span-8, or i7 Dual Multichannel; everything built before this point assumed the
**MC96** head only — 96 tips, fixed pitch, whole-plate or whole-column stamping. A Span-8 is a
different machine: eight individually actuated probes, numbered **1–8 from the back of the
instrument to the front**, with the **S-axis setting one uniform spacing** shared by all eight,
over a **0.5–5000 µL** range. That is the entire list of facts we take from Beckman. The probe
pitch in millimetres and the S-axis travel limits are **not** in any source we have, so they are
never asserted anywhere in the code — `method_i7_span8_cherrypick.json` carries an explicit
`not_established` field naming exactly those two.

Five step types were added to the simulator (`Span8 Load Tips / Aspirate / Dispense / Mix /
Unload Tips`) and the volume model was rebuilt per probe. The important difference from the MC96
path is not the step names, it is the bookkeeping: an MC96 aspirate moves liquid in all 96 wells
at once, while a Span-8 aspirate touches **only the wells it names**, and the eight probes can
afterwards hold eight different volumes. The validator's tip-position rule was made pod-aware,
because the MC96 rule does not apply to a pod whose tip-loading behaviour we have not established
— it now emits a note saying so rather than a false pass.

### 10.3 Drawing a pod the model does not contain

The supplied `.blend` has exactly one pipetting rig — `Biomek arm X` → `Biomek MC pod Y` →
`Biomek MC96 head Z`, 11 meshes — and **no Span-8 geometry whatsoever**. There was nothing to
drive, so `biomek-viewer/span8.js` draws one: a translucent carriage and eight probes with
disposable tips, each with its own liquid column.

It is labelled on the page, not only in the source. A note appears in the sidebar on a Span-8 run
and nowhere else, stating that the pod is drawn by us, listing the three facts taken from Beckman
and naming the two that are not established. The point is that nobody should ever mistake it for
a measurement of the user's instrument.

What makes it more than decoration is where the probes go. The simulator now writes the resolved
pattern into the trace — labware, deck position, well names, column-major well indices, the
uniform pitch in wells, and the volume — and the viewer places **each probe over its own named
well**, using the same `wellPos` table the plate geometry was built from. The per-probe liquid
columns are filled from the simulator's own per-probe loads, interpolated across the working
stroke so a dispense visibly drains rather than cutting from full to empty (both endpoints are the
simulator's numbers; only the ramp between them is ours). On a Span-8 run the MC96 head parks
instead of being dragged to wells it never visits, which is what an i7 Hybrid does anyway: both
pods are fitted, one moves per step.

A `Run` selector on the page switches between the MC96 + PF400 seal/hold/peel run and the Span-8
cherry-pick. Changing it reloads the page, which is honest about the fact that every bit of scene
state comes from the trace.

### 10.4 What is verified, and how

| Check | Result |
|---|---|
| `biomek-tools/regression.py` | **35 / 35 as expected**, exit 0 |
| `biomek-tools/check_viewer_span8.mjs` (headless Chromium) | **43 / 43 checks pass**, no page errors |
| Probe placement vs. wells, every Span-8 step | **0.0000 mm** — exact, recomputed independently |
| Probe spacing, adjacent-well pattern | 9.000 mm × 7 gaps, uniform, probe 1 at the back |
| Probe spacing, every-other-well pattern | 18.000 mm × 3 gaps, still exactly over A1/C1/E1/G1 |
| Eight different volumes (230…0.5 µL) | 7 distinct fill heights; a 0.5 µL probe still reads as wet |
| Liquid in transit mid-stroke | aspirate 0 → 4.68 → 8.26; dispense 8.26 → 3.58 → 0 |
| MC96 run unaffected | Span-8 pod hidden, caveat hidden, head still tracks its steps |
| `method_i7_span8_cherrypick.json` | validator **PASS** 0/0/3 notes; simulator **PASS** 13.4 s 0/0 |
| All four methods, validator + simulator | unchanged from before the Span-8 work |

The expected well positions in the browser check are recomputed **inside the check** from
`deck_i7_multichannel.json` and `labware_specs.json` — tile centre, ANSI/SLAS A1 offset, 9.00 mm
pitch — so the assertion is not the viewer grading its own homework.

**Eleven Span-8 negative cases are all caught**, each with its own message: non-uniform spacing
(`A1,B1,D1,E1` → *"gaps of [1, 2] wells"*), probes spread across both rows and columns
(`A1,B2,C3`), nine wells for eight probes, a well that is not on the labware (`Z9`), 0.1 µL (under
the floor), 6000 µL (over the ceiling), 300 µL into a 230 µL tip, pipetting with no tips, tips
still on the pod at Finish, source wells too shallow, and a control case that correctly does not
fail. A twelfth check confirms a Span-8 step drains **only** its eight target wells — where the
96-head would have emptied all 96.

The trace shape the viewer depends on is pinned by its own regression cases, including one that
recomputes the column-major well indices from the well names independently of the simulator's
helper. If that emission silently changes shape, the suite fails rather than the pod quietly
drawing something plausible over the wrong wells.

### 10.5 What we still do not know about the Span-8

1. **The probe pitch in millimetres and the S-axis travel limits.** Not in any source we have.
   The simulator therefore checks spacing in **wells**, not millimetres, and the viewer places
   probes over named wells rather than at a guessed pitch.
2. **Whether a row-wise pattern is physically reachable.** The eight probes are a single line. A
   column (`A1…H1`) is clearly reachable. A *row* (`A1,A2,A3…`) would need the line to lie across
   the plate instead of along it, and nothing we have says whether the pod can do that. The
   validator currently accepts it, because we cannot show it is impossible; the viewer draws the
   probes along the line of the wells themselves and makes no claim about the mechanism.
3. **Whether this cell's i7 is in fact a Hybrid.** The user's description of expanding and
   contracting tips says a Span-8 is fitted. Which configuration — Hybrid, Span-8 only, or Dual
   Multichannel — is not established, so the deck JSON and the viewer keep both pods available.
4. **The tip-loading rule for the Span-8.** The MC96 `TipLoad1x1` rule is not applied to Span-8
   methods, and the validator says so in a note rather than passing silently.

---

## 11. The arm: what it is, and why it looked wrong

The user asked which robotic arm this is, *"because in the video it looks bad at some points"*.
Two questions, and they turned out to be connected.

### 11.1 It is a Brooks PreciseFlex 400 on a Brooks 2 m linear rail

This is not inference from the silhouette. The model names it, in **73 node names**:

```
brooks_preciseflex_400__urdf__j1_z / j2_shoulder / j3_elbow / j4_wrist
pf400__root, pf400__tcp, pf400__gripper, pf400__finger_left, pf400__lift_carriage,
pf400__brand_badge, pf400__model_label, ... (69 more)
```

The forearm mesh carries a readable **"PreciseFlex 400"** texture label in the render. The supplied
guide PDF says only *"the rail-mounted transfer arm in front"* — the identification comes from the
`.blend` itself, which is why `workcell_nus.json` already carried `confidence: "named"`.

Brooks' own PF400 datasheet matches the model in two independent places:

| | Brooks datasheet | This model |
|---|---|---|
| Standard reach | **433 mm (579 mm with gripper)** | `planar_reach_m.max` = **0.579** |
| Link breakdown | servo gripper with standard fingers **146 mm** | 250 + 250 + **79** mm |
| Linear rail, 2 m travel version | **2.37 m long** × 0.23 deep × 0.12 high | rail housing spans x −1.385…0.985 = **2.370 m** |
| Payload | 1 kg (500 g with gripper) | — |
| Z-axis | 400 mm standard, 750 or 1160 mm options | belt slot spans **589 mm** — *not* a catalogue option |

The rail length matching Brooks' 2 m version to the millimetre is the strongest single piece of
evidence: the model author used real dimensions, not a sketch. The Z travel not matching any
catalogue option is a reminder that it is still a photo-based reconstruction.

Brooks also sells an extended-reach PF400 (588 mm, or 734 mm with the gripper). We thought for
a while that this cell might need one. It does not — see 11.4.

### 11.2 Three separate defects, measured not guessed

> **Incomplete (see 12.1).** There were four. This section treats the arm's *shells* as adequate
> and audits only its motion; the shells were in fact the main defect, and the biggest one — that
> the `.blend` contains no PF400 at all, only a labelled stand-in — went unnoticed here because
> every measurement below is a measurement of the kinematics, which were right.

A 1,401-frame sample of the whole run through the real browser, reading joint quaternions and the
gripper position out of the scene graph:

| Defect | Before | After |
|---|---|---|
| Solver discontinuities (gripper moves <5 mm, a joint swings >8°) | 34 events, worst **18.8°** in one frame | **0** |
| Gripper teleport out of park | **753 mm in a single frame** | eased, no jump |
| Settled miss at the three device nests | 7.7 / 3.1 / 0.0 mm | **0.0 / 0.0 / 0.0 mm** after 11.3–11.4 |
| Settled miss returning the plate to P5 | 90.1 mm | **0.0 mm** after 11.3–11.4 |

**Defect 1, the snapping.** `ccd()` re-solved from the rest pose on every frame, deliberately, so
that a pose was a function of its target alone. But a two-link arm has an elbow-up and an
elbow-down solution for nearly every target, and re-solving from rest let the converged pose jump
branches mid-sweep. That is the 18.8°-per-frame snap. The solver now continues from where the arm
already is, which keeps it on one branch, and falls back to a fresh solve when the warm one
converges worse — accuracy never loses to prettiness. Median miss across the run improved from
3.1 mm to **0.1 mm** as a side effect.

**Defect 2, the teleport.** The arm was parked until the exact frame its first job began, then
snapped to it. It now walks out of rest over the step before its first move and walks back in over
the last step, interpolating from the driver's own measured parked gripper position.

**Defect 3** is not a bug. See below.

### 11.3 The viewer was shrinking the arm by 17% — fixed

The arm's measured maximum extension in the rendered scene was **478.5 mm**, not 579 mm.
`applyTransform` rescales the whole `.blend` **per axis** (0.86786, 0.84718, 0.82651) so its
168 × 126 mm grid sits under this deck's 145.8 × 104.14 mm tiles. Reasonable for scenery; wrong
for a kinematic chain:

```
579 mm x 0.82651 = 478.5 mm   <- exactly the measured value
```

Worse than shrinking: the arm root is rotated **90° about Y underneath that scale**, and a
non-uniform scale applied outside a rotation is a **shear**. So the arm was not merely rendering
small, it was distorting as its joints turned.

Scaling the arm node itself cannot fix that — the parent's scale lands outside the child's
rotation either way. `unsquashArm()` instead inserts a node between them whose scale cancels the
per-axis fit and restores a uniform 1000 (metres → millimetres), with a position chosen so the
arm does not **move**: where the fit puts the robot in the room is still the fit's business, only
its size and squareness are ours. The rail, benches and enclosure are deliberately left alone —
scenery, no kinematics to distort, and un-scaling them would shift every nest the arm is
calibrated against.

The measurement afterwards:

```
max planar reach = 579.0 mm
```

**579.0** — Brooks' published standard-reach-with-gripper figure, to one decimal, arrived at
independently from the rig's own link geometry. That is the strongest confirmation available that
the un-squash is right and that the `.blend`'s arm was built to real dimensions.

### 11.4 The reach shortfall was never real

With the arm at true scale, one more bug surfaced. The rail heuristic slid the carriage to put
the **resting gripper** over the target's x. The rail travels in x only, so the gap the arm must
span is minimised by putting the **shoulder** there instead; aiming the gripper left an x offset
the arm then had to spend reach on. That cost about 50 mm of effective reach for free.

With both fixed, and `rail_shift_y_m` set to **0.0** — no correction at all, the arm drawn exactly
where the model puts it:

| | Before | After |
|---|---|---|
| Solver discontinuities | 34, worst 18.8° in one frame | **0** |
| Gripper teleport out of park | 753 mm in one frame | **none** |
| Median miss across the run | 3.1 mm | **0.00 mm** |
| Settled miss, all four moves | 90.1 / 0.0 / 0.0 / 90.1 mm | **0.0 / 0.0 / 0.0 / 0.0 mm** |
| Invented correction needed | `rail_shift_y_m: 0.10` | **0.0 — deleted** |
| Gripper-to-plate through every carry | — | 26.0 mm at all 12 samples |

So the 90 mm shortfall that §5 agonised over, and that `rail_shift_y_m` was invented to paper
over, **was two bugs in our own viewer**. The model was fine. The binding gap is **510.9 mm** of
deck z against a 579 mm arm — 68 mm of margin.

And the earlier speculation that an **extended-reach PF400 (734 mm)** might be needed is moot: a
**standard** one reaches everything. That question is withdrawn.

### 11.5 The simulator was wrong in the same way, and has been fixed

`workcell.py` had been warning *"P5 is 669 mm from the rail against a 579 mm arm, short by
90 mm"*. Same root cause as the viewer's squash, in a different guise: it ran the check in the
**`.blend`'s own coordinate grid**, whose ALP pitch (168 × 126 mm) is 13–17% coarser than the real
i7 deck (145.8 × 104.14 mm). So it measured a distance in an over-coarse grid and compared it
against Brooks' real-world 579 mm. That is not a reach test; it is a unit mismatch, and it was
inflating every gap by about a fifth.

`Frame` gained `model_to_deck`, the inverse of the conversion it already had, and `Arm` now works
entirely in **deck millimetres**. Deck positions need no conversion at all — they were already in
deck mm, and converting them *into* the model's metres was the bug. A device's nest, which really
is declared in model metres, is converted on the way in.

Two further corrections came with it:

- **The shoulder.** `arm.shoulder` in `workcell_nus.json` says model y −0.32 m, which converts to
  deck y 1125 mm. The rig's own `j2_shoulder` frame sits at deck y **1082.9 mm** — 42 mm away.
  That field has always been labelled reference rather than truth, so the check now uses the
  probed figure, recorded under `calibration.measured`. Probed at three carriage positions (park,
  over P5, over P30) it is invariant, exactly as a rail that travels in x only requires.
- **The x gap costs nothing.** The old check treated the carriage's travel as a hard window on the
  target's x. But the rail closes the x gap for free; the only real question is whether the travel
  covers the stand-off the geometry asks for. That is now what it tests.

| Location | Gap in deck y | Verdict |
|---|---|---|
| Deck front row — P5, P10, P15, P20, P25, P30 | 510.9 mm | **reaches**, 68 mm spare |
| Deck row 2 — P4 … P29 | 615.0 mm | out by 36 mm |
| Deck row 3 — P3 … P28 | 719.1 mm | out by 140 mm |
| Deck rows 4–5 — P1, P2 … | 823 / 927 mm | out by 244 / 348 mm |
| Sealer | 331.4 mm | **reaches** |
| Peeler | 57.1 mm | **reaches** |
| Green unit | 314.0 mm | **reaches** |
| White unit | 90.2 mm | **reaches** |

The simulator and the viewer now agree, and they agree on the right answer: the seal/peel
workflow's two reach warnings are gone, all four devices are in reach, and the deck's **back four
rows are still correctly rejected**. The regression suite pins both halves of that — no reach
warning survives the workflow, *and* a plate staged on P1 is still reported out of reach, so the
fix cannot degrade into the check being switched off. 36 cases, all as expected.

What did **not** change: the seal/peel verdict is still **CANNOT VERIFY**, and that is correct.
The three remaining warnings are device-identity warnings, and the verdict hangs on the one thing
no amount of geometry can settle — `green_unit` is an unidentified box in a photo-based model.
Expecting the reach fix to clear the verdict was a wrong guess on my part; reach was never what
was blocking it.

---

## 12. The arm was never in the model (rebuilt from the lab video)

The user said the arm "still looks wrong" and sent three phone videos of the real cell. They were
decisive, though not in the way I expected: they settled nothing by measurement and everything by
telling me where to look.

### 12.1 There is no PreciseFlex in the `.blend`

I stopped guessing from the footage and counted what the model actually contains. Under the arm
root sit **54 meshes**. Seven of them are *printed lettering*:

| mesh | triangles |
|---|---|
| `pf400__upper_label` | 3,668 |
| `pf400__model_label` | 2,840 |
| `pf400__control_label` | 2,412 |
| `pf400__brand_label` | 2,096 |
| `pf400__axis_label` | 1,704 |
| `pf400__rear_port_label` | 980 |
| `pf400__model_number` | 828 |
| **text total** | **14,528** |
| all 47 structural parts | 23,645 |

More than a third of the arm's geometry is text. The structure under it is boxes and 764-triangle
cylinders. The supplied model does not contain a PF400; it contains a **labelled stand-in** for
one. That is why §11's motion audit could read 0.0 mm and zero discontinuities while the thing
still looked wrong on screen: the kinematics were never the problem.

**This corrects §11.2.** That section lists three defects and treats the shells as adequate. They
were not; they were the main defect, and the two below are part of it.

### 12.2 The gripper existed but could not be seen

`pf400__finger_left` and `pf400__finger_right` are 128 × 8 × 14 mm at **48 triangles each**, and
`pf400__gripper` is a **12-triangle** slab. Brooks' standard servo-gripper finger is 146 mm, so
128 mm is roughly right — the fingers were simply too slight to read at any normal zoom. That is
the whole explanation for a carried plate appearing to float, which earlier notes had put down to
the grip offset. `grip_check` had measured a correct 26.0 mm clearance at all twelve samples; the
clearance was right and there was nothing drawn to see it against.

### 12.3 The model carries two columns, and the robot walks out of one

The sharpest finding, and one I would not have gone looking for without the video:

- the arm asset carries `pf400__column_spine`, **628 mm** tall, with `pf400__belt_slot` giving
  **589 mm** of travel;
- the scenery carries nine more meshes — `Long_column_black_back_channel`,
  `Long_column_front_bright_rail` ×2, `Long_column_rear_web`, `Long_column_side_extrusion` ×2,
  `Photographed_visible_vertical_black_slot`, `Photographed_visible_vertical_silver_groove` ×2 —
  each **1009.8 mm** tall, spanning x 729–898 and z 1013–1137, centred on x 813.5 against the arm
  root's 813.3. Those are the same column, traced from a photograph.

They are parented to `Benches, shelving, rail and enclosure`, **not** to the arm. So the
photo-traced column stands still while the arm travels up to 330 mm along its rail, and the arm's
own short stand-in column slides out of it. Two columns, interpenetrating, one of them moving.

It also answers a question §11 had left open and I had been ready to ask the user to measure.
Brooks sells the PF400 with **400, 750 or 1160 mm** of Z travel; the stand-in's 589 mm matches
none of them. The photo-traced column is 1009.8 mm tall, which fits the **750 mm** option — and
this cell's own trace needs 595 mm of vertical travel (TCP from y 39 to y 634), so the 400 mm
option could not serve it at all. No bench visit needed; the evidence was already in the file.

### 12.4 What was rebuilt, and what is a choice

`biomek-viewer/pf400.js` draws the robot and hides both stand-ins. Every length is either read off
the rig at load or taken from Brooks:

- **links 250 / 250 / 79 mm**, read from the rig's own joint frames. They sum to **579 mm**, which
  is exactly Brooks' published standard reach with gripper. *The `.blend`'s kinematics were right
  all along* — worth saying plainly, because §11 spent a long time doubting them.
- **146 mm** gripper fingers, Brooks' standard, on an **88.48 mm** jaw: the ANSI/SLAS plate width
  of 85.48 mm plus 1.5 mm of clearance a side.
- **169 × 124 × 1009.8 mm** column, the photo-traced section, on **750 mm** of travel.

Stated as choices, not measurements: **which wide face carries the Z carriage** (the photo trace
only shows the face the camera could see, so the carriage is put on the deck-facing side, which
saves the arm reaching back over its own column), and all panel detail — status ring, fastener
pattern, controller box. The blue status ring is in the footage; its exact height is not.

What the video could *not* do is give dimensions. There is no object of known size in the arm's
plane and the lens is unknown, so nothing below was measured off a frame. The video's whole
contribution was telling me the model was a stand-in and what the real machine's silhouette is:
tall white column with twin dark belt slots, blue status ring, cylindrical shoulder drum stepping
off the column, two thin flat links at different heights, a thin fork gripper.

### 12.5 The hand was a fourth degree of freedom nobody was using

Drawing the fingers at 146 mm exposed something invisible while they were 48-triangle slivers.

A PF400 is a 4-axis SCARA — Z, shoulder, elbow, wrist — and its **wrist exists to point the hand,
not to help it reach**. `arm.js` was driving all three revolute joints at a two-dimensional target
with CCD. That is one degree of freedom more than the problem has, and the solver wandered in it:
measured over the seal-peel run, the gripper's yaw swung **214° between two adjacent frames** and
flipped across ±180° twice. With invisible fingers that was a faint shimmer. With real ones it
would have read as the hand spinning on the end of the arm.

So the wrist is now an orientation joint, as it is on the real machine. The hand points radially
out from the shoulder, which leaves shoulder and elbow an exactly-determined two-link reach to a
two-dimensional point — closed form, no iteration, no elbow branch to flip. Three consequences,
all improvements:

1. **Reach becomes exactly 579 mm by construction**, because the hand is then collinear with the
   arm: 250 + 250 + 79. It no longer merely *measures* as Brooks' figure, it *is* it.
2. **Every target is hit to 0.00 mm**, and the median miss across 1,400 frames is 0.00 mm.
3. `planar_reach_m.min` (0.079 m) — which the simulator already carried and the viewer ignored —
   is now enforced, by standing the carriage off along the rail. That is both the real minimum
   reach of a folded SCARA and what keeps the hand's heading continuous.

That last point took a wrong turn worth recording. The carriage rule puts the shoulder exactly
over the target's x, so a target level with the rail lands **on** the shoulder, where a radial
heading is undefined — and it flipped 180° in one frame. Enforcing the minimum reach fixes it,
but only if the stand-off always goes the same way along the rail; standing off toward +x on one
side and −x on the other just moves the flip from 0° to ±180°.

### 12.6 A test that was measuring its own sample rate

The first version of the continuity check reported a 180° flip at t = 120.73 and I nearly went
looking for another bug. Sampled at 60 fps — what the page actually draws — the same moment is:

```
t         dx     dz     yaw     d(yaw)
120.6000   0.0  -79.5   -90.0     0.0
120.6167  59.0  -52.6   -41.7    48.3
120.6333  74.7  -25.7   -19.0    22.7
120.6500  79.0    1.0     0.7    19.7
120.6667  74.1   27.3    20.2    19.6
120.6833  58.3   53.3    42.5    22.2
120.7000   4.2   78.9    86.9    44.5
120.7167   0.0  103.9    90.0     3.1
```

A smooth 180° sweep over six frames as the goal crosses the rail line — which the arm genuinely
has to do to work on the far side. The coarse pass was stepping straight over the 158 mm band the
turn happens in and reporting a clean 180°, because **a jump and a sweep look identical when your
sample is wider than the sweep**. The committed check now samples the busiest moment at 60 fps and
asserts the step *shrinks* with the sample, which is the thing that actually distinguishes them.

That left a real complaint, which 12.9 fixes: 44.5° per frame is about 2,700°/s, faster than any
wrist, and it reads as a snap at park.

### 12.7 Verified

`node biomek-tools/check_arm.mjs` — **27/27**, up from 15 (25 before 12.9). The twelve new ones pin what used
to be true only by inspection (the last two arrived with 12.9):

| check | result |
|---|---|
| the stand-in PF400 is no longer drawn | 0 meshes visible, 0 of them printed text |
| the enclosure's photo-traced column is gone too | 0 visible |
| a rebuilt PF400 is drawn in its place | 47 meshes |
| fingers at Brooks' standard length | 146 × 9 × 18 mm, both |
| jaw fits an ANSI/SLAS plate with a little clearance | 88.48 mm against 85.48 mm |
| the hand's busiest turn is a sweep, not a jump | 44.5°/frame at 60 fps vs 180° sampled 8× coarser |
| and it turns in one contiguous run of frames | 7 frames, contiguous |
| a carried plate is *between* the fingers | 77 carried frames, all in the jaw |
| a plate in the jaws turns with the hand | 37 frames aligned |
| a plate off the gripper sits square to the deck | 56 frames, worst \|yaw\| 0.0 |
| the hand leaves and re-enters park at the rest heading | 0.0° against the rig's 0.0° |
| the column never travels into the scenery | clear at every target, against 1,249 meshes |

Unchanged and re-run: reach 579 mm, shoulder at deck y 1082.9 and invariant under carriage travel,
front row 510.9 mm with 68.1 mm spare, row 2 correctly out at 615.0 mm, all four device nests in
reach, zero solver discontinuities in 1,400 frames, median miss 0.00 mm, four carries settling at
0.00 mm, no page errors.

Also re-run and unchanged: `regression.py` **36/36**, `check_viewer_span8.mjs` **43/43**, all four
views on both runs loading with **zero page errors**. Nothing in the simulator, the calibration or
the reach check was touched by any of this.

### 12.9 Two faults the rebuild introduced, found by looking at it

Both reported from a screenshot, and both real.

**The column was travelling into the furniture.** Making the column travel with the carriage is
mechanically right — it is bolted to it — but the `.blend`'s own layout does not allow it. The
shelving tower and the instruments on it stand **on the rail's line**, sharing the column's z
band, from deck x = 1622 mm, with obstructions as low as y = −133 mm. The carriage rule puts the
shoulder over the target's x, so serving any device drove a metre of column through a shelf, an
XPeel, a tray tunnel and nine other things. Measured: **35 intersections** across the four device
targets.

This was invisible before only because the thing that travelled was the 628 mm stand-in while the
full-height column stood still in the scenery, where it was clear of everything.

The fix is not to shorten the column — obstacles start below the rail — but to stop the carriage
short and spend reach on the rest, which the arm has. `railClearance` in `pf400.js` sweeps the
column's own footprint against every visible scenery mesh at load and returns the widest clear run
of rail containing the park position: **x ≤ 1525 mm**, with a 12 mm margin, against 30 blockers.
Nothing became unreachable — the furthest nest, `green_unit`, is 522 mm from the last clear
carriage position against a 579 mm arm. Measured again: **0 intersections**.

It is measured rather than typed because a figure like 1525 mm is exactly the sort of constant
that rots the moment the `.blend` changes. The window is recorded in `workcell_nus.json` as
`calibration.measured.carriage_clear_deck_x_mm` and **`workcell.py` now reads it too**, so the
simulator's reach check and the viewer agree on where the carriage can be — the disagreement
§11.5 closed stays closed. Both now report the same window, −141 … 1525 mm.

> Worth recording: `railClearance` first reported that the park position itself was obstructed.
> It was not. `applyTransform` had just rescaled the whole scene and nothing had flushed it, so
> every world matrix below it was stale and the measurement was being taken against the *unscaled*
> model. One `updateMatrixWorld(true)`. A geometric test that silently measures the wrong frame is
> the same class of bug as §11.5's unit mismatch, which is sobering.

**And I had missed a tenth mesh.** `hideStandIn` matched `Long_column_*` and
`Photographed_visible_vertical_*`, which is nine of the photo-traced column's parts. The tenth is
`Column_upper_end_cap` — same assembly, different prefix — so the cap stayed behind, capping a
column that was no longer there.

**The hand snapped at park.** Separate fault, same report. The hand's heading was taken from the
goal, and on the park ramp the goal slides from a nest to the rest pose, crossing the rail line.
Two consequences: the heading jumped 90° the instant the ramp began, because the rest pose's 0°
is not the heading any goal implies; and it then sat still for most of the ramp before sweeping
180° in about a tenth of a second.

The heading now comes from where the ramp **ends**, not from the goal sliding along it:
`rampHeading` interpolates from the rest pose's own heading to the heading the first job needs,
across the whole ramp. At u = 0 that reproduces the rest pose exactly, so there is nothing left to
snap, and the same turn is spread over 0.8 s instead of 0.1 s. Measured at 60 fps:

| | before | after |
|---|---|---|
| worst turn between frames, whole run | 44.5° | **18.5°** |
| leaving park | 90° in one frame | **1.4°/frame**, 0° → −90° |
| returning to park | 180° over ~6 frames | **2.8°/frame**, −90° → 0° |

Both ramps now begin and end at the heading the rig actually rests at, which `check_arm.mjs`
asserts rather than leaving to the eye. 25 → **27 checks**, the two new ones being the park
headings and a column-clash audit that reaches every target in the run and intersects the column
against all 1,249 visible scenery meshes.

### 12.8 Still open, from the video

Videos 1 and 3 show both unidentified instruments clearly — **AZENTA** branding is legible on one,
and the teal-panelled lidded unit (`green_unit`) is in full view on its stand. **No model number
is readable in any frame I pulled.** So the seal/peel verdict stays **CANNOT VERIFY**, for exactly
the reason §11.5 gives. A still of either nameplate would close it.

Video 2 is ~25 s of the **real Span-8 running** — eight black probe barrels, braided tubing per
channel, a caution decal on the head, tips dipping into a rack hand-labelled "Dilution Tubes Room
Temp." §10.3 drew that pod from Beckman's prose alone because the `.blend` contains no Span-8 at
all. There is now something real to match it against; not done.

The videos stay on the user's machine. Nothing was uploaded anywhere.

---

## 13. Files added

```
biomek-viewer/
  pf400.js               the PreciseFlex 400 the .blend does not contain, built to Brooks' figures

biomek-tools/
  workcell.py            labware specs, workcell, deck↔model frame, arm reach, device nests
  validate_method.py     static checks + _extensions validation
  simulate_method.py     timed simulation, state tracking, trace emission, both pods
  run_virtual.py         convenience runner
  regression.py          36 cases: both pods, both movers, arm reach, and the viewer's trace contract
  check_viewer_span8.mjs headless-Chromium check of the Span-8 pod, 43 assertions
  check_arm.mjs          headless-Chromium check of the PF400, 15 assertions: measures the rig's
                         geometry, then audits 1400 frames of the motion the viewer draws
  blender/               the three export scripts that produce the .glb files and
                         alp_positions.json / rig.json, + README

biomek-viewer/
  index.html             viewer page + legend
  viewer.js              scene, shared coordinate frame, pod solver, labware placement, arm pose
  labware.js             SLAS-conformant plates, reservoirs, tip boxes, liquid, seals
  arm.js                 PF400 CCD inverse kinematics
  span8.js               schematic Span-8 pod - ours, because the .blend has no Span-8
  vendor/                three.js r170 (MIT) + OrbitControls, VENDORED.txt
  workcell_nus.json      device identities, confidence, nests, arm kinematics, calibration
  labware_specs.json     four labware classes, ANSI/SLAS geometry
  deck_i7_multichannel.json, alp_positions.json, rig.json
  method_i7_dilution.json, method_i7_overfill.json, method_nus_seal_peel.json
  method_i7_span8_cherrypick.json   8 probes, one per well, column 1 of P1 -> P5
  run_trace.json         MC96 + PF400 run, played by the viewer
  run_trace_span8.json   Span-8 run, selected with ?run=span8
  README.md

renders/                 nine Blender stills
JOURNAL.md               this file
```

**Not committed, on purpose.** The three `.glb` files are ~49 MB of geometry exported out of the
supplied `.blend`; the `.blend` itself, the two PDFs and `renders/` are bulk or third-party. All
are gitignored, and `biomek-tools/blender/README.md` is the derivation for the geometry, so a
clone can rebuild it rather than carry it. `alp_positions.json` and `rig.json` *are* committed
despite being generated: they are small, and the simulator's deck↔model frame is built from them.

Upstream, on their own branches rather than in our tree (see section 9):

```
labscriptai/webdemo/python/compile_biomek.py       Plan IR -> Biomek Method JSON
labscriptai/webdemo/python/test_compile_biomek.py  13 tests
labscriptai/webdemo/tests/biomek_compile.test.ts   9 tests, incl. the real TS/Python contract
labscriptai/webdemo/server/src/devices.ts          biomek_i7 registry entry + presets
labscriptai/webdemo/server/src/backend.ts          parse/run/attach BiomekCompile
labscriptai/webdemo/web/src/{devices,artifacts,types,display}.ts   card, download, labels
labscriptai/webdemo/python/compile_{hamilton,fluent}.py            the PR #48 Windows fix
```

---

## 14. How to pick it back up

```bash
# serve (loopback only)
cd biomek-viewer && python -m http.server 8899 --bind 127.0.0.1

# validate and simulate, writing the trace the viewer plays
python -I biomek-tools/validate_method.py biomek-viewer/method_nus_seal_peel.json \
                                          biomek-viewer/deck_i7_multichannel.json
python -I biomek-tools/simulate_method.py biomek-viewer/method_nus_seal_peel.json \
                                          biomek-viewer/deck_i7_multichannel.json \
                                          -o biomek-viewer/run_trace.json
```

```bash
# the Span-8 run the viewer offers as ?run=span8
python -I biomek-tools/simulate_method.py biomek-viewer/method_i7_span8_cherrypick.json \
                                          biomek-viewer/deck_i7_multichannel.json \
                                          --alps biomek-viewer/alp_positions.json \
                                          -o biomek-viewer/run_trace_span8.json

# everything, before changing any of it
python -I biomek-tools/regression.py                       # 36/36, exit 0
node biomek-tools/check_viewer_span8.mjs                   # 43/43, needs the server up
node biomek-tools/check_arm.mjs                            # 27/27, needs the server up
```

The two `.mjs` checks need playwright and an installed chromium. If node cannot resolve it,
point at an install: `PW=/path/to/node_modules/playwright/index.js node biomek-tools/check_arm.mjs`.

`check_arm.mjs` is the one to run after touching `arm.js`, `pf400.js`, `viewer.js`'s
`unsquashArm` or `rebuildArm`, or anything under `workcell_nus.json → calibration`: the figures in
`calibration.measured` are inputs to the simulator's reach check, and that script is where they
come from. It also pins the arm's *drawn* geometry — finger length, jaw width, and that a carried
plate is between the fingers rather than near them — because those were previously true only by
inspection, which is exactly how they would rot.

Then open <http://127.0.0.1:8899/> and choose **Full workstation** to watch the arm, or pick
**Span-8 — cherry-pick** from the `Run` selector to watch the eight probes.
