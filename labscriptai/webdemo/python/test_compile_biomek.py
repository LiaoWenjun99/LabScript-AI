from __future__ import annotations

import json
import os
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = Path(__file__).resolve().parent / "compile_biomek.py"
PYTHONPATH = str(ROOT)

# biomek-tools is the out-of-tree virtual i7 cell; the round-trip test skips without it.
SIMULATOR = ROOT / "biomek-tools" / "simulate_method.py"
DECK = ROOT / "biomek-viewer" / "deck_i7_multichannel.json"

ALL_WELLS = [f"{row}{col}" for col in range(1, 13) for row in "ABCDEFGH"]

# A plan the MC96 head can actually run: one trough feeding every well of one plate.
FULL_PLATE = {
    "schema": "bpl.plan_ir.lh.v0",
    "plan_id": "nus-media-fill",
    "protocol_name": "NUS media fill",
    "target": "biomek",
    "backend": "serializing",
    "resources": [
        {"id": "tips", "type": "tiprack", "slot": "TL1"},
        {"id": "media", "type": "reservoir", "slot": "P1"},
        {"id": "assay", "type": "plate", "slot": "P5", "max_volume_ul": 360},
    ],
    "initial_volumes_ul": {"media:A1": 300000},
    "steps": [
        {
            "step_id": "1",
            "primitive_type": "PICK_TIPS",
            "tip_rack": "tips",
            "tip_positions": ALL_WELLS,
            "dependencies": [],
        },
        {
            "step_id": "2",
            "primitive_type": "ASPIRATE",
            "source": "media:A1",
            "volume_ul": 150,
            "dependencies": ["1"],
        },
        {
            "step_id": "3",
            "primitive_type": "DISPENSE",
            "destination": [f"assay:{well}" for well in ALL_WELLS],
            "volume_ul": 150,
            "dependencies": ["2"],
        },
        {
            "step_id": "4",
            "primitive_type": "MIX",
            "location": [f"assay:{well}" for well in ALL_WELLS],
            "volume_ul": 75,
            "cycles": 3,
            "dependencies": ["3"],
        },
        {"step_id": "5", "primitive_type": "DROP_TIPS", "to_waste": True, "dependencies": ["4"]},
    ],
}

# A plan written in Plan IR's native per-well style. Legal input, but the MC96 pod
# cannot honour it literally, so the compiler must say so.
ONE_WELL = {
    **FULL_PLATE,
    "plan_id": "one-well",
    "initial_volumes_ul": {"assay:A1": 100},
    "steps": [
        {
            "step_id": "1",
            "primitive_type": "PICK_TIPS",
            "tip_rack": "tips",
            "tip_positions": ["A1"],
            "dependencies": [],
        },
        {
            "step_id": "2",
            "primitive_type": "ASPIRATE",
            "source": "assay:A1",
            "volume_ul": 50,
            "dependencies": ["1"],
        },
        {
            "step_id": "3",
            "primitive_type": "DISPENSE",
            "destination": "assay:B1",
            "volume_ul": 50,
            "dependencies": ["2"],
        },
        {"step_id": "4", "primitive_type": "DROP_TIPS", "to_waste": True, "dependencies": ["3"]},
    ],
}


def run_cli(payload: dict | str, *args: str) -> tuple[dict, subprocess.CompletedProcess[str]]:
    raw = payload if isinstance(payload, str) else json.dumps(payload)
    completed = subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        input=raw,
        text=True,
        capture_output=True,
        env={**os.environ, "PYTHONPATH": PYTHONPATH},
        check=False,
    )
    try:
        out = json.loads(completed.stdout)
    except json.JSONDecodeError as exc:
        raise AssertionError(
            f"stdout was not JSON (exit {completed.returncode}): {completed.stdout!r}\n"
            f"stderr={completed.stderr}"
        ) from exc
    expected = 0 if out.get("ok") else 1
    assert completed.returncode == expected, (
        f"exit {completed.returncode} != {expected} for ok={out.get('ok')}: {out}\n"
        f"stderr={completed.stderr}"
    )
    return out, completed


def steps_of(out: dict) -> list[dict]:
    return json.loads(out["method_json"])["steps"]


def by_type(out: dict, step_type: str) -> list[dict]:
    return [s for s in steps_of(out) if s["stepType"] == step_type]


