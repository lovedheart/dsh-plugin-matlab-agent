// Behavioral tests around runMat/sanitize/start-lazily using fake mat scripts
// (sh or node) — no MATLAB needed, safe under `npm test`. Covers: secret
// redaction on failure payloads, the byte cap's append-only + code-point
// granularity + cross-stream accounting, group-kill of NON-LEADER children,
// timeout branches (killed vs already-exited-with-held-pipe), post-spawn
// abort, spawn error, the start-failure shapes, and what the lazy startSession
// actually emits (clamped --timeout, and NO --matlab_root flag).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, chmodSync, rmSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { apply, START_GRACE_MS, ABORT_GRACE_MS } from "../index.js";

const mkFake = (t, name, body, shebang = "#!/bin/sh") => {
  const fake = join(tmpdir(), `fake-mat-${process.pid}-${name}`);
  writeFileSync(fake, `${shebang}\n${body}`);
  chmodSync(fake, 0o755);
  t.after(() => rmSync(fake, { force: true }));
  return fake;
};

const mkPidFile = (t, name) => {
  const pf = join(tmpdir(), `fake-mat-${process.pid}-${name}.pid`);
  rmSync(pf, { force: true });
  t.after(() => {
    if (existsSync(pf)) {
      // Guard the pid: a partial/empty pid file would make Number() a 0 or
      // NaN, and process.kill(0, SIGKILL) signals the whole group — the test
      // runner itself.
      const pid = Number(readFileSync(pf, "utf8").trim());
      if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
    rmSync(pf, { force: true });
  });
  return pf;
};

const toolsWith = (binPath, over = {}) => {
  const tools = new Map();
  apply(
    { tools: { register: (x) => tools.set(x.name, x) }, systemPrompt: { section: () => {} } },
    { binPath, agentHome: "", matlabRoot: "", evalTimeoutMs: 5000, startTimeoutMs: 5000, modelTimeoutMs: 5000, maxOutputBytes: 5000, ...over },
  );
  return tools;
};

const waitGone = async (pid) => {
  for (let i = 0; i < 40 && existsSync(`/proc/${pid}`); i++) await new Promise((r) => setTimeout(r, 50));
  return !existsSync(`/proc/${pid}`);
};

test("failure payloads are sanitized (apiKey/certs/session dirs)", async (t) => {
  const fake = mkFake(t, "secrets",
    `echo 'connector apiKey=deadbeef1234 cert: ${homedir()}/.matlab-agent/sessions/s1/agent.pem' 1>&2\n` +
      "echo 'Authorization: Bearer eyJhbGciOi.abc-_123 and token = hunter2' 1>&2\n" +
      'echo \'token = "quoted secret value"\' 1>&2\n' +
      "echo 'MATLAB error: Undefined function for input arguments.' 1>&2\n" +
      "exit 1\n",
  );
  const r = await toolsWith(fake).get("list_available_matlabs").execute({}, { signal: undefined });
  assert.match(r.note, /mat exited 1/);
  assert.doesNotMatch(r.note + r.text, /deadbeef1234|hunter2|quoted secret value|eyJh|agent\.pem|\.matlab-agent/,
    "secrets must not reach the model");
  assert.match(r.note, /Undefined function/, "diagnostic text must survive sanitizing");
});

test("timeout group-kills a NON-LEADER child (not just the spawned shell)", async (t) => {
  if (!existsSync("/proc/self")) return t.skip("/proc not available on this OS");
  const pf = mkPidFile(t, "gkill");
  // sleep runs as a CHILD of the fake mat: a plain child.kill() of the leader
  // would leave it alive, so only a real group kill passes this test.
  const fake = mkFake(t, "gkill", `sleep 30 &\necho $! >"${pf}"\nwait\n`);
  await assert.rejects(
    toolsWith(fake).get("list_available_matlabs").execute({}, { signal: undefined }),
    /timed out after 5000ms \(killed\)\./, // pin the KILLED branch wording
  );
  const pid = Number(readFileSync(pf, "utf8").trim());
  assert.ok(await waitGone(pid), `group-kill must have reaped non-leader pid ${pid} (sleep)`);
});

test("timeout with ALREADY-EXITED child resolves with the captured output", async (t) => {
  // mat exited 0 but a backgrounded child still holds the stdout write end —
  // exactly mat's detached-MATLAB situation. close cannot arrive, so the
  // timer must resolve with what completed, not discard a successful call.
  const pf = mkPidFile(t, "held");
  const fake = mkFake(t, "held", `echo done\n( sleep 30 ) &\necho $! >"${pf}"\nexit 0\n`);
  const r = await toolsWith(fake).get("evaluate_matlab_code")
    .execute({ code: "disp(1)", session_id: 1 }, { signal: undefined });
  assert.equal(r.text, "done", "exited child's output must resolve, not time out: " + JSON.stringify(r));
});

test("abort AFTER spawn rejects and reaps the group", async (t) => {
  if (!existsSync("/proc/self")) return t.skip("/proc not available on this OS");
  const pf = mkPidFile(t, "abort");
  const fake = mkFake(t, "abort", `echo $$ >"${pf}"\nexec sleep 30\n`);
  const ac = new AbortController();
  const p = toolsWith(fake).get("list_available_matlabs").execute({}, { signal: ac.signal });
  // Abort only once the fake has recorded its pid: a fixed 150 ms delay races
  // a slow shell and can abort before the file exists.
  for (let i = 0; i < 40 && !existsSync(pf); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(existsSync(pf), "fake mat recorded its pid before the abort");
  ac.abort();
  await assert.rejects(p, /aborted/);
  const pid = Number(readFileSync(pf, "utf8").trim());
  assert.ok(await waitGone(pid), `abort must have reaped pid ${pid}`);
});

test("abort before spawn rejects without spawning", async () => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    toolsWith("/bin/true").get("list_available_matlabs").execute({}, { signal: ac.signal }),
    /aborted/,
  );
});

