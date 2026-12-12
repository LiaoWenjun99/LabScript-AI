#!/usr/bin/env python3
"""Regression suite for the virtual i7 cell.

Every case states what it expects and why. A case that stops failing is as much a
regression as one that starts: these rules are the only thing standing between a
method and a confident, wrong "pass".

    python -I biomek-tools/regression.py
"""
from __future__ import annotations

import copy
import json
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VIEWER = ROOT / "biomek-viewer"
DECK = VIEWER / "deck_i7_multichannel.json"
SIM = ROOT / "biomek-tools" / "simulate_method.py"
VAL = ROOT / "biomek-tools" / "validate_method.py"


def load(name: str) -> dict:
    return json.loads((VIEWER / name).read_text(encoding="utf-8"))


def simulate(method: dict) -> dict:
    with tempfile.TemporaryDirectory() as tmp:
        mp, out = Path(tmp) / "m.json", Path(tmp) / "t.json"
        mp.write_text(json.dumps(method, ensure_ascii=False), encoding="utf-8")
        subprocess.run([sys.executable, "-I", str(SIM), str(mp), str(DECK), "-o", str(out)],
                       text=True, capture_output=True, check=False)
        return json.loads(out.read_text(encoding="utf-8"))


def validate(name: str) -> str:
    r = subprocess.run([sys.executable, "-I", str(VAL), str(VIEWER / name), str(DECK)],
                       text=True, capture_output=True, check=False)
    line = next((l for l in r.stdout.splitlines() if l.startswith("RESULT")), "RESULT: ?")
    return line.split(":", 1)[1].strip()


def step_of(method: dict, kind: str, n: int = 0) -> dict:
    hits = [s for s in method["steps"] if s["stepType"] == kind]
    return hits[n]


results: list[tuple[bool, str, str]] = []


def expect(label: str, method: dict, want: str, needle: str = "") -> None:
    """want is 'pass', 'fail' or 'cannot verify'. needle must appear in some message."""
    trace = simulate(method)
    got = trace["status"]
    msgs = " ".join(
        m for s in trace["steps"] for m in (s.get("errors", []) + s.get("warnings", [])))
    ok = got == want and (not needle or needle.lower() in msgs.lower())
    detail = f"want {want}, got {got}"
    if needle and needle.lower() not in msgs.lower():
        detail += f"; message missing {needle!r}"
    results.append((ok, label, detail))


# ---------------------------------------------------------------- shipped methods
print("=" * 74)
print("SHIPPED METHODS — the happy paths must stay happy")
print("=" * 74)
for name, want in [
    ("method_i7_dilution.json", "pass"),
    ("method_i7_overfill.json", "fail"),
    ("method_nus_seal_peel.json", "cannot verify"),
    ("method_i7_span8_cherrypick.json", "pass"),
]:
    expect(f"{name} simulates {want}", load(name), want)
    v = validate(name)
    # "PASS (with warnings)" is still a pass; only FAIL is not.
    results.append((v.startswith("PASS"), f"{name} validates PASS", f"got {v}"))

# ---------------------------------------------------------------- MC96 rules
print()
print("=" * 74)
print("MULTICHANNEL (96-tip head) RULES")
print("=" * 74)
D = load("method_i7_dilution.json")

m = copy.deepcopy(D)
m["steps"].remove(step_of(m, "Multichannel Load Tips"))
expect("pipetting with no tips on the pod", m, "fail", "no tips")

m = copy.deepcopy(D)
asp = step_of(m, "Multichannel Aspirate")
asp["parameters"]["volume"] = 500
expect("aspirating 500 uL into a 230 uL tip", m, "fail", "overfill")

m = copy.deepcopy(D)
setup = step_of(m, "Instrument Setup")
for arr in setup["parameters"]["deckItems"].values():
    for obj in arr:
        if obj.get("properties", {}).get("name") == "DiluentPlate":
            obj["evalAmounts"]["values"] = [5.0] * 96
expect("source wells holding less than the step draws", m, "fail", "hold less than")

m = copy.deepcopy(D)
step_of(m, "Multichannel Dispense")["parameters"]["volume"] = 350
expect("dispensing past the well capacity", m, "fail", "")

m = copy.deepcopy(D)
m["steps"].remove(step_of(m, "Multichannel Unload Tips"))
expect("tips still on the pod at Finish", m, "fail", "")

