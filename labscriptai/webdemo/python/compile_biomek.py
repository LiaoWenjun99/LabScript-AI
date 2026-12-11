#!/usr/bin/env python3
"""Plan IR -> Biomek Method JSON (Beckman Coulter i-Series, Multichannel pod). stdin JSON -> stdout JSON.

Sibling of compile_hamilton.py and compile_fluent.py: same stdin-JSON -> stdout-JSON
contract and the same {ok, stage, error, hint} failure envelope.

SCOPE AND HONEST LIMITS
  * Target is the i-Series Multichannel (MC96) pod on the "Multichannel" deck layout.
    The MC96 is a 96-tip head: it addresses the plate as a whole, or as a tip pattern
    over whole columns. Plan IR addresses individual wells. Those two models do not
    line up, so every narrowing of the selection is reported as a warning rather than
    silently accepted - see _selection().
  * For genuinely per-well work the right Biomek target is the Span-8 pod, which is
    NOT emitted here. A Span-8 path needs its own step types and its own simulator
    support; this compiler refuses rather than pretend the MC96 can do it.
  * Deck position names come from the deckLayouts sample in becls/biomek-software-web-api,
    which labels itself "Illustrative, not a literal export." Confirm against the
    instrument's own layout before running anything.
  * Labware classes and capacities below are typical values for the class, not figures
    from a vendor drawing. They drive the capacity errors, so correct them against the
    real consumables before trusting a capacity result.
"""

from __future__ import annotations

import json
import re
import sys
import traceback
from typing import Any

PLAN_SCHEMA_ID = "bpl.plan_ir.lh.v0"
LH = frozenset({"ASPIRATE", "DISPENSE", "MIX", "PICK_TIPS", "DROP_TIPS", "WAIT"})

ROWS = 8
COLS = 12
CHANNELS = ROWS * COLS

# "Multichannel" deck, Biomek i7. Ids keep the sample export's casing.
PLATE_POSITIONS: tuple[str, ...] = tuple(f"p{i}" for i in range(1, 31))
TIP_POSITIONS: tuple[str, ...] = ("tL1", "tL2", "tL3", "tL4", "tL5")
TRASH_POSITION = "tR1"
WASH_POSITION = "wS1"
ALL_POSITIONS: tuple[str, ...] = PLATE_POSITIONS + TIP_POSITIONS + (TRASH_POSITION, WASH_POSITION)
_POS_BY_NAME = {pid.upper(): pid for pid in ALL_POSITIONS}

# Plan IR resource.type -> (Biomek labware class, well count, typical well volume uL)
LABWARE = {
    "plate": ("BCFlat96", CHANNELS, 360.0),
    "tiprack": ("BC230", CHANNELS, None),
    "reservoir": ("BCRes300", 1, 300_000.0),
}
TIP_CAPACITY_UL = {"BC230": 230.0}
WELL_RE = re.compile(r"^([A-Ha-h])([0-9]{1,2})$")


class CompileError(Exception):
    def __init__(self, stage: str, error: str, hint: str) -> None:
        super().__init__(error)
        self.stage, self.error, self.hint = stage, error, hint


def fail(stage: str, error: str, hint: str) -> dict[str, Any]:
    return {"ok": False, "stage": stage, "error": error, "hint": hint}


def prim(raw: Any) -> str:
    return str(raw or "").strip().upper().replace("-", "_")


def parse_locs(value: Any, *, field: str, n: int) -> list[tuple[str, str]]:
    """plate:A1, "plate:A1,plate:B1", or a list of either -> [(resource, WELL)]."""
    if value is None:
        return []
    if isinstance(value, (list, tuple)):
        out: list[tuple[str, str]] = []
        for item in value:
            out.extend(parse_locs(item, field=field, n=n))
        return out
    out = []
    for part in [p.strip() for p in str(value).split(",") if p.strip()]:
        bits = part.split(":", 1)
        if len(bits) != 2 or not bits[0].strip() or not bits[1].strip():
            raise CompileError(
                "mapping",
                f"Step {n} {field} {part!r} must look like plate:A1.",
                "Use resource_id:WELL (example: plate:A1).",
            )
        out.append((bits[0].strip(), bits[1].strip().upper()))
    return out