test("missing bin rejects with the build hint (error event path)", async () => {
  await assert.rejects(
    toolsWith("/definitely/not/here/mat").get("list_available_matlabs").execute({}, { signal: undefined }),
    /Failed to run .*Build it with: make -C ~\/matlab-agent build/,
  );
});

test("output cap is append-only across BOTH streams", async (t) => {
  // cap 1536: 1024 stdout bytes, then 300 ms later 1024 stderr bytes, exit 1.
  // Node fake (not sh) so the write order is deterministic — no $(seq)/
  // fractional-sleep portability race. Combined byte budget ⇒ 1024 A kept +
  // 512 B kept ⇒ cross-stream `used` accounting AND the failure-path
  // truncation marker are both pinned.
  const fake = mkFake(t, "xcap",
    'process.stdout.write("A".repeat(1024));\n' +
    'setTimeout(() => { process.stderr.write("B".repeat(1024)); process.exit(1); }, 300);\n',
    "#!/usr/bin/env node");
  const r = await toolsWith(fake, { maxOutputBytes: 1536 })
    .get("evaluate_matlab_code").execute({ code: "x", session_id: 1 }, { signal: undefined });
  assert.equal(r.text, "A".repeat(1024), "stdout must be kept whole");
  assert.match(r.note, new RegExp("B{512}(?!B)"), "stderr kept must be exactly the remaining budget");
  assert.doesNotMatch(r.note, /B{513}/, "combined budget must stop at maxOutputBytes");
  assert.match(r.note, /\[output truncated at 1536 bytes\]/, "a capped failure must say so");
});

test("output cap never splits a code point (astral-safe)", async (t) => {
  // 1022 ASCII bytes then emoji (4 bytes each) under a 1024 cap, same chunk.
  // The code-point trim loop must stop at 1022 bytes — never emit a lone
  // surrogate — where a byte-granular slice would.
  const fake = mkFake(t, "astral",
    'process.stdout.write("A".repeat(1022) + "\\u{1F600}".repeat(5));\n',
    "#!/usr/bin/env node");
  const r = await toolsWith(fake, { maxOutputBytes: 1024 })
    .get("evaluate_matlab_code").execute({ code: "x", session_id: 1 }, { signal: undefined });
  assert.equal(Buffer.byteLength(r.text, "utf8"), 1022, "cap must be hit exactly at a code-point boundary");
  assert.doesNotMatch(r.text, /[\uD800-\uDFFF]/, "no split surrogates may reach the model");
  assert.match(r.note || "", /output truncated/, "truncation must be reported");
});

