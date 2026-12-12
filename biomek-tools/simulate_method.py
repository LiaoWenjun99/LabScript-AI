#!/usr/bin/env python3
"""Virtual run of a Biomek Method JSON: execute it, track state, emit a run trace.

No instrument, no Biomek software. Tracks pod tip state and per-well volumes,
and reports problems in three states, matching LabscriptAI's convention:

    pass           - executed with no rule violation
    fail           - a rule was broken (overflow, no tips, insufficient volume)
    cannot verify  - a needed capacity/geometry fact is unknown; NOT a pass

    python simulate_method.py <method.json> <deck.json> [-o run_trace.json]
"""
import sys
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass
import json, sys, argparse

# --- declared facts. Unknown entries deliberately yield "cannot verify". -----
import os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import workcell as WC

SPECS = WC.labware_specs()             # biomek-viewer/labware_specs.json
CHANNELS = 96                          # Multichannel 96-tip head
PROBES = 8                             # Span-8 pod: 8 individually actuated channels

# Span-8 facts taken from Beckman documentation, not guessed:
#   * eight individually actuated probes, numbered 1-8 from the BACK of the
#     instrument to the front;
#   * the S-axis sets a UNIFORM spacing between probes, so the eight targets must
#     be evenly spaced - an arbitrary scatter of wells is not reachable;
#   * i7 pipetting range 0.5 - 5000 uL.
# NOT found in any source, so never asserted here: probe pitch in millimetres and
# the S-axis travel limits. A spacing we cannot check yields "cannot verify",
# never a silent pass.
SPAN8_MIN_UL = 0.5
SPAN8_MAX_UL = 5000.0

# Kept for anything not in the spec file, and so older methods still run.
WELL_UL = {k: v["well_volume_ul"] for k, v in SPECS.items() if "well_volume_ul" in v}
TIP_UL = {"T230": 230.0}               # BC230 box -> T230 tips
BOX_TIP = {"BC230": "T230"}
WELL_COUNT = {k: v.get("wells", CHANNELS) for k, v in SPECS.items()}

STEP_SECONDS = {
    "start": 0.6, "instrument setup": 1.6, "multichannel load tips": 2.0,
    "multichannel aspirate": 2.4, "multichannel dispense": 2.2,
    "multichannel mix": 2.8, "multichannel unload tips": 1.6, "finish": 0.8,
    "move labware": 4.5, "device operation": 3.0,
    "span8 load tips": 2.2, "span8 aspirate": 2.0, "span8 dispense": 1.8,
    "span8 mix": 2.6, "span8 unload tips": 1.8,
}


def well_rc(well, rows, cols):
    """'A1' -> (row 0-based, col 1-based). None if it is not a well on this labware."""
    text = str(well or "").strip().upper()
    if len(text) < 2 or not text[0].isalpha() or not text[1:].isdigit():
        return None
    row, col = ord(text[0]) - ord("A"), int(text[1:])
    if not (0 <= row < rows and 1 <= col <= cols):
        return None
    return row, col


def span8_pitch(rcs):
    """Uniform probe spacing in WELLS for an already-validated pattern, else None.

    The S-axis sets ONE spacing for all eight probes, so a valid pattern is evenly
    spaced along a single row or a single column. Returns 1 for adjacent wells.
    """
    if len(rcs) < 2:
        return None
    if len({c for _r, c in rcs}) == 1:                 # one column, varying row
        line = sorted(r for r, _c in rcs)
    elif len({r for r, _c in rcs}) == 1:               # one row, varying column
        line = sorted(c for _r, c in rcs)
    else:
        return None
    steps = {b - a for a, b in zip(line, line[1:])}
    return steps.pop() if len(steps) == 1 else None


def well_ix(row, col, rows):
    """Column-major, matching labware.js wellIndex and compile_biomek.py."""
    return (col - 1) * rows + row