# ---------------------------------------------------------------- Span-8 rules
print()
print("=" * 74)
print("SPAN-8 RULES  (8 probes, ONE uniform S-axis spacing, 0.5-5000 uL)")
print("=" * 74)
S8 = load("method_i7_span8_cherrypick.json")
COL1 = [f"{r}1" for r in "ABCDEFGH"]


def s8_wells(method: dict, wells: list[str]) -> dict:
    out = copy.deepcopy(method)
    for kind in ("Span8 Aspirate", "Span8 Dispense", "Span8 Mix"):
        for s in out["steps"]:
            if s["stepType"] == kind:
                s["parameters"]["wells"] = wells
    for s in out["steps"]:
        if s["stepType"] == "Span8 Load Tips":
            s["parameters"]["probes"] = len(wells)
    return out


expect("4 probes evenly spaced 2 apart (A,C,E,G) is legal",
       s8_wells(S8, ["A1", "C1", "E1", "G1"]), "pass")
expect("unevenly spaced probes (A,B,D,E)", s8_wells(S8, ["A1", "B1", "D1", "E1"]),
       "fail", "not evenly spaced")
expect("probes across rows AND columns (A1,B2,C3)", s8_wells(S8, ["A1", "B2", "C3"]),
       "fail", "both rows and columns")
expect("9 wells for 8 probes", s8_wells(S8, COL1 + ["A2"]), "fail", "more than the 8 probes")
expect("a well off the labware (Z9)", s8_wells(S8, ["A1", "Z9"]), "fail", "is not a well")

m = copy.deepcopy(S8)
step_of(m, "Span8 Aspirate")["parameters"]["volume"] = 0.1
expect("0.1 uL, under the 0.5 uL floor", m, "fail", "outside the i7 Span-8 range")

m = copy.deepcopy(S8)
step_of(m, "Span8 Aspirate")["parameters"]["volume"] = 6000
expect("6000 uL, over the 5000 uL ceiling", m, "fail", "outside the i7 Span-8 range")

m = copy.deepcopy(S8)
step_of(m, "Span8 Aspirate")["parameters"]["volume"] = 300
expect("300 uL into a 230 uL Span-8 tip", m, "fail", "overfill")

m = copy.deepcopy(S8)
m["steps"].remove(step_of(m, "Span8 Unload Tips"))
expect("Span-8 tips still on at Finish", m, "fail", "still on the Span-8 pod")

m = copy.deepcopy(S8)
m["steps"].remove(step_of(m, "Span8 Load Tips"))
expect("Span-8 pipetting with no tips", m, "fail", "no tips on the Span-8 pod")

# -------------------------------------------------- per-probe, not per-plate
trace = simulate(S8)
asp_state = next(s for s in trace["steps"] if s["kind"] == "Span8 Aspirate")["state"]
src = asp_state["labware"]["SourcePlate"]["wells"]
outside = [i for i, v in enumerate(src) if i >= 8 and v != 0.0]
results.append((not outside,
                "Span-8 touches ONLY its target wells (the 96-head would drain all 96)",
                f"{len(outside)} wells outside column 1 were disturbed"))

# ---------------------------------------------------------------- the two movers
print()
print("=" * 74)
print("PLATE MOVERS — the i7's own gripper vs the PF400 on the rail")
print("=" * 74)
m = copy.deepcopy(load("method_nus_seal_peel.json"))
m["steps"] = [s for s in m["steps"]
              if s["stepType"] not in ("Move Labware", "Device Operation")]
m["steps"].insert(-1, {"stepType": "Move Labware",
                       "parameters": {"labware": "AssayPlate", "to": {"position": "p6"}}})
trace = simulate(m)
mv = next(s for s in trace["steps"] if s["kind"] == "Move Labware")
results.append((mv.get("mover") == "i7 gripper" and not mv["warnings"],
                "deck->deck move is the i7 gripper, with no PF400 reach warning",
                f"mover={mv.get('mover')!r}, warnings={mv['warnings']}"))

trace = simulate(load("method_nus_seal_peel.json"))
offdeck = [s for s in trace["steps"]
           if s["kind"] == "Move Labware" and s.get("mover") == "PF400"]
results.append((len(offdeck) == 4,
                "off-deck moves are attributed to the PF400",
                f"{len(offdeck)} PF400 moves found, expected 4"))
reach = [s for s in offdeck if any("reach" in w for w in s["warnings"])]
results.append((len(reach) == 0,
                "the front row is in reach, so no reach warning survives the workflow",
                f"{len(reach)} reach warnings, expected 0: "
                + "; ".join(w for s in reach for w in s["warnings"] if "reach" in w)))