test("timeout tail sanitizes BEFORE the 2000-char cut (no straddling leak)", async (t) => {
  // Node fake: prints `token = ` + 3000 S, then lives on. The timeout tail
  // takes the LAST 2000 chars — if the raw slice came first, the tail would
  // be an anchor-less 2000-S fragment that the regex cannot redact.
  const fake = mkFake(t, "straddle",
    'process.stdout.write("token = " + "S".repeat(3000));\nsetTimeout(() => {}, 30000);\n',
    "#!/usr/bin/env node");
  await assert.rejects(
    toolsWith(fake).get("evaluate_matlab_code").execute({ code: "x", session_id: 1 }, { signal: undefined }),
    (err) => {
      assert.match(err.message, /timed out after 5000ms \(killed\)\./);
      assert.doesNotMatch(err.message, /S{50,}/, "raw secret fragment must not survive the tail cut");
      assert.match(err.message, /\[redacted\]/, "the anchored secret must be redacted in the tail");
      return true;
    },
  );
});

test("tool results must be dense: no undefined-valued own properties", async (t) => {
  // The host snapshots every tool return through strict lossless-JSON rules
  // that REJECT undefined values (walkJsonValue in dsh-util-values) — a
  // `{ text, note: undefined }` shape fails as "value is not lossless JSON"
  // in the live harness even though direct execute() never notices.
  const ok = mkFake(t, "dense", "echo 'ans = 42'\nexit 0\n");
  const r = await toolsWith(ok).get("evaluate_matlab_code").execute({ code: "disp(6*7)", session_id: 1 }, { signal: undefined });
  assert.equal(r.text, "ans = 42");
  for (const tool of ["evaluate_matlab_code", "list_available_matlabs", "stop_matlab_session"]) {
    const res = await toolsWith(ok).get(tool).execute(tool === "stop_matlab_session" ? { session_id: 1 } : {}, { signal: undefined }).catch((e) => e);
    assert.ok(!(res instanceof Error) || res.message, tool);
    if (res instanceof Error) continue;
    for (const [k, v] of Object.entries(res)) {
      assert.notEqual(v, undefined, `${tool}: result.${k} must never be undefined`);
    }
  }
});

test("start with unparseable or id-less output surfaces a failure, not fake success", async (t) => {
  // exit 0 + garbage JSON: must NOT look like a clean start.
  const garbage = mkFake(t, "garbage", "echo 'MATLAB session started, definitely not json' && exit 0\n");
  const r1 = await toolsWith(garbage).get("start_matlab_session").execute({}, { signal: undefined });
  assert.match(r1.note, /non-JSON/, "unparseable start output must error: " + r1.note);
  assert.match(r1.note, /unreferenced.*list_available_matlabs/, "unparseable start must also warn about the possible orphan");

  // valid JSON but no integer session_id: started-but-unaddressable = failure.
  const noId = mkFake(t, "noid", `echo '{"response_text":"MATLAB session started.","ver_output":"MATLAB Version: 9"}' && exit 0\n`);
  const r2 = await toolsWith(noId).get("start_matlab_session").execute({}, { signal: undefined });
  assert.equal(r2.text, "", "no success text without an id");
  assert.match(r2.note, /session id.*list_available_matlabs/is, "orphan must be surfaced loudly");
  assert.equal(r2.session_id, undefined, "no session_id on failure");
});

test("truncated --json output blames the maxOutputBytes cap, not the CLI version", async (t) => {
  // Valid JSON cut mid-string by a tiny cap: the note must point at the cap
  // (the actionable fix), never misdiagnose a "newer mat CLI".
  const fake = mkFake(t, "tjson",
    'process.stdout.write(JSON.stringify({ session_id: 7, response_text: "MATLAB session started.", pad: "x".repeat(4000) }));\n',
    "#!/usr/bin/env node");
  const r = await toolsWith(fake, { maxOutputBytes: 1024 })
    .get("start_matlab_session").execute({}, { signal: undefined });
  assert.match(r.note, /maxOutputBytes cap/, "truncated JSON must name the cap: " + r.note);
  assert.doesNotMatch(r.note, /mat CLI version/, "must not misdiagnose the CLI");
});

