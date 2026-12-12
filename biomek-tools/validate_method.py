#!/usr/bin/env python3
"""Structural + deck-aware checks for a Biomek Method JSON.

Rules are taken from becls/biomek-software-web-api (cheatsheet, Method JSON
Structure, ALP catalog). This is a static linter, NOT a Biomek import: only the
Biomek software can tell you a method truly imports and runs.

    python validate_method.py <method.json> [deck.json]
"""
import sys
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass
import json, sys

ARRAY_SUBTYPES = {"boolean", "byte", "dateTime", "double", "integer",
                  "short", "single", "string", "variant"}
TERMINATORS = {"end", "multichannel select tips end"}
ANCHORS = {"start", "finish"} | TERMINATORS

# Workcell additions.
#
# CORRECTION: "Move Labware" IS a native Beckman i-Series step - the Software Reference
# Manual documents it as relocating labware from one DECK POSITION to another, with the
# instrument's own gripper. What is not native is naming an off-deck DEVICE as the
# destination: that is the PF400 on the rail, driven by a scheduler rather than by a
# method file. So a deck-to-deck Move Labware is ordinary Beckman and passes without
# comment; only an off-deck destination is flagged.
#
# "Device Operation" is not confirmed as a Beckman step type in any source we have.
EXTENSION_STEPS = {"move labware", "device operation"}

# Span-8 pod. Eight individually actuated probes; the S-axis sets ONE uniform spacing.
# The pod loads tips from a normal deck position, NOT from the Multichannel TipLoad1x1
# ALP, so the tip-load rule below must not be applied to a Span-8-only method.
SPAN8_STEPS = {"span8 load tips", "span8 aspirate", "span8 dispense",
               "span8 mix", "span8 unload tips"}
MC96_STEPS = {"multichannel load tips", "multichannel aspirate", "multichannel dispense",
              "multichannel mix", "multichannel unload tips"}

errors, warnings, notes = [], [], []


def check_extensions(steps, wc):
    """Extension steps must say they are extensions, and must name real things."""
    used = [s for s in steps if str(s.get("stepType", "")).lower() in EXTENSION_STEPS]
    if not used:
        return
    notes.append(f"{len(used)} workcell extension step(s) present "
                 f"({', '.join(sorted({s['stepType'] for s in used}))}). These are not Biomek "
                 f"step types — strip them before importing into Biomek Software.")
    for i, st in enumerate(used):
        if "_extension" not in st:
            warnings.append(f"{st['stepType']}: carries no '_extension' marker, so a reader "
                            f"cannot tell it is not a Beckman step type")
        p = st.get("parameters") or {}
        kind = str(st.get("stepType", "")).lower()
        if kind == "move labware":
            if not p.get("labware"):
                errors.append("Move Labware: no 'labware' named")
            to = p.get("to")
            if not isinstance(to, dict) or not ({"device", "position"} & set(to)):
                errors.append("Move Labware: 'to' must be {'device': ...} or {'position': ...}")
            elif wc and "device" in to and to["device"] not in wc.get("devices", {}):
                errors.append(f"Move Labware: no device {to['device']!r} in the workcell")
            elif wc and "device" in to and "nest" not in wc["devices"][to["device"]]:
                errors.append(f"Move Labware: device {to['device']!r} has no plate nest")
        else:
            dev = p.get("device")
            if not dev:
                errors.append("Device Operation: no 'device' named")
            elif wc and dev not in wc.get("devices", {}):
                errors.append(f"Device Operation: no device {dev!r} in the workcell")
            elif wc and "unidentified" in str(wc["devices"][dev].get("confidence", "")):
                warnings.append(f"Device Operation on {dev!r}: that device is unidentified in the "
                                f"3D model, so the operation cannot mean anything specific")
            if not p.get("operation"):
                warnings.append(f"Device Operation on {dev!r}: no 'operation' named")


def walk(steps, path="steps"):
    for i, s in enumerate(steps):
        here = f"{path}[{i}]"
        if not isinstance(s, dict):
            errors.append(f"{here}: step must be an object"); continue
        st = s.get("stepType")
        if not isinstance(st, str) or not st.strip():
            errors.append(f"{here}: missing required 'stepType'")
            continue
        if "parameters" not in s:
            errors.append(f"{here} ({st}): missing required 'parameters'")
        elif not isinstance(s["parameters"], dict):
            errors.append(f"{here} ({st}): 'parameters' must be an object")
        else:
            if "_biomekType" in s["parameters"]:
                errors.append(f"{here} ({st}): '_biomekType' must not be a key inside parameters")
            check_comarrays(s["parameters"], f"{here}.parameters")
        if s.get("disabled") is True and st.strip().lower() in ANCHORS:
            errors.append(f"{here} ({st}): anchors/terminators can never be disabled")
        sub = s.get("subSteps")
        if sub is not None:
            if not isinstance(sub, list):
                errors.append(f"{here} ({st}): 'subSteps' must be a list")
            else:
                if not sub:
                    errors.append(f"{here} ({st}): container has no terminator child")
                elif str(sub[-1].get("stepType", "")).strip().lower() not in TERMINATORS:
                    errors.append(f"{here} ({st}): last child must be a terminator "
                                  f"(got {sub[-1].get('stepType')!r})")
                walk(sub, f"{here}.subSteps")