class Run:
    def __init__(self, method, deck, wc=None, alp=None):
        self.method, self.deck = method, deck
        self.pos = {p["id"]: p for p in deck["positions"]}
        self.labware = {}      # instance name -> dict
        self.at = {}           # instance name -> deck position id
        self.tip_pos, self.trash = [], [
            p["id"] for p in deck["positions"] if (p.get("alpType") or "").startswith("Trash")]
        self.pod = {"tips": False, "tip_class": None, "cap": None, "load": [0.0] * CHANNELS}
        # Second pod. The supplied 3D model has only the Multichannel head, so a method
        # that drives this one describes an i7 Hybrid / Dual Span-8 the model does not show.
        self.span8 = {"tips": False, "tip_class": None, "cap": None,
                      "load": [0.0] * PROBES, "probes": PROBES}
        self.span8_used = False
        self.events, self.t = [], 0.0
        self.unknowns = set()
        # --- the wider cell: where each labware IS, not just what is in it ---
        self.tipboxes = {}     # deck position -> tip box class, for the viewer
        self.loc = {}          # instance -> ("deck", pid) | ("device", id) | ("gripper", None)
        self.sealed = set()    # instances carrying a heat seal
        self.wc = wc
        self.nest = {k: None for k in (wc or {}).get("devices", {}) if "nest" in wc["devices"][k]}
        self.frame, self.arm = None, None
        if wc and alp:
            try:
                self.frame = WC.Frame(alp, deck)
                self.arm = WC.Arm(wc, self.frame)   # the arm measures in deck mm
            except Exception as exc:              # a malformed grid must not fake a pass
                self.unknowns.add(f"deck-to-model frame could not be built ({exc})")

    # -- helpers ------------------------------------------------------------
    def lw(self, name):
        return self.labware.get(name)

    def well_cap(self, klass):
        if klass in WELL_UL:
            return WELL_UL[klass]
        self.unknowns.add(f"well capacity of labware class {klass!r}")
        return None

    def emit(self, kind, detail, dur, **kw):
        ev = {"index": len(self.events), "kind": kind, "detail": detail,
              "t0": round(self.t, 3), "t1": round(self.t + dur, 3),
              "errors": [], "warnings": []}
        ev.update(kw)
        self.t += dur
        self.events.append(ev)
        return ev

    # -- steps --------------------------------------------------------------
    def setup(self, p, ev):
        items = p.get("deckItems", {})
        loaded = []
        for pid, arr in items.items():
            if pid not in self.pos:
                ev["errors"].append(f"deck position {pid!r} is not on the {self.deck.get('deck')} deck")
            for obj in arr or []:
                klass = (obj.get("class") or "").split("\\")[-1]
                name = (obj.get("properties") or {}).get("name")
                if "tipType" in obj:
                    self.tip_pos.append(pid)
                    self.tipboxes[pid] = klass or str(obj.get("tipType"))
                    alp = (self.pos.get(pid) or {}).get("alpType")
                    if alp != "TipLoad1x1":
                        ev["errors"].append(
                            f"tip box at {pid.upper()} is on {alp!r}; a Multichannel pod can only "
                            f"load tips from a TipLoad1x1 position")
                    loaded.append(pid)
                    continue
                if not name:
                    continue
                amounts = ((obj.get("evalAmounts") or {}).get("values")) or []
                n_wells = WELL_COUNT.get(klass, CHANNELS)
                wells = [float(v) for v in amounts] or [0.0] * n_wells
                if len(wells) != n_wells:
                    # One declared figure for a single-trough reservoir is normal.
                    wells = (wells + [wells[-1]] * n_wells)[:n_wells] if wells else [0.0] * n_wells
                self.labware[name] = {"class": klass, "wells": wells,
                                      "cap": self.well_cap(klass), "pos": pid,
                                      "kind": (SPECS.get(klass) or {}).get("kind", "plate96")}
                self.at[name] = pid
                self.loc[name] = ("deck", pid)
                loaded.append(pid)
        ev["at"] = sorted(set(loaded))
        ev["detail"] = f'deck "{p.get("layout")}" · {len(ev["at"])} positions loaded'

    def load_tips(self, p, ev):
        if self.pod["tips"]:
            ev["errors"].append("Load Tips while the pod already holds tips")
        box = str(p.get("tips", ""))
        tip_class = BOX_TIP.get(box)
        if tip_class is None:
            self.unknowns.add(f"tip class held by box {box!r}")
            ev["warnings"].append(f"unknown tip box {box!r}; tip capacity cannot be verified")
        cap = TIP_UL.get(tip_class) if tip_class else None
        if not self.tip_pos:
            ev["errors"].append("no tip box declared on the deck")
        self.pod.update({"tips": True, "tip_class": tip_class, "cap": cap,
                         "load": [0.0] * CHANNELS})
        ev["tip"] = list(self.tip_pos)
        ev["detail"] = f"{box} from {', '.join(s.upper() for s in self.tip_pos) or '(none)'}"

    def pipettable(self, name, ev, verb):
        """The pod can only work on labware that is on the deck and open."""
        where = self.loc.get(name)
        if where and where[0] != "deck":
            at = where[1] or "the gripper"
            ev["errors"].append(
                f"{verb} {name!r}, but it is not on the deck — it is at {at}")
            return False
        if name in self.sealed:
            ev["errors"].append(
                f"{verb} {name!r} while it is sealed; peel the seal off first")
            return False
        return True

    def draws(self, lw):
        """How many of the 96 channels share one well. 1 for a plate, 96 for a trough."""
        return CHANNELS / max(1, len(lw["wells"]))

    def aspirate(self, p, ev):
        name, vol = p.get("location"), float(p.get("volume", 0))
        lw = self.lw(name)
        if not self.pod["tips"]:
            ev["errors"].append("Aspirate with no tips on the pod")
        if lw is None:
            ev["errors"].append(f"{name!r} is not a labware instance declared in Instrument Setup")
            return
        if not self.pipettable(name, ev, "Aspirate from"):
            return
        cap = self.pod["cap"]
        if cap is None:
            ev["warnings"].append("tip capacity unknown; overfill cannot be verified")
        elif self.pod["load"][0] + vol > cap + 1e-9:
            ev["errors"].append(
                f"tip overfill: {self.pod['load'][0] + vol:.1f} µL requested into a {cap:.0f} µL tip")
        per_well = vol * self.draws(lw)        # a trough feeds all 96 channels
        short = [i for i, v in enumerate(lw["wells"]) if v + 1e-9 < per_well]
        if short:
            ev["errors"].append(
                f"{name}: {len(short)} well(s) hold less than the {per_well:.1f} µL this step draws "
                f"(lowest {min(lw['wells'][i] for i in short):.1f} µL)")
        for i in range(len(lw["wells"])):
            lw["wells"][i] = max(0.0, lw["wells"][i] - per_well)
        for i in range(CHANNELS):
            self.pod["load"][i] += vol
        ev["src"] = [self.at[name]]
        ev["detail"] = f"{vol:g} µL from {name} ({self.at[name].upper()})"

    def dispense(self, p, ev):
        name, vol = p.get("location"), float(p.get("volume", 0))
        lw = self.lw(name)
        if not self.pod["tips"]:
            ev["errors"].append("Dispense with no tips on the pod")
        if lw is None:
            ev["errors"].append(f"{name!r} is not a labware instance declared in Instrument Setup")
            return
        if not self.pipettable(name, ev, "Dispense into"):
            return
        if self.pod["load"][0] + 1e-9 < vol:
            ev["errors"].append(
                f"dispense {vol:g} µL but the tips hold {self.pod['load'][0]:.1f} µL")
        cap = lw["cap"]
        if cap is None:
            ev["warnings"].append(
                f"well capacity of {lw['class']} unknown; overflow cannot be verified")
        else:
            per_well = vol * self.draws(lw)
            over = [i for i, v in enumerate(lw["wells"]) if v + per_well > cap + 1e-9]
            if over:
                ev["errors"].append(
                    f"{name}: {len(over)} well(s) would exceed the {cap:.0f} µL well capacity "
                    f"({max(lw['wells'][i] for i in over) + per_well:.1f} µL)")
        for i in range(len(lw["wells"])):
            lw["wells"][i] += vol * self.draws(lw)
        for i in range(CHANNELS):
            self.pod["load"][i] = max(0.0, self.pod["load"][i] - vol)
        ev["dst"] = [self.at[name]]
        ev["detail"] = f"{vol:g} µL into {name} ({self.at[name].upper()})"

    def mix(self, p, ev):
        name, vol = p.get("location"), float(p.get("volume", 0))
        lw = self.lw(name)
        if not self.pod["tips"]:
            ev["errors"].append("Mix with no tips on the pod")
        if lw is None:
            ev["errors"].append(f"{name!r} is not a labware instance declared in Instrument Setup")
            return
        if not self.pipettable(name, ev, "Mix in"):
            return
        short = [i for i, v in enumerate(lw["wells"]) if v + 1e-9 < vol]
        if short:
            ev["errors"].append(f"{name}: {len(short)} well(s) hold less than the {vol:g} µL mix volume")
        ev["dst"] = [self.at[name]]
        ev["detail"] = f"mix {p.get('mixCount', '1')}× {vol:g} µL at {name} ({self.at[name].upper()})"

    def unload(self, p, ev):
        if not self.pod["tips"]:
            ev["errors"].append("Unload Tips with no tips on the pod")
        if not self.trash:
            ev["errors"].append("no Trash position on the deck; tips have nowhere to go")
        left = self.pod["load"][0]
        if left > 1e-6:
            ev["warnings"].append(f"tips discarded holding {left:.1f} µL")
        self.pod.update({"tips": False, "cap": None, "load": [0.0] * CHANNELS})
        ev["trash"] = list(self.trash)
        ev["detail"] = f"discard to {', '.join(s.upper() for s in self.trash) or '(none)'}"

    # -- the wider cell: transfer arm and the devices it feeds ---------------
    def where_str(self, where):
        if where is None:
            return "(undeclared)"
        kind, val = where
        if kind == "deck":
            return val.upper()
        if kind == "device":
            return (self.wc or {}).get("devices", {}).get(val, {}).get("label", val)
        return "the gripper"

    def reach(self, where, ev, what):
        """Can the arm serve this location? Both sides of the comparison are in
        deck millimetres: deck positions are already in them, and a device's
        nest is converted out of the model's coarser metres first. Measuring in
        the model's own grid instead is what used to put the deck's front row
        90 mm out of reach when it is in fact 68 mm inside it."""
        if self.arm is None or self.frame is None:
            self.unknowns.add("arm reach (no workcell/ALP file supplied)")
            return
        kind, val = where
        if kind == "deck":
            pos = self.pos.get(val)
            if not pos:
                return
            x, y = pos["x"], pos["y"]
        elif kind == "device":
            nest = (self.wc["devices"].get(val) or {}).get("nest")
            if not nest:
                self.unknowns.add(f"plate nest position of device {val!r}")
                return
            x, y = self.frame.model_to_deck(nest[0], nest[1])
        else:
            return
        ok, short, why = self.arm.check(x, y)
        if not ok:
            ev["warnings"].append(
                f"{what} {self.where_str(where)} is out of the arm's reach as modelled: {why}"
                + (f" — short by {short:.0f} mm" if short else ""))
            ev.setdefault("outOfReach", []).append(self.where_str(where))

    def move_labware(self, p, ev):
        name = p.get("labware")
        lw = self.lw(name)
        if lw is None:
            ev["errors"].append(f"{name!r} is not a labware instance declared in Instrument Setup")
            ev["detail"] = "(unknown labware)"
            return
        to = p.get("to") or {}
        if "device" in to:
            dest = ("device", to["device"])
            if to["device"] not in (self.wc or {}).get("devices", {}):
                ev["errors"].append(f"no device {to['device']!r} in this workcell")
                ev["detail"] = "(unknown device)"
                return
            if dest[1] not in self.nest:
                ev["errors"].append(
                    f"device {to['device']!r} has no plate nest declared; nothing can be put on it")
            elif self.nest[dest[1]] not in (None, name):
                ev["errors"].append(
                    f"{self.nest[dest[1]]!r} is already on {to['device']!r}")
        elif "position" in to:
            dest = ("deck", to["position"])
            if dest[1] not in self.pos:
                ev["errors"].append(f"deck position {dest[1]!r} is not on this deck")
                ev["detail"] = "(unknown position)"
                return
            clash = [n for n, w in self.loc.items() if w == dest and n != name]
            if clash:
                ev["errors"].append(f"deck position {dest[1].upper()} already holds {clash[0]!r}")
        else:
            ev["errors"].append("Move Labware needs a destination: {'device': ...} or {'position': ...}")
            ev["detail"] = "(no destination)"
            return

        src = self.loc.get(name)
        if src is None:
            ev["errors"].append(f"{name!r} has no declared location to move from")
            return
        if src == dest:
            ev["warnings"].append(f"{name!r} is already at {self.where_str(dest)}")
        if self.pod["tips"] and self.pod["load"][0] > 1e-6:
            ev["warnings"].append(
                f"the pod still holds {self.pod['load'][0]:.1f} µL while labware is moved")

        # Which mover? Deck-to-deck is the i7's OWN gripper and a native Biomek
        # "Move Labware" step, so the transfer arm's envelope does not apply to it.
        # Anything with an off-deck end is the PF400 on the rail, driven by a workcell
        # scheduler rather than from inside a method file - that one gets reach-checked.
        on_deck = src[0] == "deck" and dest[0] == "deck"
        ev["mover"] = "i7 gripper" if on_deck else "PF400"
        if on_deck:
            if self.span8["tips"] and max(self.span8["load"]) > 1e-6:
                ev["warnings"].append(
                    f"the Span-8 pod still holds up to {max(self.span8['load']):.1f} µL "
                    f"while the gripper moves labware")
        else:
            self.reach(src, ev, "pick from")
            self.reach(dest, ev, "place at")

        if src[0] == "device":
            self.nest[src[1]] = None
        if dest[0] == "device":
            self.nest[dest[1]] = name
        self.loc[name] = dest
        lw["pos"] = dest[1] if dest[0] == "deck" else dest[1]
        if dest[0] == "deck":
            self.at[name] = dest[1]
        ev["arm"] = {"labware": name, "from": list(src), "to": list(dest),
                     "mover": ev["mover"]}
        ev["at"] = [v for k, v in (src, dest) if k == "deck"]
        ev["detail"] = (f"{name}: {self.where_str(src)} → {self.where_str(dest)}"
                        f"  [{ev['mover']}]")

    def device_op(self, p, ev):
        dev = p.get("device")
        op = str(p.get("operation", "")).lower()
        spec = (self.wc or {}).get("devices", {}).get(dev)
        if spec is None:
            ev["errors"].append(f"no device {dev!r} in this workcell")
            ev["detail"] = "(unknown device)"
            return
        name = self.nest.get(dev)
        needs_plate = op in ("seal", "peel", "hold", "incubate", "shake", "read")
        if needs_plate and name is None:
            ev["errors"].append(f"{op or 'operation'} on {dev!r} with no labware in its nest")
        if op == "seal":
            if name in self.sealed:
                ev["errors"].append(f"{name!r} is already sealed")
            elif name:
                self.sealed.add(name)
        elif op == "peel":
            if name and name not in self.sealed:
                ev["errors"].append(f"{name!r} carries no seal to peel")
            else:
                self.sealed.discard(name)
        elif op not in ("hold", "incubate", "shake", "read", ""):
            ev["warnings"].append(f"operation {op!r} is not modelled; treated as a timed hold")
        if "unidentified" in str(spec.get("confidence", "")):
            ev["warnings"].append(
                f"{dev!r} is unidentified in the 3D model — this step is a timed hold only, "
                f"not a simulation of whatever the instrument really is")
            self.unknowns.add(f"what device {dev!r} actually is")
        elif "candidate" in str(spec.get("confidence", "")):
            ev["warnings"].append(
                f"{dev!r} is a '{spec.get('confidence')}' identification from the model, not confirmed")
        ev["device"] = dev
        ev["detail"] = f"{spec.get('label', dev)} — {op or 'operation'}" + (f" ({name})" if name else "")

    def finish(self, p, ev):
        if self.pod["tips"]:
            ev["errors"].append("method ends with tips still on the pod")
        held = [n for n, w in self.loc.items() if w[0] == "gripper"]
        if held:
            ev["errors"].append(f"method ends with {held[0]!r} still in the arm's gripper")
        if self.span8["tips"]:
            ev["errors"].append("method ends with tips still on the Span-8 pod")
        away = {n: self.where_str(w) for n, w in self.loc.items() if w[0] != "deck"}
        if away:
            ev["warnings"].append(
                "method ends with labware off the deck: "
                + ", ".join(f"{n} at {w}" for n, w in sorted(away.items())))
        ev["detail"] = "park pod, clear deck"

    # -- Span-8 pod ---------------------------------------------------------
    def geom(self, lw, ev, verb):
        """Row/column geometry for a labware class, or None when unknown."""
        spec = SPECS.get(lw["class"]) or {}
        rows, cols = spec.get("rows"), spec.get("cols")
        if not rows or not cols:
            if (spec.get("kind") or lw.get("kind")) == "reservoir":
                return None            # a trough has no row/column grid; handled by caller
            self.unknowns.add(f"row/column geometry of labware class {lw['class']!r}")
            ev["warnings"].append(
                f"{verb}: row/column geometry of {lw['class']} is unknown, so the probe "
                f"pattern cannot be checked")
            return None
        return rows, cols

    def span8_targets(self, p, lw, ev, verb):
        """Resolve and check the probe pattern. Returns a list of well indices, or None."""
        raw = p.get("wells")
        if raw is None:
            raw = p.get("selectionInfo", {}).get("values") if isinstance(
                p.get("selectionInfo"), dict) else None
        if isinstance(raw, str):
            raw = [w.strip() for w in raw.split(",") if w.strip()]
        if not isinstance(raw, list) or not raw:
            ev["errors"].append(f"{verb} names no wells; a Span-8 step needs a 'wells' list")
            return None
        wells = [str(w).strip().upper() for w in raw if str(w).strip()]
        if len(wells) > PROBES:
            ev["errors"].append(
                f"{verb} names {len(wells)} wells, more than the {PROBES} probes the Span-8 pod has")
            return None
        if len(wells) > self.span8["probes"]:
            ev["errors"].append(
                f"{verb} names {len(wells)} wells but only {self.span8['probes']} probe(s) "
                f"carry tips")
            return None

        if lw["wells"] == 1:               # single trough: every probe sits over the one well
            return [0] * len(wells)

        grid = self.geom(lw, ev, verb)
        if grid is None:
            return [0] * len(wells)        # cannot verify; the caller still tracks volume
        rows, cols = grid
        out, rcs = [], []
        for w in wells:
            rc = well_rc(w, rows, cols)
            if rc is None:
                ev["errors"].append(
                    f"{verb}: {w!r} is not a well on {lw['class']} ({rows} rows x {cols} columns)")
                return None
            rcs.append(rc)
            out.append(well_ix(rc[0], rc[1], rows))

        # The S-axis gives one uniform spacing, so the targets must be evenly spaced.
        if len(rcs) > 2:
            same_col = len({c for _r, c in rcs}) == 1
            same_row = len({r for r, _c in rcs}) == 1
            if same_col:
                steps = {b - a for a, b in zip(sorted(r for r, _c in rcs),
                                               sorted(r for r, _c in rcs)[1:])}
            elif same_row:
                steps = {b - a for a, b in zip(sorted(c for _r, c in rcs),
                                               sorted(c for _r, c in rcs)[1:])}
            else:
                ev["errors"].append(
                    f"{verb}: the probes are spread across both rows and columns "
                    f"({', '.join(wells)}); the Span-8 pod is a single arm and reaches one "
                    f"row or one column at a time")
                return None
            if len(steps) > 1:
                ev["errors"].append(
                    f"{verb}: wells {', '.join(wells)} are not evenly spaced (gaps of "
                    f"{sorted(steps)} wells); the Span-8 S-axis sets ONE uniform probe spacing")
                return None
        return out

    def span8_volume(self, p, ev, verb):
        vol = float(p.get("volume", 0) or 0)
        if vol <= 0:
            ev["errors"].append(f"{verb} has no volume")
            return None
        if vol < SPAN8_MIN_UL or vol > SPAN8_MAX_UL:
            ev["errors"].append(
                f"{verb}: {vol:g} uL is outside the i7 Span-8 range "
                f"{SPAN8_MIN_UL:g}-{SPAN8_MAX_UL:g} uL")
            return None
        return vol

    def span8_load(self, p, ev):
        self.span8_used = True
        if self.span8["tips"]:
            ev["errors"].append("Span-8 Load Tips while the pod already holds tips")
        box = str(p.get("tips", ""))
        tip_class = BOX_TIP.get(box)
        if tip_class is None:
            self.unknowns.add(f"tip class held by box {box!r}")
            ev["warnings"].append(f"unknown tip box {box!r}; tip capacity cannot be verified")
        cap = TIP_UL.get(tip_class) if tip_class else None
        if not self.tip_pos:
            ev["errors"].append("no tip box declared on the deck")
        try:
            probes = int(p.get("probes", PROBES) or PROBES)
        except (TypeError, ValueError):
            probes = PROBES
        if not 1 <= probes <= PROBES:
            ev["errors"].append(f"Span-8 pod has {PROBES} probes; {probes} requested")
            probes = max(1, min(PROBES, probes))
        self.span8.update({"tips": True, "tip_class": tip_class, "cap": cap,
                           "load": [0.0] * PROBES, "probes": probes})
        ev["src"] = list(self.tip_pos[:1])
        ev["detail"] = f"{box} on {probes} probe(s)"
        ev["span8"] = {"op": "load", "position": (self.tip_pos or [None])[0],
                       "probes": probes, "wells": [], "indices": []}

    def span8_unload(self, p, ev):
        self.span8_used = True
        if not self.span8["tips"]:
            ev["errors"].append("Span-8 Unload Tips with no tips on the pod")
        left = max(self.span8["load"][: self.span8["probes"]] or [0.0])
        if left > 1e-9:
            ev["warnings"].append(f"unloading Span-8 tips still holding up to {left:.1f} uL")
        if not self.trash:
            ev["errors"].append("no Trash position on this deck to discard tips to")
        self.span8.update({"tips": False, "tip_class": None, "cap": None,
                           "load": [0.0] * PROBES})
        ev["dst"] = list(self.trash[:1])
        ev["detail"] = "discard to " + (self.trash[0].upper() if self.trash else "?")
        ev["span8"] = {"op": "unload", "position": (self.trash or [None])[0],
                       "wells": [], "indices": []}

    def span8_pipette(self, p, ev, op):
        """op is 'aspirate', 'dispense' or 'mix'. Per-probe, per-well - no 96x stamping."""
        self.span8_used = True
        verb = f"Span-8 {op.capitalize()}"
        name = p.get("location")
        lw = self.lw(name)
        if not self.span8["tips"]:
            ev["errors"].append(f"{verb} with no tips on the Span-8 pod")
        if lw is None:
            ev["errors"].append(f"{name!r} is not a labware instance declared in Instrument Setup")
            return
        if not self.pipettable(name, ev, f"{verb} at"):
            return
        vol = self.span8_volume(p, ev, verb)
        targets = self.span8_targets(p, lw, ev, verb)
        if vol is None or targets is None:
            return
        cap = self.span8["cap"]
        if cap is None:
            ev["warnings"].append("Span-8 tip capacity unknown; overfill cannot be verified")

        if op in ("aspirate", "mix"):
            if cap is not None and vol > cap + 1e-9:
                ev["errors"].append(
                    f"tip overfill: {vol:.1f} uL requested into a {cap:.0f} uL Span-8 tip")
            short = [i for i in targets if lw["wells"][i] + 1e-9 < vol]
            if short:
                ev["errors"].append(
                    f"{name}: {len(short)} target well(s) hold less than the {vol:g} uL each "
                    f"probe draws (lowest {min(lw['wells'][i] for i in short):.1f} uL)")
        if op == "dispense":
            held = [self.span8["load"][i] for i in range(len(targets))]
            if held and min(held) + 1e-9 < vol:
                ev["errors"].append(
                    f"dispense {vol:g} uL but a probe holds only {min(held):.1f} uL")
            wcap = lw["cap"]
            if wcap is None:
                ev["warnings"].append(
                    f"well capacity of {lw['class']} unknown; overflow cannot be verified")
            else:
                over = [i for i in targets if lw["wells"][i] + vol > wcap + 1e-9]
                if over:
                    ev["errors"].append(
                        f"{name}: {len(over)} target well(s) would exceed the "
                        f"{wcap:g} uL well capacity")

        # Apply. One probe per target well, so volumes move 1:1 - the whole point of Span-8.
        if op == "aspirate":
            for probe, i in enumerate(targets):
                lw["wells"][i] = max(0.0, lw["wells"][i] - vol)
                self.span8["load"][probe] += vol
        elif op == "dispense":
            for probe, i in enumerate(targets):
                lw["wells"][i] += vol
                self.span8["load"][probe] = max(0.0, self.span8["load"][probe] - vol)
        # mix returns what it takes, so well volumes are unchanged

        # Hand the resolved pattern to whoever reads the trace. The viewer needs
        # well-level detail: a Span-8 step touches named wells, not a whole plate.
        spec = SPECS.get(lw["class"]) or {}
        rows, cols = spec.get("rows"), spec.get("cols")
        rcs = [well_rc(w, rows, cols) for w in
               ([str(x).strip().upper() for x in (p.get("wells") or [])]
                if rows and cols else [])]
        ev["span8"] = {
            "op": op,
            "labware": name,
            "labware_class": lw["class"],
            "position": self.at.get(name),
            "wells": [str(w).strip().upper() for w in (p.get("wells") or [])],
            "indices": list(targets),
            "rows": rows, "cols": cols,
            # One uniform S-axis spacing, in WELLS, or None when we cannot tell.
            "pitch_wells": span8_pitch([rc for rc in rcs if rc]),
            "volume_ul": vol,
        }

        cycles = int(p.get("mixCount", 1) or 1) if op == "mix" else 1
        where = self.at.get(name, "?").upper()
        shown = p.get("wells") or []
        label = ", ".join(str(w) for w in shown[:4]) + ("..." if len(shown) > 4 else "")
        ev["src" if op == "aspirate" else "dst"] = [self.at[name]]
        ev["detail"] = (f"{vol:g} uL x {len(targets)} probe(s) at {name} ({where}) {label}"
                        if op != "mix" else
                        f"mix {cycles}x {vol:g} uL on {len(targets)} probe(s) at {name} ({where})")

    def span8_aspirate(self, p, ev):
        self.span8_pipette(p, ev, "aspirate")

    def span8_dispense(self, p, ev):
        self.span8_pipette(p, ev, "dispense")

    def span8_mix(self, p, ev):
        self.span8_pipette(p, ev, "mix")

    # -- driver -------------------------------------------------------------
    def go(self):
        handlers = {
            "instrument setup": self.setup, "multichannel load tips": self.load_tips,
            "multichannel aspirate": self.aspirate, "multichannel dispense": self.dispense,
            "multichannel mix": self.mix, "multichannel unload tips": self.unload,
            "finish": self.finish,
            "move labware": self.move_labware, "device operation": self.device_op,
            "span8 load tips": self.span8_load, "span8 aspirate": self.span8_aspirate,
            "span8 dispense": self.span8_dispense, "span8 mix": self.span8_mix,
            "span8 unload tips": self.span8_unload,
        }
        for s in self.method.get("steps", []):
            k = str(s.get("stepType", "")).lower()
            p = s.get("parameters") or {}
            dur = STEP_SECONDS.get(k, 1.2)
            if k == "device operation":
                dur = float(p.get("seconds", dur))
            ev = self.emit(s.get("stepType"), "", dur)
            if k == "start":
                ev["detail"] = "method begins"
            elif k in handlers:
                handlers[k](p, ev)
            else:
                ev["warnings"].append(f"step {s.get('stepType')!r} not modelled by this simulator")
                ev["detail"] = "(not modelled)"
            ev["state"] = {
                "tips": self.pod["tips"],
                "tipLoad": round(self.pod["load"][0], 1),
                "labware": {n: {"pos": d["pos"], "min": round(min(d["wells"]), 1),
                                "max": round(max(d["wells"]), 1),
                                "class": d["class"], "kind": d.get("kind"),
                                "at": list(self.loc.get(n, ("deck", d["pos"]))),
                                "sealed": n in self.sealed,
                                "wells": [round(v, 1) for v in d["wells"]]}
                            for n, d in self.labware.items()},
                "nests": {k: v for k, v in self.nest.items()},
                "tipBoxes": dict(self.tipboxes),
                "span8": ({"tips": self.span8["tips"],
                           "probes": self.span8["probes"],
                           "cap": self.span8["cap"],
                           "tipClass": self.span8["tip_class"],
                           "load": [round(v, 1) for v in
                                    self.span8["load"][: self.span8["probes"]]]}
                          if self.span8_used else None),
            }
        n_err = sum(len(e["errors"]) for e in self.events)
        n_warn = sum(len(e["warnings"]) for e in self.events)
        status = "fail" if n_err else ("cannot verify" if self.unknowns else "pass")
        return {
            "method": self.method.get("description", ""),
            "deck": self.deck.get("deck"),
            "workcell": (self.wc or {}).get("workcell"),
            "devices": {k: {"label": v.get("label"), "confidence": v.get("confidence")}
                        for k, v in (self.wc or {}).get("devices", {}).items()},
            "duration": round(self.t, 3),
            "status": status,
            "errors": n_err, "warnings": n_warn,
            "unknowns": sorted(self.unknowns),
            "steps": self.events,
        }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("method"); ap.add_argument("deck")
    ap.add_argument("-o", "--out", default=None)
    ap.add_argument("--workcell", default=None, help="workcell JSON (default: the NUS cell)")
    ap.add_argument("--alps", default=None, help="ALP positions JSON, for the deck->model frame")
    a = ap.parse_args()
    try:
        wc = WC.workcell(a.workcell)
        alp = WC._load("alp_positions.json", a.alps)
    except Exception as exc:
        print(f"note: no workcell loaded ({exc}); arm and device steps cannot be checked")
        wc = alp = None
    trace = Run(json.load(open(a.method, encoding="utf-8")),
                json.load(open(a.deck, encoding="utf-8")), wc, alp).go()
    if a.out:
        json.dump(trace, open(a.out, "w", encoding="utf-8"), indent=1)
    print(f"status: {trace['status'].upper()}   duration {trace['duration']}s   "
          f"{trace['errors']} error(s), {trace['warnings']} warning(s)")
    for e in trace["steps"]:
        flag = "FAIL" if e["errors"] else ("warn" if e["warnings"] else "ok  ")
        print(f"  [{flag}] {e['index']} {e['kind']:<26} {e['detail']}")
        for m in e["errors"]:   print(f"          ERROR  {m}")
        for m in e["warnings"]: print(f"          warn   {m}")
    if trace["unknowns"]:
        print("\ncannot verify:")
        for u in trace["unknowns"]:
            print("  -", u)
    if a.out:
        print(f"\nwrote {a.out}")
    sys.exit(1 if trace["errors"] else 0)


if __name__ == "__main__":
    main()
