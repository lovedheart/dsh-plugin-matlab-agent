// End-to-end smoke of the plugin's real tool.execute path against a live
// MATLAB — proves lazy-start, session_id routing, cross-session isolation,
// ambiguity refusal, list/stop. Uses a THROWAWAY MATLAB_AGENT_HOME so it
// touches nothing else and is clean on every run, and ASSERTS every step:
// CLI exit-code failures come back as { text, note } instead of throwing, so
// an unchecked call can never fail the script on its own; runner-level
// failures (missing bin, timeout, abort) reject and fail the script loudly.
// Every session started is stopped in a finally block.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../index.js";

const AGENT_HOME = mkdtempSync(join(tmpdir(), "matlab-agent-smoke-"));

const CFG = {
  binPath: "~/matlab-agent/bin/mat", // exercises ~ expansion too
  agentHome: AGENT_HOME,             // relocate registry + per-session dirs
  matlabRoot: "",                    // CLI discovery / MATLAB_ROOT
  evalTimeoutMs: 180000,
  startTimeoutMs: 300000,
  modelTimeoutMs: 300000,
  maxOutputBytes: 2000000,
};

const tools = new Map();
apply({ tools: { register: (t) => tools.set(t.name, t) }, systemPrompt: { section: () => {} } }, CFG);

const call = async (name, args) => {
  const t0 = Date.now();
  const r = await tools.get(name).execute(args, { signal: undefined });
  console.log(`\n### ${name} ${JSON.stringify(args)}  [${((Date.now() - t0) / 1000).toFixed(1)}s]`);
  console.log(r.text);
  if (r.note) console.log("[note] " + r.note);
  if (r.session_id !== undefined && r.session_id !== null) console.log("[session_id] " + r.session_id);
  return r;
};

// A failed list/eval must never parse as "clean" — runningIds() consumes this.
const must = (r, what) => {
  assert.ok(!r.note || /^MATLAB Version:/.test(r.note), `${what}: unexpected note: ${r.note}`);
  return r;
};

const runningIds = async () => {
  const r = await call("list_available_matlabs", {});
  assert.equal(r.note, undefined, "list_available_matlabs failed; cannot decide session state: " + r.note);
  return r.text
    .split("\n")
    .map((l) => /^\s*s(\d+)\s+running\b/.exec(l))
    .filter(Boolean)
    .map((m) => Number(m[1]));
};