def well_rc(well: str, *, n: int, field: str) -> tuple[int, int]:
    """A1 -> (row 0-7, column 1-12)."""
    match = WELL_RE.match(well.strip())
    if not match:
        raise CompileError(
            "mapping",
            f"Step {n} {field} well {well!r} is not an A1-H12 well.",
            "The MC96 pod works on SBS 96-well geometry; use rows A-H and columns 1-12.",
        )
    row = ord(match.group(1).upper()) - ord("A")
    col = int(match.group(2))
    if not 1 <= col <= COLS:
        raise CompileError(
            "mapping",
            f"Step {n} {field} well {well!r} is outside columns 1-{COLS}.",
            "A 96-well plate has columns 1-12.",
        )
    return row, col


def well_index(row: int, col: int) -> int:
    """Column-major, matching the viewer's wellIndex: c * rows + r."""
    return (col - 1) * ROWS + row


def fmt(number: float) -> float | int:
    return int(number) if float(number) == int(number) else float(number)


class BiomekCompiler:
    def __init__(self, plan: dict[str, Any], pod: str = "mc96") -> None:
        self.plan = plan
        if pod != "mc96":
            raise CompileError(
                "mapping",
                f"Pod {pod!r} is not implemented.",
                "Only --pod mc96 (Multichannel) is emitted. Span-8 needs its own step "
                "types and simulator support; it is deliberately not faked here.",
            )
        self.pod = pod
        self.warnings: list[str] = []
        self.resources: dict[str, dict[str, Any]] = {}
        self.tipracks: dict[str, dict[str, Any]] = {}
        self.command_count = 0
        self.tips_on = False
        self.tip_class: str | None = None

    # -- entry ---------------------------------------------------------------

    def compile(self) -> dict[str, Any]:
        self._parse_resources()
        steps = self.plan.get("steps")
        if not isinstance(steps, list) or not steps:
            raise CompileError(
                "mapping",
                "Plan has no steps - nothing to compile.",
                "Add at least PICK_TIPS -> ASPIRATE -> DISPENSE -> DROP_TIPS.",
            )
        body: list[dict[str, Any]] = []
        for i, raw in enumerate(steps, start=1):
            if not isinstance(raw, dict):
                raise CompileError(
                    "mapping",
                    f"Step {i} must be an object.",
                    "Each steps[] entry needs primitive_type and the fields for that primitive.",
                )
            p = prim(raw.get("primitive_type") or raw.get("type"))
            if p not in LH:
                raise CompileError(
                    "mapping",
                    f"Step {i} has unknown primitive_type {p or '(missing)'!r}.",
                    f"LH subset is {', '.join(sorted(LH))}.",
                )
            body.extend(self._step(i, p, raw))
        method = self._render(body)
        return {
            "ok": True,
            "method_json": json.dumps(method, indent=1, ensure_ascii=False),
            "command_count": self.command_count,
            "warnings": self.warnings,
        }

    # -- resources -----------------------------------------------------------

    def _parse_resources(self) -> None:
        raw_list = self.plan.get("resources")
        if not isinstance(raw_list, list) or not raw_list:
            raise CompileError(
                "mapping",
                "Plan has no resources.",
                "Add a tiprack plus a plate or reservoir in resources[].",
            )
        free_plates = list(PLATE_POSITIONS)
        free_tips = list(TIP_POSITIONS)
        taken: dict[str, str] = {}
        for item in raw_list:
            if not isinstance(item, dict):
                raise CompileError(
                    "mapping",
                    "Each resource must be an object with id and type.",
                    'Example: {"id": "plate", "type": "plate", "slot": "P5"}.',
                )
            rid = str(item.get("id") or "").strip()
            if not rid:
                raise CompileError(
                    "mapping",
                    "A resource is missing id.",
                    "Give every resource a stable id (the left side of plate:A1).",
                )
            if rid in self.resources:
                raise CompileError(
                    "mapping",
                    f"Resource id {rid!r} appears twice.",
                    "Resource ids must be unique.",
                )
            rtype = str(item.get("type") or "").strip().lower()
            spec = LABWARE.get(rtype)
            if spec is None:
                self.warnings.append(
                    f"Resource {rid!r} has unknown type {rtype!r}; mapped to BCFlat96 (conservative)."
                )
                rtype, spec = "plate", LABWARE["plate"]
            klass, wells, well_ul = spec
            pool = free_tips if rtype == "tiprack" else free_plates
            pid = self._position(rid, item.get("slot"), rtype, pool, taken)
            taken[pid] = rid
            if pid in pool:
                pool.remove(pid)
            cap = item.get("max_volume_ul")
            if cap is not None:
                try:
                    well_ul = float(cap)
                except (TypeError, ValueError) as exc:
                    raise CompileError(
                        "mapping",
                        f"Resource {rid!r} max_volume_ul must be a number.",
                        'Example: "max_volume_ul": 360.',
                    ) from exc
            rec = {
                "id": rid,
                "type": rtype,
                "class": klass,
                "wells": wells,
                "well_ul": well_ul,
                "position": pid,
            }
            self.resources[rid] = rec
            if rtype == "tiprack":
                self.tipracks[rid] = rec

    def _position(
        self,
        rid: str,
        slot: Any,
        rtype: str,
        pool: list[str],
        taken: dict[str, str],
    ) -> str:
        """Honour an explicit Biomek position name; otherwise assign the next free one."""
        text = str(slot or "").strip()
        if text:
            pid = _POS_BY_NAME.get(text.upper())
            if pid is not None:
                if pid in taken:
                    raise CompileError(
                        "mapping",
                        f"Resource {rid!r} and {taken[pid]!r} both ask for deck position "
                        f"{pid.upper()}.",
                        "Give each resource its own position, or drop slot and let the "
                        "compiler assign one.",
                    )
                if rtype == "tiprack" and pid not in TIP_POSITIONS:
                    raise CompileError(
                        "mapping",
                        f"Tip box {rid!r} is placed at {pid.upper()}, which is not a "
                        f"TipLoad1x1 position.",
                        "A Multichannel pod loads tips only from "
                        + ", ".join(p.upper() for p in TIP_POSITIONS)
                        + ".",
                    )
                if rtype != "tiprack" and pid not in PLATE_POSITIONS:
                    raise CompileError(
                        "mapping",
                        f"Resource {rid!r} is placed at {pid.upper()}, which is not a "
                        f"plate position.",
                        "Use P1-P30 for plates and reservoirs.",
                    )
                return pid
        if not pool:
            kind = "tip-load" if rtype == "tiprack" else "plate"
            raise CompileError(
                "mapping",
                f"The Multichannel deck has no free {kind} position left for {rid!r}.",
                f"This deck has {len(TIP_POSITIONS)} tip-load and "
                f"{len(PLATE_POSITIONS)} plate positions.",
            )
        pid = pool[0]
        if text:
            self.warnings.append(
                f"Resource {rid!r} slot {text!r} is not a Biomek position name; "
                f"assigned {pid.upper()}."
            )
        return pid

    def _need(self, rid: str, n: int, action: str) -> dict[str, Any]:
        rec = self.resources.get(rid)
        if rec is None:
            raise CompileError(
                "mapping",
                f"Step {n} {action} '{rid}', which is not in resources.",
                f"Add a resource with id '{rid}', or point the step at a declared plate.",
            )
        return rec

    # -- steps ---------------------------------------------------------------

    def _step(self, n: int, p: str, raw: dict[str, Any]) -> list[dict[str, Any]]:
        if p == "PICK_TIPS":
            return self._pick(n, raw)
        if p == "DROP_TIPS":
            if not self.tips_on:
                self.warnings.append(f"Step {n} DROP_TIPS with no tips on the pod.")
            if raw.get("to_waste") is False:
                self.warnings.append(
                    f"Step {n} DROP_TIPS to_waste=false; the method still unloads to "
                    f"{TRASH_POSITION.upper()} - the MC96 pod has no tip-return step."
                )
            self.tips_on = False
            self.command_count += 1
            return [{"stepType": "Multichannel Unload Tips", "parameters": {"pod": "Pod1"}}]
        if p == "WAIT":
            seconds = self._seconds(n, raw)
            self.command_count += 1
            return [
                {
                    "stepType": "Pause",
                    "parameters": {
                        "pauseType": "Timed",
                        "seconds": fmt(seconds),
                        "message": f"Plan IR WAIT {fmt(seconds)} s",
                    },
                }
            ]
        return self._pipette(n, p, raw)

    def _seconds(self, n: int, raw: dict[str, Any]) -> float:
        if raw.get("duration_s") is None:
            raise CompileError(
                "mapping", f"Step {n} WAIT needs duration_s.", 'Example: "duration_s": 2.'
            )
        try:
            seconds = float(raw["duration_s"])
        except (TypeError, ValueError) as exc:
            raise CompileError(
                "mapping",
                f"Step {n} duration_s must be a number.",
                'Example: "duration_s": 2.',
            ) from exc
        if seconds < 0:
            raise CompileError(
                "mapping",
                f"Step {n} duration_s must be >= 0.",
                "Use a non-negative wait in seconds.",
            )
        return seconds

    def _volume(self, raw: dict[str, Any], n: int, p: str) -> float:
        if raw.get("volume_ul") is None:
            raise CompileError(
                "mapping",
                f"Step {n} {p} needs volume_ul.",
                "Set volume_ul to a number greater than 0.",
            )
        try:
            volume = float(raw["volume_ul"])
        except (TypeError, ValueError) as exc:
            raise CompileError(
                "mapping",
                f"Step {n} volume_ul must be a number.",
                'Example: "volume_ul": 50.',
            ) from exc
        if volume <= 0:
            raise CompileError(
                "mapping",
                f"Step {n} volume_ul must be > 0.",
                "Use a positive microlitre volume.",
            )
        return volume

    def _pick(self, n: int, raw: dict[str, Any]) -> list[dict[str, Any]]:
        if self.tips_on:
            raise CompileError(
                "mapping",
                f"Step {n} PICK_TIPS while the pod already holds tips.",
                "Add a DROP_TIPS before picking up again; the MC96 pod holds one set at a time.",
            )
        rid = str(raw.get("tip_rack") or "").strip()
        if rid:
            rack = self.tipracks.get(rid) or self.resources.get(rid)
            if rack is None:
                raise CompileError(
                    "mapping",
                    f"Step {n} PICK_TIPS tip_rack '{rid}' is not in resources.",
                    "Point tip_rack at a declared tiprack id.",
                )
            if rack["type"] != "tiprack":
                raise CompileError(
                    "mapping",
                    f"Step {n} PICK_TIPS tip_rack '{rid}' is type {rack['type']!r}, not tiprack.",
                    "Use the tiprack resource id.",
                )
        elif len(self.tipracks) == 1:
            rid = next(iter(self.tipracks))
            rack = self.tipracks[rid]
        elif not self.tipracks:
            raise CompileError(
                "mapping",
                f"Step {n} PICK_TIPS needs a tiprack resource.",
                'Add {"id": "tips", "type": "tiprack", "slot": "TL1"}.',
            )
        else:
            raise CompileError(
                "mapping",
                f"Step {n} PICK_TIPS does not say which tip_rack to use.",
                "Set tip_rack to one of: " + ", ".join(sorted(self.tipracks)) + ".",
            )
        positions = raw.get("tip_positions") or ()
        if isinstance(positions, str):
            positions = [positions]
        elif not isinstance(positions, (list, tuple)):
            raise CompileError(
                "mapping",
                f"Step {n} PICK_TIPS tip_positions must be a list.",
                'Example: "tip_positions": ["A1"].',
            )
        wells = [str(x).split(":", 1)[-1].strip().upper() for x in positions if str(x).strip()]
        if not wells:
            raise CompileError(
                "mapping",
                f"Step {n} PICK_TIPS needs tip_positions.",
                'Example: "tip_positions": ["A1"].',
            )
        if len(wells) < CHANNELS:
            self.warnings.append(
                f"Step {n} PICK_TIPS names {len(wells)} tip position(s); the MC96 pod loads all "
                f"{CHANNELS} tips in one motion, so the whole box is consumed."
            )
        self.tips_on = True
        self.tip_class = rack["class"]
        self.command_count += 1
        return [
            {
                "stepType": "Multichannel Load Tips",
                "parameters": {"pod": "Pod1", "tips": rack["class"]},
            }
        ]

    def _pipette(self, n: int, p: str, raw: dict[str, Any]) -> list[dict[str, Any]]:
        if p == "ASPIRATE":
            field, action = "source", "aspirates from"
        elif p == "DISPENSE":
            field, action = "destination", "dispenses into"
        else:
            field, action = "location", "mixes at"
        value = raw.get(field)
        if p == "MIX" and value in (None, ""):
            value = raw.get("source") or raw.get("destination")
        locs = parse_locs(value, field=field, n=n)
        if not locs:
            raise CompileError(
                "mapping",
                f"Step {n} {p} needs {field} like plate:A1.",
                f'Set "{field}" to a declared resource well.',
            )
        rids = {rid for rid, _ in locs}
        if len(rids) > 1:
            raise CompileError(
                "mapping",
                f"Step {n} {p} spans {len(rids)} labware items ({', '.join(sorted(rids))}).",
                "One MC96 motion touches one labware item. Split this into one step per plate.",
            )
        rec = self._need(next(iter(rids)), n, action)
        volume = self._volume(raw, n, p)
        if not self.tips_on:
            self.warnings.append(f"Step {n} {p} with no tips loaded on the pod.")
        self._check_capacity(n, p, rec, volume)
        selection = self._selection(n, p, rec, locs)
        cycles = 1
        if p == "MIX":
            try:
                cycles = max(1, int(raw.get("cycles") or 3))
            except (TypeError, ValueError):
                cycles = 3
        self.command_count += 2 * cycles if p == "MIX" else 1
        return [
            {
                "stepType": f"Multichannel {p.capitalize()}",
                "parameters": {
                    "operation": p.capitalize(),
                    "pod": "Pod1",
                    "location": rec["id"],
                    "labwareClass": rec["class"],
                    "liquidtype": "Well Contents",
                    "volume": fmt(volume),
                    "selectionInfo": {
                        "_biomekType": "comArray",
                        "arraySubtype": "integer",
                        "values": selection["columns"],
                    },
                    "useExpression": False,
                    "sectionExpression": "",
                    "refreshTips": False,
                    "tipLabwareClass": "",
                    "autoSelectPrototype": True,
                    "prototype": "",
                    "overrideHeight": False,
                    "height": 0.0,
                    "heightFrom": 0,
                    "customHeight": False,
                    "pattern": {
                        "_biomekType": "comArray",
                        "arraySubtype": "boolean",
                        "values": selection["pattern"],
                    },
                    "aspirateTime": "1",
                    "mixCount": str(cycles),
                    "washSettleTime": "0",
                },
            }
        ]

    def _check_capacity(self, n: int, p: str, rec: dict[str, Any], volume: float) -> None:
        cap = TIP_CAPACITY_UL.get(self.tip_class or "")
        if p in {"ASPIRATE", "MIX"} and cap is not None and volume > cap + 1e-9:
            raise CompileError(
                "mapping",
                f"Step {n} {p} asks for {fmt(volume)} uL per channel, more than a "
                f"{self.tip_class} tip holds ({fmt(cap)} uL).",
                "Split the transfer, or load a larger tip class.",
            )
        if self.tip_class and cap is None:
            self.warnings.append(
                f"Tip capacity of class {self.tip_class!r} is unknown; overfill is not checked."
            )
        well_ul = rec["well_ul"]
        if p == "DISPENSE" and well_ul is not None and volume > well_ul + 1e-9:
            raise CompileError(
                "mapping",
                f"Step {n} DISPENSE puts {fmt(volume)} uL into {rec['id']}, whose wells hold "
                f"{fmt(well_ul)} uL.",
                "Reduce volume_ul, or declare a larger max_volume_ul on the resource.",
            )

    def _selection(
        self, n: int, p: str, rec: dict[str, Any], locs: list[tuple[str, str]]
    ) -> dict[str, Any]:
        """Wells -> MC96 column selection + per-row tip pattern, with the gap reported."""
        if rec["wells"] == 1:
            # Single-trough reservoir: the whole head sits over one well.
            return {"columns": [1], "pattern": []}
        field = {"ASPIRATE": "source", "DISPENSE": "destination"}.get(p, "location")
        rows_by_col: dict[int, set[int]] = {}
        for _rid, well in locs:
            row, col = well_rc(well, n=n, field=field)
            rows_by_col.setdefault(col, set()).add(row)
        columns = sorted(rows_by_col)
        partial = {col: sorted(rows) for col, rows in rows_by_col.items() if len(rows) < ROWS}
        if partial:
            detail = "; ".join(
                f"column {col} names row(s) " + ", ".join(chr(ord("A") + r) for r in rows)
                for col, rows in sorted(partial.items())
            )
            self.warnings.append(
                f"Step {n} {p}: {detail}. The MC96 head carries one tip per row, so the emitted "
                f"tip pattern masks the unnamed rows - confirm the pattern is supported by the "
                f"pod and tip configuration on the instrument."
            )
        if len(columns) < COLS:
            self.warnings.append(
                f"Step {n} {p} selects column(s) {', '.join(str(c) for c in columns)} of {COLS}. "
                f"The bundled simulator does not model tip patterns and verifies this as a "
                f"full-plate motion, so its volume figures are an over-estimate, not a match."
            )
        pattern: list[bool] = []
        if partial:
            pattern = [
                any(row in rows_by_col.get(col, set()) for col in columns) for row in range(ROWS)
            ]
        return {"columns": columns, "pattern": pattern}

    # -- method document -----------------------------------------------------

    def _deck_items(self) -> dict[str, list[dict[str, Any]]]:
        initial = self.plan.get("initial_volumes_ul") or {}
        if not isinstance(initial, dict):
            raise CompileError(
                "mapping",
                "initial_volumes_ul must be an object keyed by plate:A1.",
                'Example: {"plate:A1": 100}.',
            )
        declared: dict[str, dict[int, float]] = {}
        for key, value in initial.items():
            text = str(key)
            if ":" not in text:
                raise CompileError(
                    "mapping",
                    f"initial_volumes_ul key {text!r} must look like plate:A1.",
                    "Key each starting volume by resource and well.",
                )
            rid, well = text.split(":", 1)
            rid, well = rid.strip(), well.strip().upper()
            rec = self.resources.get(rid)
            if rec is None:
                raise CompileError(
                    "mapping",
                    f"initial_volumes_ul names '{rid}', which is not in resources.",
                    "Declare the resource, or drop the starting volume.",
                )
            try:
                microlitres = float(value)
            except (TypeError, ValueError) as exc:
                raise CompileError(
                    "mapping",
                    f"initial_volumes_ul[{text!r}] must be a number.",
                    'Example: {"plate:A1": 100}.',
                ) from exc
            if rec["wells"] == 1:
                declared.setdefault(rid, {})[0] = microlitres
                continue
            row, col = well_rc(well, n=0, field="initial_volumes_ul")
            declared.setdefault(rid, {})[well_index(row, col)] = microlitres
        items: dict[str, list[dict[str, Any]]] = {pid: [] for pid in ALL_POSITIONS}
        for rec in self.resources.values():
            if rec["type"] == "tiprack":
                items[rec["position"]] = [
                    {
                        "_biomekType": "labware",
                        "class": f"LabwareClasses\\{rec['class']}",
                        "tipType": rec["class"],
                        "properties": {"name": rec["id"]},
                    }
                ]
                continue
            amounts = [0.0] * rec["wells"]
            for index, microlitres in (declared.get(rec["id"]) or {}).items():
                if 0 <= index < rec["wells"]:
                    amounts[index] = microlitres
            items[rec["position"]] = [
                {
                    "_biomekType": "labware",
                    "class": f"LabwareClasses\\{rec['class']}",
                    "volumeType": "Known",
                    "properties": {"name": rec["id"]},
                    "evalAmounts": {
                        "_biomekType": "comArray",
                        "arraySubtype": "variant",
                        "values": amounts,
                    },
                    "evalLiquids": {
                        "_biomekType": "comArray",
                        "arraySubtype": "variant",
                        "values": ["Water" if v > 0 else "" for v in amounts],
                    },
                }
            ]
        return items

    def _render(self, body: list[dict[str, Any]]) -> dict[str, Any]:
        plan_id = str(self.plan.get("plan_id") or self.plan.get("protocol_name") or "plan")
        name = str(self.plan.get("protocol_name") or plan_id)
        layout = "; ".join(
            f"{rec['id']} ({rec['class']}) -> {rec['position'].upper()}"
            for rec in self.resources.values()
        )
        steps: list[dict[str, Any]] = [
            {
                "stepType": "Start",
                "parameters": {"bitmap": "OStepUI.ocx,START", "let": {}, "weak": {}, "prompt": {}},
            },
            {
                "stepType": "Instrument Setup",
                "parameters": {
                    "barcodeInput?": False,
                    "deckItems": self._deck_items(),
                    "layout": "Multichannel",
                    "pause?": True,
                    "podSetup": {
                        "leftHasTips": False,
                        "leftTipType": "",
                        "rightHasTips": False,
                        "rightTipType": "",
                    },
                    "verifyPodSetup?": True,
                },
            },
            *body,
            {"stepType": "Finish", "parameters": {"bitmap": "OStepUI.ocx,FINISH"}},
        ]
        return {
            "format": "Biomek Method",
            "formatVersion": "1.0",
            "author": "LabscriptAI",
            "description": f"{name} - compiled from Plan IR {plan_id} for the i7 Multichannel pod",
            "_source": {
                "schema": PLAN_SCHEMA_ID,
                "plan_id": plan_id,
                "pod": self.pod,
                "deck": "Multichannel",
                "layout": layout,
                "caveat": (
                    "Deck position names come from an illustrative deckLayouts sample, not a "
                    "literal export. Labware capacities are typical for the class. Confirm both "
                    "against the instrument before running."
                ),
            },
            "steps": steps,
        }


