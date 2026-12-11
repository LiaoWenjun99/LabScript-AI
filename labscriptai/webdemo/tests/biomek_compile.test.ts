import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  attachBiomekCompile,
  parseBiomekCompileStdout,
  runBiomekCompile,
  type BiomekCompileResult,
  type StdinJsonSpawn,
} from "../server/src/backend.ts";
import { emptyStatepass, skippedLogic, wrapChecks } from "../server/src/gate.ts";

const PLAN = { schema: "bpl.plan_ir.lh.v0", steps: [{ step_id: "1" }] };
const METHOD = JSON.stringify({
  format: "Biomek Method",
  formatVersion: "1.0",
  steps: [{ stepType: "Multichannel Load Tips" }],
});

const passChecks = () =>
  wrapChecks(
    { ok: true },
    { outcome: "pass", logic_pass: true, final_pass_v2: true },
    emptyStatepass()
  );

describe("parseBiomekCompileStdout", () => {
  it("accepts a successful compiler payload", () => {
    const parsed = parseBiomekCompileStdout(
      JSON.stringify({ ok: true, method_json: METHOD, command_count: 10, warnings: [] })
    );
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.match(parsed.method_json, /Biomek Method/);
      assert.equal(parsed.command_count, 10);
    }
  });

  it("carries the MC96 warnings through instead of dropping them", () => {
    const warning =
      "Step 2 ASPIRATE selects column(s) 1 of 12. The bundled simulator does not model tip patterns.";
    const parsed = parseBiomekCompileStdout(
      JSON.stringify({ ok: true, method_json: METHOD, command_count: 4, warnings: [warning] })
    );
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.warnings.length, 1);
      assert.match(parsed.warnings[0], /column\(s\) 1 of 12/);
    }
  });

  it("keeps compiler fail stage/error/hint without traceback", () => {
    const parsed = parseBiomekCompileStdout(
      JSON.stringify({
        ok: false,
        stage: "mapping",
        error: "Step 2 ASPIRATE asks for 300 uL per channel, more than a BC230 tip holds (230 uL).",
        hint: "Split the transfer, or load a larger tip class.",
      })
    );
    assert.equal(parsed.ok, false);
    if (!parsed.ok) {
      assert.equal(parsed.stage, "mapping");
      assert.match(parsed.error, /BC230 tip holds/);
      assert.equal(parsed.error.includes("Traceback"), false);
    }
  });

  it("covers timeout, spawn failure, bad JSON, and empty method", () => {
    const timeout = parseBiomekCompileStdout("", { timedOut: true });
    assert.equal(timeout.ok, false);
    if (!timeout.ok) assert.match(timeout.error, /timed out/i);
    const spawn = parseBiomekCompileStdout("", { spawnError: "ENOENT" });
    assert.equal(spawn.ok, false);
    if (!spawn.ok) assert.match(spawn.error, /did not start/i);
    const bad = parseBiomekCompileStdout("not-json");
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.match(bad.error, /invalid JSON/i);
    const empty = parseBiomekCompileStdout(JSON.stringify({ ok: true, method_json: "  " }));
    assert.equal(empty.ok, false);
    if (!empty.ok) assert.match(empty.error, /no method/i);
  });
});

describe("runBiomekCompile", () => {
  it("uses the injected spawn, passes --pod, and never throws", async () => {
    const spawnFn: StdinJsonSpawn = async ({ stdin, argv }) => {
      assert.match(stdin, /bpl\.plan_ir/);
      assert.ok(argv.includes("--pod"));
      assert.ok(argv.includes("mc96"));
      assert.ok(argv.some((arg) => arg.includes("compile_biomek.py")));
      return {
        stdout: JSON.stringify({ ok: true, method_json: METHOD, command_count: 1, warnings: [] }),
      };
    };
    const ok = await runBiomekCompile(PLAN, spawnFn);
    assert.equal(ok.ok, true);

    const timed = await runBiomekCompile(PLAN, async () => ({ stdout: "", timedOut: true }));
    assert.equal(timed.ok, false);

    const boom = await runBiomekCompile(PLAN, async () => {
      throw new Error("unexpected");
    });
    assert.equal(boom.ok, false);
    if (!boom.ok) assert.equal(boom.error.includes("unexpected"), false);
  });
});

