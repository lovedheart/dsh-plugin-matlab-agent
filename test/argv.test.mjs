// Unit tests for the pure argv builder + the apply() tool wiring.
// Run:  node --test  (from the plugin dir; @deepseek-ai peer deps resolvable).

import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { argvFor, apply, Config } from "../index.js";

// Full config as the host would hand it to apply() after applying Config
// defaults. binPath deliberately does not exist: apply() must register the
// MATLAB core 9 deterministically, with Simulink discovery falling to [].
const CFG = {
  binPath: "/nonexistent/mat-for-tests",
  agentHome: "",
  matlabRoot: "",
  evalTimeoutMs: 120000,
  startTimeoutMs: 300000,
  modelTimeoutMs: 600000,
  maxOutputBytes: 2000000,
};

test("evaluate: session_id normalised, -- guards code", () => {
  const argv = argvFor("evaluate_matlab_code", { code: "disp(1)", session_id: "s3" });
  assert.deepEqual(argv, ["evaluate_matlab_code", "--session", "s3", "--capture_output=true", "--", "disp(1)"]);
});

test("evaluate: int session_id and capture_output=false", () => {
  const argv = argvFor("evaluate_matlab_code", { code: "x", session_id: 2, capture_output: false });
  assert.ok(argv.includes("--session") && argv.includes("s2"));
  assert.ok(argv.includes("--capture_output=false"));
});

test("evaluate: code starting with - is guarded, not a flag", () => {
  const argv = argvFor("evaluate_matlab_code", { code: "-3 + 4" });
  assert.equal(argv[argv.length - 1], "-3 + 4");
  assert.ok(argv.includes("--"));
});

test("eval_in_matlab_session requires session_id", () => {
  assert.throws(() => argvFor("eval_in_matlab_session", { code: "x" }), /session_id is required/);
  const argv = argvFor("eval_in_matlab_session", { code: "x", session_id: 5 });
  assert.deepEqual(argv, ["eval_in_matlab_session", "--", "s5", "x"]);
});

test("check/run/run_test pass an absolute script path", () => {
  const argv = argvFor("run_matlab_file", { script_path: "/abs/foo.m", session_id: 1 });
  assert.deepEqual(argv, ["run_matlab_file", "--session", "s1", "--", "/abs/foo.m"]);
  assert.throws(() => argvFor("check_matlab_code", {}), /required/);
});

test("start_matlab_session builds flags + always sets --timeout", () => {
  const argv = argvFor("start_matlab_session", { matlab_root: "/MAT/R2026b", starting_dir: "/w", show_desktop: true, timeout_secs: 120 });
  assert.deepEqual(argv, ["start_matlab_session", "--matlab_root", "/MAT/R2026b", "--starting_dir", "/w", "--show_desktop", "--timeout", "120"]);
  const d = argvFor("start_matlab_session", {});
  assert.deepEqual(d.slice(-2), ["--timeout", "90"], "--timeout pair must stay last");
});

test("start --timeout is clamped to the host-visible budget", () => {
  // A timeout_secs above what the call may run would let the host SIGKILL mat
  // mid-boot (orphan window); argvFor must clamp it down.
  const argv = argvFor("start_matlab_session", { timeout_secs: 600 }, { maxTimeoutSecs: 300 });
  assert.equal(argv[argv.length - 1], "300");
  const under = argvFor("start_matlab_session", { timeout_secs: 120 }, { maxTimeoutSecs: 300 });
  assert.equal(under[under.length - 1], "120");
  // Fractional >0 must floor to at least 1 (shared contract with startSession),
  // never emit --timeout 0 (which in mat falls back to its own 90 s buffer).
  const frac = argvFor("start_matlab_session", { timeout_secs: 0.5 });
  assert.equal(frac[frac.length - 1], "1");
});

test("stop_matlab_session requires session_id", () => {
  assert.throws(() => argvFor("stop_matlab_session", {}), /required/);
  assert.deepEqual(argvFor("stop_matlab_session", { session_id: 7 }), ["stop_matlab_session", "--", "s7"]);
});

test("bad session_id rejected", () => {
  assert.throws(() => argvFor("evaluate_matlab_code", { code: "x", session_id: "abc" }), /integer or s<n>/);
});

test("session-scoped tools reuse one parse; start/list ignore session_id", () => {
  // eval_in/stop consume the same normalised id (no shadowing re-parse).
  assert.deepEqual(argvFor("eval_in_matlab_session", { session_id: "s4", code: "y" }), ["eval_in_matlab_session", "--", "s4", "y"]);
  // start/list are not session-scoped: a stray/bogus session_id is ignored, not thrown on.
  assert.deepEqual(argvFor("list_available_matlabs", { session_id: "junk" }), ["list_available_matlabs"]);
  assert.ok(argvFor("start_matlab_session", { session_id: "junk" }).includes("--timeout"));
});