def check_comarrays(node, path):
    if isinstance(node, dict):
        if node.get("_biomekType") == "comArray":
            sub = node.get("arraySubtype")
            if sub not in ARRAY_SUBTYPES:
                errors.append(f"{path}: illegal arraySubtype {sub!r}")
            if not isinstance(node.get("values"), list):
                errors.append(f"{path}: comArray needs a 'values' list")
        for k, v in node.items():
            check_comarrays(v, f"{path}.{k}")
    elif isinstance(node, list):
        for i, v in enumerate(node):
            check_comarrays(v, f"{path}[{i}]")


def main():
    method = json.load(open(sys.argv[1], encoding="utf-8"))
    deck = json.load(open(sys.argv[2], encoding="utf-8")) if len(sys.argv) > 2 else None

    # --- envelope ---
    if str(method.get("format", "")).lower() != "biomek method":
        errors.append(f"format must be 'Biomek Method' (got {method.get('format')!r})")
    if method.get("formatVersion") != "1.0":
        errors.append(f"formatVersion must be exactly '1.0' (got {method.get('formatVersion')!r})")
    steps = method.get("steps")
    if not isinstance(steps, list) or not steps:
        errors.append("'steps' must be a non-empty list")
        report(); return

    # --- root anchors ---
    first = str(steps[0].get("stepType", "")).lower()
    last = str(steps[-1].get("stepType", "")).lower()
    if first != "start":
        errors.append(f"root must begin with Start (got {steps[0].get('stepType')!r})")
    if last != "finish":
        errors.append(f"root must end with Finish (got {steps[-1].get('stepType')!r})")

    walk(steps)

    wc = None
    try:
        import os
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import workcell as WC
        wc = WC.workcell()
    except Exception as exc:
        notes.append(f"workcell not loaded ({exc}); extension steps checked for shape only")
    check_extensions(steps, wc)

    # --- deck-aware checks ---
    setup = next((s for s in steps
                  if str(s.get("stepType", "")).lower() == "instrument setup"), None)
    if setup is None:
        warnings.append("no Instrument Setup step; labware references cannot be checked")
        report(); return
    items = setup["parameters"].get("deckItems", {})
    named, tip_positions = {}, []
    for pid, contents in items.items():
        for lw in contents or []:
            nm = (lw.get("properties") or {}).get("name")
            if nm:
                named[nm] = pid
            if "tipType" in lw:
                tip_positions.append(pid)

    if deck:
        valid = {p["id"]: p for p in deck["positions"]}
        unknown = sorted(set(items) - set(valid))
        if unknown:
            errors.append(f"deckItems reference positions not on the "
                          f"{deck.get('deck')} deck: {unknown}")
        missing = sorted(set(valid) - set(items))
        if missing:
            warnings.append(f"{len(missing)} deck positions not declared in deckItems: "
                            f"{missing[:6]}{'...' if len(missing) > 6 else ''}")
        # Tip-load rule, per pod. The TipLoad1x1 requirement is the Multichannel pod's;
        # applying it to a Span-8-only method would invent a constraint.
        kinds = {str(x.get("stepType", "")).lower() for x in steps}
        uses_mc96 = bool(kinds & MC96_STEPS)
        uses_span8 = bool(kinds & SPAN8_STEPS)
        for pid in tip_positions:
            alp = (valid.get(pid) or {}).get("alpType")
            if uses_mc96 and alp != "TipLoad1x1":
                errors.append(f"tip box at {pid!r} sits on {alp!r}; a Multichannel pod can only "
                              f"load tips from a TipLoad1x1 position")
            elif uses_mc96:
                notes.append(f"tip box at {pid} is on a TipLoad1x1 position - OK for Multichannel")
            elif uses_span8:
                notes.append(f"tip box at {pid} is on {alp!r}; this method drives the Span-8 pod, "
                             f"whose tip-position rule we have not established - not checked")
            else:
                notes.append(f"tip box at {pid} is on {alp!r}; no pipetting step uses it")
        if uses_span8:
            notes.append("method drives the Span-8 pod: 8 probes, one uniform S-axis spacing, "
                         "0.5-5000 uL. The supplied 3D model carries only the Multichannel "
                         "head, so this describes an i7 Hybrid / Dual Span-8.")
        if uses_mc96 and uses_span8:
            notes.append("method drives BOTH pods; confirm the instrument is a Hybrid before "
                         "running it")
        has_trash = any(p["alpType"].startswith("Trash") for p in deck["positions"])
        if not has_trash:
            errors.append("deck has no Trash position; Unload Tips has nowhere to discard")
        else:
            notes.append("deck has a Trash position reachable for tip discard")

    # --- labware instance references ---
    for s in steps:
        loc = s.get("parameters", {}).get("location")
        if isinstance(loc, str) and loc and loc not in named:
            errors.append(f"{s['stepType']}: location {loc!r} is not a labware instance "
                          f"named in Instrument Setup (have: {sorted(named)})")
    pods = {s["parameters"]["pod"] for s in steps
            if isinstance(s.get("parameters"), dict) and "pod" in s["parameters"]}
    if len(pods) > 1:
        warnings.append(f"method mixes pods: {sorted(pods)}")
    report()


def report():
    print(f"errors: {len(errors)}  warnings: {len(warnings)}  notes: {len(notes)}")
    for e in errors:   print("  ERROR  ", e)
    for w in warnings: print("  WARN   ", w)
    for n in notes:    print("  note   ", n)
    print("\nRESULT:", "FAIL" if errors else ("PASS (with warnings)" if warnings else "PASS"))
    print("Static checks only - a real import/run check needs Biomek Software.")
    sys.exit(1 if errors else 0)


if __name__ == "__main__":
    main()