describe("attachBiomekCompile", () => {
  it("skips every non-Biomek device", async () => {
    let called = 0;
    const compileFn = async (): Promise<BiomekCompileResult> => {
      called += 1;
      return { ok: true, method_json: METHOD, command_count: 1, warnings: [] };
    };
    for (const robot of ["Tecan", "OT-2", "Flex", "Hamilton", "Vantage"]) {
      const out = await attachBiomekCompile(passChecks(), PLAN, robot, compileFn);
      assert.equal(out.artifacts, undefined, robot);
    }
    assert.equal(called, 0);
  });

  it("stores the method on pass and does not fail the check on compile error", async () => {
    const ok = await attachBiomekCompile(passChecks(), PLAN, "Biomek", async () => ({
      ok: true,
      method_json: METHOD,
      command_count: 10,
      warnings: [],
    }));
    assert.equal(ok.checks.status, "pass");
    assert.equal(ok.checks.fab.lit, true);
    assert.equal(ok.checks.compile, undefined);
    assert.match(ok.artifacts?.biomekMethodJson || "", /Biomek Method/);

    const fail = await attachBiomekCompile(passChecks(), PLAN, "biomek_i7", async () => ({
      ok: false,
      stage: "mapping",
      error: "Step 3 DISPENSE spans 2 labware items (assay, media).",
      hint: "Split this into one step per plate.",
    }));
    assert.equal(fail.checks.status, "pass");
    assert.equal(fail.checks.fab.lit, true);
    assert.equal(fail.artifacts, undefined);
    assert.equal(fail.checks.compile, undefined);

    const simFail = wrapChecks(
      { ok: false, reason: "sim_failed" },
      skippedLogic("sim_failed"),
      emptyStatepass("sim_failed")
    );
    const skipped = await attachBiomekCompile(simFail, PLAN, "Biomek", async () => ({
      ok: true,
      method_json: "should not run",
      command_count: 1,
      warnings: [],
    }));
    assert.equal(skipped.checks.status, "fail");
    assert.equal(skipped.artifacts, undefined);
  });
});

/**
 * The contract between this file and python/compile_biomek.py: a real interpreter run,
 * parsed by the real parser. Skips when no interpreter is on PATH rather than failing,
 * since `python3` does not exist on a default Windows install.
 */
const WEBDEMO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INTERPRETER = ["python3", "python"].find((exe) => {
  try {
    return spawnSync(exe, ["--version"], { encoding: "utf8" }).status === 0;
  } catch {
    return false;
  }
});

describe("compile_biomek.py contract", { skip: !INTERPRETER }, () => {
  const run = (plan: unknown, ...args: string[]) => {
    const result = spawnSync(
      INTERPRETER as string,
      ["-I", path.join(WEBDEMO, "python", "compile_biomek.py"), ...args],
      { input: JSON.stringify(plan), encoding: "utf8" }
    );
    return { parsed: parseBiomekCompileStdout(result.stdout), status: result.status };
  };

  const fullPlate = () => {
    const wells: string[] = [];
    for (let col = 1; col <= 12; col += 1) {
      for (const row of "ABCDEFGH") wells.push(`${row}${col}`);
    }
    return {
      schema: "bpl.plan_ir.lh.v0",
      plan_id: "contract",
      protocol_name: "contract",
      backend: "serializing",
      resources: [
        { id: "tips", type: "tiprack", slot: "TL1" },
        { id: "media", type: "reservoir", slot: "P1" },
        { id: "assay", type: "plate", slot: "P5", max_volume_ul: 360 },
      ],
      initial_volumes_ul: { "media:A1": 300000 },
      steps: [
        { step_id: "1", primitive_type: "PICK_TIPS", tip_rack: "tips", tip_positions: wells },
        { step_id: "2", primitive_type: "ASPIRATE", source: "media:A1", volume_ul: 150 },
        {
          step_id: "3",
          primitive_type: "DISPENSE",
          destination: wells.map((w) => `assay:${w}`),
          volume_ul: 150,
        },
        { step_id: "4", primitive_type: "DROP_TIPS", to_waste: true },
      ],
    };
  };

  it("emits a Biomek Method the server can read", () => {
    const { parsed, status } = run(fullPlate(), "--pod", "mc96");
    assert.equal(status, 0);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      const method = JSON.parse(parsed.method_json) as Record<string, unknown>;
      assert.equal(method.format, "Biomek Method");
      assert.equal(method.formatVersion, "1.0");
      assert.equal(parsed.warnings.length, 0, "a whole-plate plan needs no caveat");
    }
  });

  it("surfaces a refusal as a parseable failure, never a crash", () => {
    const { parsed, status } = run(fullPlate(), "--pod", "span8");
    assert.equal(status, 1);
    assert.equal(parsed.ok, false);
    if (!parsed.ok) {
      assert.equal(parsed.stage, "mapping");
      assert.match(parsed.error, /not implemented/);
      assert.ok(parsed.hint.length > 0);
    }
  });
});