def load_plan(raw_text: str) -> dict[str, Any]:
    try:
        payload = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise CompileError(
            "mapping",
            "Input is not valid JSON.",
            f"Pass a Plan IR object on stdin (schema {PLAN_SCHEMA_ID}).",
        ) from exc
    if not isinstance(payload, dict):
        raise CompileError(
            "mapping",
            "Plan IR must be a JSON object.",
            "Top level needs schema, resources[], and steps[].",
        )
    schema = str(payload.get("schema") or PLAN_SCHEMA_ID).strip()
    if schema != PLAN_SCHEMA_ID:
        raise CompileError(
            "mapping",
            f"Unknown schema {schema!r}; expected {PLAN_SCHEMA_ID}.",
            f'Set "schema": "{PLAN_SCHEMA_ID}".',
        )
    return payload


def parse_pod(argv: list[str]) -> str:
    pod = "mc96"
    i = 1
    while i < len(argv):
        if argv[i] == "--pod" and i + 1 < len(argv):
            pod = argv[i + 1].strip().lower()
            i += 2
            continue
        i += 1
    return pod


def compile_text(raw_text: str, pod: str = "mc96") -> dict[str, Any]:
    return BiomekCompiler(load_plan(raw_text), pod).compile()


def main() -> int:
    # Windows consoles default to cp1252; a non-ASCII byte in the result would otherwise
    # kill the process with UnicodeEncodeError and hand the caller an empty stdout.
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError):  # pragma: no cover - non-reconfigurable stream
        pass
    pod = parse_pod(sys.argv)
    try:
        result = compile_text(sys.stdin.read(), pod)
    except CompileError as exc:
        result = fail(exc.stage, exc.error, exc.hint)
    except Exception:
        traceback.print_exc(file=sys.stderr)
        result = fail(
            "internal", "Compiler crashed.", "See stderr traceback; this is a compiler bug."
        )
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