class CompileBiomekTests(unittest.TestCase):
    def test_full_plate_plan_compiles_without_caveats(self) -> None:
        out, _ = run_cli(FULL_PLATE)
        self.assertTrue(out["ok"], out)
        self.assertEqual(out["warnings"], [], "a whole-plate plan needs no MC96 caveat")
        method = json.loads(out["method_json"])
        self.assertEqual(method["format"], "Biomek Method")
        self.assertEqual(method["formatVersion"], "1.0")
        kinds = [s["stepType"] for s in method["steps"]]
        self.assertEqual(kinds[0], "Start")
        self.assertEqual(kinds[-1], "Finish")
        self.assertEqual(
            kinds[1:-1],
            [
                "Instrument Setup",
                "Multichannel Load Tips",
                "Multichannel Aspirate",
                "Multichannel Dispense",
                "Multichannel Mix",
                "Multichannel Unload Tips",
            ],
        )
        # MIX counts as aspirate+dispense per cycle, as in compile_hamilton.
        self.assertEqual(out["command_count"], 1 + 1 + 1 + 2 * 3 + 1)

    def test_instrument_setup_lays_out_the_whole_deck(self) -> None:
        out, _ = run_cli(FULL_PLATE)
        setup = by_type(out, "Instrument Setup")[0]["parameters"]
        self.assertEqual(setup["layout"], "Multichannel")
        items = setup["deckItems"]
        self.assertEqual(len(items), 37, "every deck position is declared, occupied or not")
        self.assertEqual(len(items["tL1"]), 1)
        self.assertEqual(items["tL1"][0]["tipType"], "BC230")
        self.assertEqual(items["p1"][0]["class"], "LabwareClasses\\BCRes300")
        self.assertEqual(items["p5"][0]["class"], "LabwareClasses\\BCFlat96")
        self.assertEqual(items["p2"], [], "unused positions stay empty")
        # Reservoir is one trough well, so one declared amount, not 96.
        self.assertEqual(items["p1"][0]["evalAmounts"]["values"], [300000.0])
        self.assertEqual(len(items["p5"][0]["evalAmounts"]["values"]), 96)

    def test_selection_is_every_column_for_a_full_plate(self) -> None:
        out, _ = run_cli(FULL_PLATE)
        dispense = by_type(out, "Multichannel Dispense")[0]["parameters"]
        self.assertEqual(dispense["selectionInfo"]["values"], list(range(1, 13)))
        self.assertEqual(dispense["pattern"]["values"], [], "no tip mask needed")
        self.assertEqual(dispense["location"], "assay")
        self.assertEqual(dispense["labwareClass"], "BCFlat96")
        self.assertEqual(dispense["volume"], 150)
        # A single-trough reservoir sits under the whole head: column 1, no mask.
        aspirate = by_type(out, "Multichannel Aspirate")[0]["parameters"]
        self.assertEqual(aspirate["selectionInfo"]["values"], [1])
        self.assertEqual(aspirate["pattern"]["values"], [])

    def test_per_well_plan_warns_that_the_head_is_96_wide(self) -> None:
        """Plan IR's native per-well style is accepted, but never silently."""
        out, _ = run_cli(ONE_WELL)
        self.assertTrue(out["ok"], out)
        blob = " ".join(out["warnings"])
        self.assertIn("MC96 pod loads all 96 tips", blob)
        self.assertIn("one tip per row", blob)
        self.assertIn("full-plate motion", blob)
        aspirate = by_type(out, "Multichannel Aspirate")[0]["parameters"]
        self.assertEqual(aspirate["selectionInfo"]["values"], [1])
        # Row A named -> mask selects row A only.
        self.assertEqual(
            aspirate["pattern"]["values"], [True, False, False, False, False, False, False, False]
        )
        dispense = by_type(out, "Multichannel Dispense")[0]["parameters"]
        self.assertEqual(
            dispense["pattern"]["values"], [False, True, False, False, False, False, False, False]
        )

    def test_wait_becomes_a_timed_pause(self) -> None:
        plan = {
            **FULL_PLATE,
            "steps": [
                *FULL_PLATE["steps"][:2],
                {
                    "step_id": "w",
                    "primitive_type": "WAIT",
                    "duration_s": 2.5,
                    "dependencies": ["2"],
                },
                *FULL_PLATE["steps"][2:],
            ],
        }
        out, _ = run_cli(plan)
        self.assertTrue(out["ok"], out)
        pause = by_type(out, "Pause")[0]["parameters"]
        self.assertEqual(pause["pauseType"], "Timed")
        self.assertEqual(pause["seconds"], 2.5)

    def test_well_order_is_column_major(self) -> None:
        plan = {**FULL_PLATE, "initial_volumes_ul": {"assay:A2": 11, "assay:B1": 22}}
        out, _ = run_cli(plan)
        amounts = by_type(out, "Instrument Setup")[0]["parameters"]["deckItems"]["p5"][0][
            "evalAmounts"
        ]["values"]
        self.assertEqual(amounts[1], 22, "B1 is index 1 under column-major order")
        self.assertEqual(amounts[8], 11, "A2 is index 8 under column-major order")

    def test_capacity_errors(self) -> None:
        over_tip = {**FULL_PLATE, "steps": list(FULL_PLATE["steps"])}
        over_tip["steps"][1] = {**over_tip["steps"][1], "volume_ul": 300}
        out, _ = run_cli(over_tip)
        self.assertFalse(out["ok"])
        self.assertIn("BC230 tip holds", out["error"])
        self.assertTrue(out["hint"])

        over_well = {**FULL_PLATE, "steps": list(FULL_PLATE["steps"])}
        over_well["steps"][2] = {**over_well["steps"][2], "volume_ul": 400}
        out, _ = run_cli(over_well)
        self.assertFalse(out["ok"])
        self.assertIn("wells hold", out["error"])

    def test_deck_placement_rules(self) -> None:
        tips_on_plate = {**FULL_PLATE, "resources": [dict(r) for r in FULL_PLATE["resources"]]}
        tips_on_plate["resources"][0]["slot"] = "P7"
        out, _ = run_cli(tips_on_plate)
        self.assertFalse(out["ok"])
        self.assertIn("TipLoad1x1", out["error"])
        self.assertIn("TL1", out["hint"])

        clash = {**FULL_PLATE, "resources": [dict(r) for r in FULL_PLATE["resources"]]}
        clash["resources"][2]["slot"] = "P1"
        out, _ = run_cli(clash)
        self.assertFalse(out["ok"])
        self.assertIn("both ask for deck position P1", out["error"])

        unknown_slot = {**FULL_PLATE, "resources": [dict(r) for r in FULL_PLATE["resources"]]}
        unknown_slot["resources"][2]["slot"] = "7"
        out, _ = run_cli(unknown_slot)
        self.assertTrue(out["ok"], out)
        self.assertTrue(
            any("not a Biomek position name" in w for w in out["warnings"]), out["warnings"]
        )

    def test_one_step_cannot_span_two_labware_items(self) -> None:
        plan = {**FULL_PLATE, "steps": list(FULL_PLATE["steps"])}
        plan["steps"][2] = {**plan["steps"][2], "destination": ["assay:A1", "media:A1"]}
        out, _ = run_cli(plan)
        self.assertFalse(out["ok"])
        self.assertIn("spans 2 labware items", out["error"])

    def test_span8_is_refused_not_faked(self) -> None:
        out, _ = run_cli(FULL_PLATE, "--pod", "span8")
        self.assertFalse(out["ok"])
        self.assertIn("not implemented", out["error"])
        self.assertIn("Span-8", out["hint"])

    def test_double_pick_tips_is_rejected(self) -> None:
        plan = {**FULL_PLATE, "steps": list(FULL_PLATE["steps"])}
        plan["steps"].insert(1, {**plan["steps"][0], "step_id": "1b"})
        out, _ = run_cli(plan)
        self.assertFalse(out["ok"])
        self.assertIn("already holds tips", out["error"])

    def test_bad_plan_is_human(self) -> None:
        out, completed = run_cli("not-json")
        self.assertFalse(out["ok"])
        self.assertEqual(out["stage"], "mapping")
        self.assertIn("JSON", out["error"])
        self.assertTrue(out.get("hint"))
        self.assertNotIn("Traceback", completed.stdout)

        out, _ = run_cli({**FULL_PLATE, "steps": []})
        self.assertFalse(out["ok"])
        self.assertIn("no steps", out["error"].lower())

        out, _ = run_cli({**FULL_PLATE, "schema": "something.else"})
        self.assertFalse(out["ok"])
        self.assertIn("Unknown schema", out["error"])

        out, _ = run_cli({**FULL_PLATE, "resources": []})
        self.assertFalse(out["ok"])
        self.assertIn("no resources", out["error"].lower())

        plan = {**FULL_PLATE, "steps": list(FULL_PLATE["steps"])}
        plan["steps"][1] = {**plan["steps"][1], "source": "missing:A1"}
        out, _ = run_cli(plan)
        self.assertFalse(out["ok"])
        self.assertIn("missing", out["error"])
        self.assertIn("resources", out["error"].lower())

    @unittest.skipUnless(
        SIMULATOR.exists() and DECK.exists(), "biomek-tools virtual i7 cell not present"
    )
    def test_method_round_trips_through_the_virtual_cell(self) -> None:
        """The emitted method is accepted and simulated by the bundled i7 simulator."""
        import tempfile

        out, _ = run_cli(FULL_PLATE)
        self.assertTrue(out["ok"], out)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "method.json"
            path.write_text(out["method_json"], encoding="utf-8")
            sim = subprocess.run(
                [sys.executable, "-I", str(SIMULATOR), str(path), str(DECK)],
                text=True,
                capture_output=True,
                check=False,
            )
        self.assertIn("status: PASS", sim.stdout, sim.stdout + sim.stderr)
        self.assertIn("0 error(s)", sim.stdout)


if __name__ == "__main__":
    unittest.main()