# The check must still bite. Staging the plate on P1 -- the deck's BACK row, a
# row the rail cannot help with because it travels in x only -- has to be caught,
# or the fix above has merely switched the reach test off.
m = copy.deepcopy(load("method_nus_seal_peel.json"))
m["steps"] = [s for s in m["steps"]
              if s["stepType"] not in ("Move Labware", "Device Operation")]
m["steps"].insert(-1, {"stepType": "Move Labware",      # deck->deck: the i7's own gripper
                       "parameters": {"labware": "AssayPlate", "to": {"position": "p1"}}})
m["steps"].insert(-1, {"stepType": "Move Labware",      # P1 -> off deck: the PF400
                       "parameters": {"device": "pf400", "labware": "AssayPlate",
                                      "to": {"device": "sealer"}}})
trace = simulate(m)
back = next(s for s in trace["steps"]
            if s["kind"] == "Move Labware" and s.get("mover") == "PF400")
hit = [w for w in back["warnings"] if "out of the arm's reach" in w]
results.append((len(hit) == 1 and "P1" in hit[0],
                "a plate staged on the deck's BACK row is still reported out of reach",
                f"warnings={back['warnings']}"))

# --------------------------------- the trace contract the 3D viewer reads
# The viewer places one probe per named well. It can only do that because the
# simulator writes the pattern into the trace; if that emission silently changes
# shape, the pod goes on drawing something plausible over the wrong wells. So
# the contract is pinned here rather than left to the browser to discover.

trace = simulate(S8)
pipetting = [s for s in trace["steps"] if s["kind"].lower().startswith("span8")
             and s["kind"].split()[-1].lower() in ("aspirate", "dispense", "mix")]
results.append((len(pipetting) == 3,
                "every Span-8 pipetting step is in the trace",
                f"{len(pipetting)} found, expected 3"))

missing = [s["kind"] for s in pipetting if not s.get("span8")]
results.append((not missing,
                "every Span-8 step carries a span8 block for the viewer",
                f"missing on {missing}"))

need = {"op", "labware", "labware_class", "position", "wells", "indices",
        "rows", "cols", "pitch_wells", "volume_ul"}
short = [sorted(need - set(s["span8"])) for s in pipetting if need - set(s["span8"])]
results.append((not short,
                "the span8 block names labware, position, wells, indices and pitch",
                f"fields missing: {short}"))

# Recompute the well indices here, from the well names, rather than trusting the
# simulator's own helper - the viewer indexes the plate's instanced wells with them.
def col_major(well: str, rows: int) -> int:
    return (int(well[1:]) - 1) * rows + (ord(well[0].upper()) - 65)

bad_ix = []
for st in pipetting:
    b = st["span8"]
    want = [col_major(w, b["rows"]) for w in b["wells"]]
    if want != b["indices"]:
        bad_ix.append((st["kind"], want, b["indices"]))
results.append((not bad_ix,
                "emitted well indices are column-major and match the well names",
                f"{bad_ix}"))

results.append((all(st["span8"]["pitch_wells"] == 1 for st in pipetting),
                "adjacent wells report an S-axis pitch of 1 well",
                f"{[st['span8']['pitch_wells'] for st in pipetting]}"))

wide = simulate(s8_wells(S8, ["A1", "C1", "E1", "G1"]))
wp = [st["span8"]["pitch_wells"] for st in wide["steps"] if st.get("span8")
      and st["span8"].get("wells")]
results.append((wp and all(v == 2 for v in wp),
                "every-other-well reports an S-axis pitch of 2 wells",
                f"{wp}"))

caps = [st["state"]["span8"]["cap"] for st in pipetting]
results.append((all(c == 230.0 for c in caps),
                "the state block carries the tip capacity the viewer fills against",
                f"{caps}"))

# A Move Labware step must NOT masquerade as Span-8 work.
mc = simulate(load("method_nus_seal_peel.json"))
leak = [st["kind"] for st in mc["steps"] if st.get("span8")]
results.append((not leak,
                "an MC96 method emits no span8 blocks at all",
                f"leaked on {leak}"))

# ---------------------------------------------------------------- report
print()
print("=" * 74)
for ok, label, detail in results:
    print(f"[{'PASS' if ok else 'FAIL'}] {label}")
    if not ok:
        print(f"       {detail}")
bad = sum(1 for ok, _, _ in results if not ok)
print("=" * 74)
print(f"{len(results) - bad}/{len(results)} as expected")
if bad:
    print(f"{bad} REGRESSION(S)")
raise SystemExit(1 if bad else 0)
