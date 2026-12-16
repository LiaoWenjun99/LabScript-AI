#!/usr/bin/env python3
"""Shared facts about the NUS cell: labware specs, device nests, and arm reach.

Kept apart from the simulator so the viewer, the validator and the simulator all
read the same numbers. Everything here is declared data; nothing is inferred at
runtime, and a missing entry is reported rather than guessed.
"""
import json, math, os

HERE = os.path.dirname(os.path.abspath(__file__))
VIEWER = os.path.join(os.path.dirname(HERE), "biomek-viewer")


def _load(name, override=None):
    path = override or os.path.join(VIEWER, name)
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def labware_specs(path=None):
    return {k: v for k, v in _load("labware_specs.json", path).items()
            if not k.startswith("_")}


def workcell(path=None):
    return _load("workcell_nus.json", path)


class Frame:
    """Maps deck coordinates (mm, from the Beckman layout) to the model's own
    metres, using the same anchor the viewer uses: the model's 4th ALP column
    sits on P1, with a per-axis scale. Needed because the arm, the devices and
    the deck are measured in different places."""

    def __init__(self, alp, deck):
        cols, rows = alp["grid"]["column_x"], alp["grid"]["row_y"]
        ps = [p for p in deck["positions"] if p["id"].startswith("p") and p["id"][1:].isdigit()]
        pxs = sorted({round(p["x"], 2) for p in ps})
        pys = sorted({round(p["y"], 2) for p in ps})
        self.sx = (pxs[1] - pxs[0]) / ((cols[1] - cols[0]) * 1000)
        self.sz = (pys[1] - pys[0]) / ((rows[1] - rows[0]) * 1000)
        self.px = pxs[0] - cols[3] * 1000 * self.sx
        self.pz = pys[-1] + rows[0] * 1000 * self.sz

    def deck_to_model(self, x_mm, y_mm):
        """Deck (x, y) in mm -> model (x, y) in metres."""
        return ((x_mm - self.px) / (1000 * self.sx),
                (self.pz - y_mm) / (1000 * self.sz))

    def model_to_deck(self, x_m, y_m):
        """Model (x, y) in metres -> deck (x, y) in mm. The inverse of
        deck_to_model, and the direction a reach test needs: see Arm."""
        return (x_m * 1000 * self.sx + self.px,
                self.pz - y_m * 1000 * self.sz)


class Arm:
    """PF400 reach, computed in DECK MILLIMETRES.

    Both sides of a reach test have to be in the same units, and of the two
    candidate frames only one is real. Brooks publishes 579 mm of reach; the
    deck's positions are 145.8 x 104.14 mm apart; a plate is 127.76 mm wide.
    The .blend's own grid is 168 x 126 mm -- 13 to 17 percent coarser -- so a
    distance measured there and compared against 579 mm is not a reach test,
    it is a unit mismatch, and it was overstating every gap by about a fifth.
    Deck millimetres are therefore the common frame; the model's metres are
    converted on the way in, which is what Frame.model_to_deck is for.

    The rail runs along deck x only, so the gap in y is the binding
    constraint: the shoulder's y never changes, whatever the carriage does.
    The x gap, by contrast, costs the arm nothing -- the carriage closes it --
    so it is only a question of whether the rail's travel covers the stand-off
    the geometry asks for.

    calibration.rail_shift_y_m is deliberately NOT read here. The workcell
    file states that it applies to the viewer's rendering of the arm and never
    to deck coordinates, and it is 0.0 in any case; a reach check that quietly
    helped itself to a rendering fudge would be worthless.
    """

    def __init__(self, wc, frame):
        a, cal = wc["arm"], wc.get("calibration", {})
        meas = cal.get("measured", {})
        self.frame = frame
        # Reach: the probed figure if the rig has been measured, else the
        # declared reference. They agree to 0.1 mm, but say which was used.
        if "arm_max_planar_mm" in meas:
            self.rmax, self.reach_source = meas["arm_max_planar_mm"], "probed from the rig"
        else:
            self.rmax, self.reach_source = a["planar_reach_m"]["max"] * 1000, "declared"
        self.rmin = a["planar_reach_m"]["min"] * 1000
        # Shoulder y. The probed value wins over the declared one: arm.shoulder
        # is flagged in the workcell file as reference rather than truth, and it
        # does sit ~50 mm away from where the rig's own j2_shoulder frame is.
        if "shoulder_deck_mm" in meas:
            self.shoulder_y = meas["shoulder_deck_mm"][1]
            self.shoulder_source = "probed from the rig"
        else:
            self.shoulder_y = frame.model_to_deck(0.0, a["shoulder"][1])[1]
            self.shoulder_source = "declared, converted from model metres"
        # Carriage travel, as deck millimetres.
        self.x_min = frame.model_to_deck(a["rail"]["root_x_min"], 0.0)[0]
        self.x_max = frame.model_to_deck(a["rail"]["root_x_max"], 0.0)[0]
        # ...and then the stretch of it the COLUMN can use, which is shorter.
        # The column is about a metre tall and travels with the carriage, so the
        # rail is only usable where the column has somewhere to be. In this cell
        # the shelving tower and its instruments stand on the rail's own line, so
        # the carriage has to stop short of them and the arm spends reach on the
        # rest. The viewer measures this window off the scenery at load
        # (railClearance in pf400.js); it is recorded in the workcell file so the
        # two agree, and absent it the full travel is assumed.
        clear = meas.get("carriage_clear_deck_x_mm")
        self.clear_source = "no clearance recorded; assuming the whole rail"
        if clear:
            lo = self.x_min if clear[0] is None else max(self.x_min, clear[0])
            hi = self.x_max if clear[1] is None else min(self.x_max, clear[1])
            if lo < hi:
                self.x_min, self.x_max = lo, hi
                self.clear_source = "measured off the scenery in the viewer"

    def check(self, x, y):
        """Can the arm put its gripper at deck (x, y), in mm?
        Returns (ok, shortfall_mm, why)."""
        dy = abs(y - self.shoulder_y)
        if dy > self.rmax:
            return False, dy - self.rmax, (
                f"{dy:.0f} mm from the rail in y, against a {self.rmax:.0f} mm arm; "
                f"the rail only travels in x, so no carriage position helps")
        span = math.sqrt(self.rmax ** 2 - dy ** 2)
        lo, hi = x - span, x + span
        if hi < self.x_min or lo > self.x_max:
            return False, 0.0, (
                f"deck x = {x:.0f} mm wants the carriage between {lo:.0f} and {hi:.0f} mm, "
                f"outside the {self.x_min:.0f}..{self.x_max:.0f} mm the carriage can use "
                f"({self.clear_source})")
        if dy < self.rmin:
            # Too square-on to fold the elbow; the carriage has to stand off in x.
            off = math.sqrt(self.rmin ** 2 - dy ** 2)
            if not (x - off >= self.x_min or x + off <= self.x_max):
                return False, 0.0, (
                    f"inside the arm's {self.rmin:.0f} mm minimum reach, and the rail cannot "
                    f"stand off the {off:.0f} mm in x that would clear it")
        return True, 0.0, ""


def device_nests(wc):
    return {k: v["nest"] for k, v in wc["devices"].items() if "nest" in v}