test("lazy start emits clamped --timeout, NO --matlab_root flag, then retries", async (t) => {
  const af = join(tmpdir(), `fake-mat-${process.pid}-lazy.argv`);
  rmSync(af, { force: true });
  t.after(() => rmSync(af, { force: true }));
  // exit 3 for an unscoped eval (no session), answer a scoped eval, record the
  // full argv of the lazy start call.
  const fake = mkFake(t, "lazy",
    'case " $* " in\n' +
    '  *" start_matlab_session "*)\n' +
    '    echo "$*" >' + af + "\n" +
    `    echo '{"session_id":1,"response_text":"MATLAB session started.","ver_output":"MATLAB Version: 9.9"}'\n` +
    "    exit 0;;\n" +
    '  *" evaluate_matlab_code "*--session*) echo 42; exit 0;;\n' +
    '  *" evaluate_matlab_code "*) echo "no running sessions" 1>&2; exit 3;;\n' +
    "esac\nexit 2\n",
  );
  const r = await toolsWith(fake).get("evaluate_matlab_code").execute({ code: "disp(6*7)" }, { signal: undefined });
  assert.match(r.text, /42/, "lazy path must retry the eval on the new session");
  const argv = readFileSync(af, "utf8");
  // startTimeoutMs 5000 ⇒ clamped --timeout 5 (never the old dead 30 s floor).
  assert.match(argv, /--timeout 5(\s|$)/, "lazy start must clamp --timeout to the start budget: " + argv);
  // The flag outranks a user-exported MATLAB_ROOT in mat — it must NEVER appear.
  assert.doesNotMatch(argv, /--matlab_root/, "lazy start must rely on MATLAB_ROOT env, not the flag: " + argv);
});

test("Simulink tools register dynamically and route argv through the CLI", async (t) => {
  const log = join(tmpdir(), `satk-argv-${process.pid}-${t.name}`);
  const writeLog = (s) => writeFileSync(log, s);
  t.after(() => rmSync(log, { force: true }));
  const fake = mkFake(t, "satk", [
    `LOG='${log}'`,
    `if [ "$1" = "--json" ] && [ "$2" = "simulink_tools" ]; then`,
    `  printf '%s' '{"tools":[{"name":"model_check","title":"Check","description":"Check the model.","annotations":{"readOnlyHint":true,"idempotentHint":true},"inputSchema":{"type":"object","properties":{"model":{"type":"string","description":"model path"},"scope":{"type":"string","description":"root"},"checks":{"type":"string","description":"which"}},"required":["model","scope","checks"]}}],"signatures":{"model_check":{"function":"model_check","input":{"order":["model","scope","checks"]}}}}'`,
    `  exit 0`,
    `fi`,
    `case "$*" in`,
    `  *start_matlab_session*) echo '{"session_id":7,"response_text":"MATLAB session started (session_id: 7).","ver_output":"MATLAB Version: 26.2"}'; exit 0;;`,
    `  *model_check*)`,
    `    printf '%s\\n' "$@" >> "$LOG"`,
    `    for a in "$@"; do [ "$a" = "--session" ] && { echo "checked ok"; exit 0; }; done`,
    `    echo "no sessions running" 1>&2; exit 3;;`,
    `esac`,
    `exit 2`,
  ].join("\n"));
  writeLog("");
  const tools = toolsWith(fake);
  const t0 = tools.get("model_check");
  assert.ok(t0, "dynamic SATK tool registered from simulink_tools output");
  // Host budget must cover the lazy path like the core default-session
  // tools: probe attempt + cold boot (with start grace) + model retry
  // (see toolBudgetMs) — asserted against the same constants, not literals.
  assert.equal(t0.timeoutMs, 2 * 5000 + 5000 + START_GRACE_MS + ABORT_GRACE_MS, "satk timeoutMs = 2*model + start + graces");
  assert.equal(t0.parameters.properties.model.description, "model path");
  assert.ok(t0.parameters.required.includes("model"), "required list carried through");
  assert.equal(t0.parameters.properties.session_id.type, "integer");

  const r1 = await t0.execute({ model: "m.slx", scope: "root", checks: "all", session_id: 1 }, { signal: undefined });
  assert.equal(r1.text, "checked ok");
  assert.equal(
    readFileSync(log, "utf8").trim(),
    ["model_check", "--session", "s1", "--model", "m.slx", "--scope", "root", "--checks", "all"].join("\n"),
  );

  // Lazy path: no session_id, fake reports exit 3 → implicit start (id 7) → retry targeted.
  writeLog("");
  const r2 = await t0.execute({ model: "m.slx", scope: "root", checks: "all" }, { signal: undefined });
  assert.equal(r2.text, "checked ok");
  const blocks = readFileSync(log, "utf8").trim().split("model_check\n");
  assert.ok(blocks.at(-1).includes("--session\ns7\n"), "retry must target the lazily started session");

  // Missing required argument is a tool error, not a silent MATLAB default.
  await assert.rejects(() => t0.execute({ model: "m.slx", scope: "root" }, { signal: undefined }), /checks/);
});