try {
  // 1. Lazy start from a provably clean registry: no session running yet.
  assert.deepEqual(await runningIds(), [], "registry must start clean");
  const r1 = must(await call("evaluate_matlab_code", { code: "disp(6*7)" }), "lazy eval");
  assert.match(r1.text, /42/, "lazy-start eval must return the MATLAB output");
  const afterLazy = await runningIds();
  assert.equal(afterLazy.length, 1, "lazy start must leave exactly one session");
  const id1 = afterLazy[0];

  // 2. A second, independent session; the id must come back on the result.
  const s2 = await call("start_matlab_session", {});
  assert.notEqual(s2.session_id, undefined, "start_matlab_session must return a session_id");
  assert.match(s2.note, /MATLAB Version:/, "start note must carry the ver line: " + s2.note);
  const id2 = Number(s2.session_id);
  assert.notEqual(id2, id1, "second session must get a fresh id");

  // 3. Cross-session state isolation: same variable name, different values.
  must(await call("evaluate_matlab_code", { code: "x = 10;", session_id: id1 }), "set x in s" + id1);
  must(await call("evaluate_matlab_code", { code: "x = 20;", session_id: id2 }), "set x in s" + id2);
  const a1 = must(await call("evaluate_matlab_code", { code: "fprintf('x=%d', x)", session_id: id1 }), "read x in s" + id1);
  const a2 = must(await call("evaluate_matlab_code", { code: "fprintf('x=%d', x)", session_id: id2 }), "read x in s" + id2);
  assert.match(a1.text, /x=10/, "session 1 must not see session 2's x");
  assert.match(a2.text, /x=20/, "session 2 must keep its own x");

  // 4. Ambiguity branch: with 2 sessions running, a session_id-less default
  //    tool must REFUSE and guide, never silently boot a third MATLAB.
  const amb = await call("evaluate_matlab_code", { code: "disp(1)" });
  assert.match(amb.note || "", /Multiple MATLAB sessions/, "ambiguous default eval must report the ambiguity");
  assert.deepEqual(await runningIds().then((ids) => ids.length), 2, "ambiguity handling must not boot another MATLAB");

  // 5. Toolbox detect + both sessions listed as running.
  must(await call("detect_matlab_toolboxes", { session_id: id1 }), "detect");
  const listed = (await call("list_available_matlabs", {})).text;
  assert.match(listed, new RegExp(`s${id1}\\s+running`), "list must show s" + id1);
  assert.match(listed, new RegExp(`s${id2}\\s+running`), "list must show s" + id2);

  // 5b. Simulink leg (only when the toolbox is installed): build a two-block
  //     model through the session, then drive it with the registered SATK
  //     tools — real proof the tools-file extension works headless.
  // Gate on ANY model_* tool so a half-registered extension fails loudly
  // here instead of silently skipping the leg.
  if ([...tools.keys()].some((n) => n.startsWith("model_"))) {
    assert.ok(tools.has("model_check") && tools.has("model_read"), "SATK registered but a leg tool is missing: " + [...tools.keys()].filter((n) => n.startsWith("model_")).join(","));
    const modelPath = join(AGENT_HOME, "satk_smoke.slx");
    must(
      await call("evaluate_matlab_code", {
        code:
          "new_system('satk_smoke'); add_block('simulink/Sources/Constant','satk_smoke/C'); " +
          "add_block('simulink/Math Operations/Gain','satk_smoke/G'); add_line('satk_smoke','C/1','G/1'); " +
          "save_system('satk_smoke','" + modelPath + "'); disp('model built')",
        session_id: id1,
      }),
      "build satk model",
    );
    const mc = must(await call("model_check", { model: modelPath, scope: "root", checks: "all", session_id: id1 }), "model_check");
    assert.match(mc.text, /status: (ok|warnings)/, "model_check must return a status: " + mc.text.slice(0, 200));
    assert.match(mc.text, /checks_run/, "model_check must report the checks it ran");
    const mr = must(await call("model_read", { model: modelPath, scope: "root", depth: "1", session_id: id1 }), "model_read");
    assert.match(mr.text, /blocks:/, "model_read must enumerate blocks: " + mr.text.slice(0, 200));
    assert.match(mr.text, /Gain/, "model_read must see the Gain block");
    must(await call("evaluate_matlab_code", { code: "close all force", session_id: id1 }), "close satk model");
    rmSync(modelPath, { force: true });
  } else {
    console.log("\n### simulink tools not registered — SATK leg skipped");
  }

  // 6. Stop both, then the registry is empty of running sessions again.
  must(await call("stop_matlab_session", { session_id: id1 }), "stop s" + id1);
  must(await call("stop_matlab_session", { session_id: id2 }), "stop s" + id2);
  assert.deepEqual(await runningIds(), [], "no session may stay running");
} finally {
  // ALWAYS sweep the registry, whatever state the steps left it in — but the
  // sweep is non-destructive: the agent home is only removed once a re-list
  // proves nothing is running, otherwise a failed stop would orphan a MATLAB
  // it can no longer address. Cleanup failures NEVER pass silently: they
  // fail the run via process.exitCode.
  let cleanupFailed = false;
  let stragglers = [];
  try {
    stragglers = await runningIds();
  } catch (err) {
    cleanupFailed = true;
    console.log("[cleanup] list failed: " + err.message);
  }
  for (const id of stragglers) {
    const r = await call("stop_matlab_session", { session_id: id }).catch((err) => ({ note: err.message }));
    if (r.note) {
      cleanupFailed = true;
      console.log("[cleanup] stop s" + id + " failed: " + r.note);
    }
  }
  const stillRunning = cleanupFailed ? null : await runningIds().catch(() => null);
  if (stillRunning?.length === 0) {
    rmSync(AGENT_HOME, { recursive: true, force: true });
  } else {
    cleanupFailed = true;
    console.log("[cleanup] NOT removing " + AGENT_HOME + ": sessions may still run there — clean up manually");
  }
  if (cleanupFailed) process.exitCode = 1;
}

console.log("\n### SMOKE OK");