test("~ paths expand to the home directory", () => {
  const argv = argvFor("run_matlab_file", { script_path: "~/scripts/foo.m" });
  assert.equal(argv[argv.length - 1], homedir() + "/scripts/foo.m");
});

test("render surfaces session_id and note", () => {
  const tools = [];
  apply({ tools: { register: (t) => tools.push(t) }, systemPrompt: { section: () => {} } }, CFG);
  const start = tools.find((t) => t.name === "start_matlab_session");
  const out = start.output.render({}, { text: "MATLAB session started.", session_id: 4, note: "ver R2026b" });
  assert.match(out[0].text, /session_id: 4/);
  assert.match(out[0].text, /\[note\] ver R2026b/);
  const bare = start.output.render({}, { text: "" });
  assert.equal(bare[0].text, "(empty)");
  // Failure shapes carry text:"" — they must render [error], not [note].
  const fail = start.output.render({}, { text: "", note: "mat exited 1: boom" });
  assert.match(fail[0].text, /^\[error\] mat exited 1: boom/);
  // Benign annotation on a real result stays [note].
  const anno = start.output.render({}, { text: "started", note: "MATLAB Version: 9" });
  assert.match(anno[0].text, /\[note\] MATLAB Version: 9/);
});

test("Config applies defaults and rejects sub-floor budget values", () => {
  const d = Config({});
  assert.equal(d.evalTimeoutMs, 120000);
  assert.equal(d.startTimeoutMs, 300000);
  assert.equal(d.modelTimeoutMs, 600000);
  assert.equal(d.maxOutputBytes, 2000000);
  assert.throws(() => Config({ evalTimeoutMs: 0 }), /evalTimeoutMs/);
  assert.throws(() => Config({ modelTimeoutMs: 999 }), /modelTimeoutMs/);
  assert.throws(() => Config({ startTimeoutMs: -1 }), /startTimeoutMs/);
  assert.throws(() => Config({ maxOutputBytes: 10 }), /maxOutputBytes/);
});

test("host budgets cover the lazy-start boot (no mid-boot abort)", () => {
  const tools = [];
  apply({ tools: { register: (t) => tools.push(t) }, systemPrompt: { section: () => {} } }, CFG);
  const by = Object.fromEntries(tools.map((t) => [t.name, t]));
  // Exact expected budgets: inner worst case + 15s start grace + 5s abort margin.
  assert.equal(by.evaluate_matlab_code.timeoutMs, 2 * CFG.evalTimeoutMs + CFG.startTimeoutMs + 20000,
    "lazy tools: eval attempt + cold boot (+graces) + retry, all inside the host budget");
  assert.equal(by.start_matlab_session.timeoutMs, CFG.startTimeoutMs + 20000,
    "start budget = internal start timer (+15s mat grace) + abort margin");
  // non-lazy session tools: internal eval timeout + abort margin (their inner
  // runMat timeout is exactly evalTimeoutMs).
  assert.equal(by.eval_in_matlab_session.timeoutMs, CFG.evalTimeoutMs + 5000);
  assert.equal(by.list_available_matlabs.timeoutMs, CFG.evalTimeoutMs + 5000);
});

test("apply registers the full tool surface with valid schemas", () => {
  const tools = [];
  const ctx = {
    tools: { register: (t) => tools.push(t) },
    systemPrompt: { section: () => {} },
  };
  apply(ctx, CFG);

  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(
    names,
    [
      "check_matlab_code",
      "detect_matlab_toolboxes",
      "eval_in_matlab_session",
      "evaluate_matlab_code",
      "list_available_matlabs",
      "run_matlab_file",
      "run_matlab_test_file",
      "start_matlab_session",
      "stop_matlab_session",
    ],
  );

  for (const t of tools) {
    assert.equal(typeof t.output.render, "function", t.name + " render");
    // defineTool() already ran options.parameters through the strict
    // parameterSchemaSpecToJsonSchema path (an invalid schema would have thrown
    // during apply above) and stored the raw object-rooted result.
    assert.equal(t.parameters.type, "object", t.name + " parameters are an object schema");
    assert.equal(typeof t.parameters.properties, "object", t.name + " parameters have a property map");
    // required is a subset of declared properties (catches a typo'd required key).
    for (const r of t.parameters.required || []) {
      assert.ok(t.parameters.properties[r], `${t.name}: required key ${r} is declared`);
    }
  }
});