test("fake without simulink_tools support registers exactly the MATLAB core 9", async (t) => {
  const fake = mkFake(t, "nosatk", `case "$*" in *simulink_tools*) exit 2;; esac\nexit 0\n`);
  const tools = toolsWith(fake);
  assert.equal(tools.size, 9);
  assert.ok(!tools.has("model_check"));
});

test("corrupt or colliding simulink_tools entries degrade to skip, never a crash", async (t) => {
  // The load boundary must survive a malformed/colliding tools.json: a throw
  // inside discoverSimulinkTools lands in apply() with no catcher and would
  // fail the whole plugin, not just the extension.
  const payload = JSON.stringify({
    tools: [
      { name: "null_order", title: "t", description: "d", inputSchema: { properties: { x: { type: "string" } } } },
      { name: "bad-order", title: "t", description: "d", inputSchema: { properties: { x: { type: "string" } } } },
      { name: "bad_order", title: "t", description: "d", inputSchema: { properties: { x: { type: "string" } } } },
      { name: "1nvalid", title: "t", description: "d", inputSchema: { properties: { x: { type: "string" } } } },
      { name: "evaluate_matlab_code", title: "t", description: "d", inputSchema: { properties: { x: { type: "string" } } } },
      { name: "needs_session", title: "t", description: "d", inputSchema: { properties: { session: { type: "string" } } } },
      { name: "needs_proto", title: "t", description: "d", inputSchema: { properties: { __proto__: { type: "string" } } } },
      { name: "obj_type", title: "t", description: "d", inputSchema: { properties: { x: { type: "object" } } } },
      { name: "int64_type", title: "t", description: "d", inputSchema: { properties: { x: { type: "int64" } } } },
      { name: "phantom_param", title: "t", description: "d", inputSchema: { properties: {} } },
      { name: "dup_order", title: "t", description: "d", inputSchema: { properties: { x: { type: "string" } } } },
      { name: "required_not_array", title: "t", description: "d", inputSchema: { properties: { x: { type: "string" } }, required: "x" } },
      { name: "constructor", title: "t", description: "d", inputSchema: { properties: { x: { type: "string" } } } },
      { name: "good_tool", title: "t", description: "d", inputSchema: { properties: { x: { type: "string" } }, required: ["x"] } },
    ],
    signatures: {
      null_order: { function: "f", input: {} },
      "bad-order": { function: "f", input: { order: ["x"] } },
      bad_order: { function: "f", input: { order: "x" } },
      "1nvalid": { function: "f", input: { order: ["x"] } },
      evaluate_matlab_code: { function: "f", input: { order: ["x"] } },
      needs_session: { function: "f", input: { order: ["session"] } },
      needs_proto: { function: "f", input: { order: ["__proto__"] } },
      obj_type: { function: "f", input: { order: ["x"] } },
      int64_type: { function: "f", input: { order: ["x"] } },
      phantom_param: { function: "f", input: { order: ["toString"] } },
      dup_order: { function: "f", input: { order: ["x", "x"] } },
      required_not_array: { function: "f", input: { order: ["x"] } },
      constructor: { function: "f", input: { order: ["x"] } },
      good_tool: { function: "good_tool", input: { order: ["x"] } },
    },
  });
  const fake = mkFake(t, "satk-corrupt", `printf '%s' '${payload.replace(/'/g, `'\\''`)}'`);
  const tools = toolsWith(fake);
  assert.ok(tools.has("good_tool"), "well-formed tool still registers");
  // A corrupt `required` list degrades to "all optional" (the CLI rejects
  // missing ordered args anyway) — registering is better than losing the tool.
  assert.ok(tools.has("required_not_array"), "corrupt required list still registers");
  assert.equal(tools.get("required_not_array").parameters.required?.length ?? 0, 0);
  // Names that only exist on Object.prototype are ordinary tools now that the
  // collision gate uses hasOwn — silent dropping was the round-8 finding.
  assert.ok(tools.has("constructor"), "prototype-named tool judged on its own shape");
  // Duplicate order keys dedup rather than panic pflag at dispatch.
  assert.equal(tools.get("dup_order").parameters.required?.length ?? 0, 0);
  for (const junk of ["null_order", "bad-order", "bad_order", "1nvalid", "needs_session", "needs_proto", "obj_type", "int64_type", "phantom_param"]) {
    assert.ok(!tools.has(junk), `${junk} must be skipped`);
  }
  // Collision with a core tool keeps the CORE definition (its argv builder),
  // never the extension's.
  assert.match(tools.get("evaluate_matlab_code").description, /Evaluate a string of MATLAB code/);
});
