/**
 * dsh-plugin-matlab-agent
 *
 * Mirrors the MATLAB MCP Core Server v0.15.0 tool surface as NATIVE DSH tools,
 * backed by the local `mat` CLI (~/matlab-agent) instead of an MCP client:
 * no stdio MCP server process, no MCP argument marshalling, and one compact
 * schema per tool instead of the MCP client boilerplate.
 *
 * Tool names and argument names are the upstream MCP ones, 1:1, plus session_id
 * on every session-scoped tool so several headless MATLABs can be addressed at
 * once (upstream multi-session mode). mat owns the MATLABs it launches: sessions
 * live in its registry (~/.matlab-agent) as s1, s2, ... and are headless unless
 * start_matlab_session is called with show_desktop.
 *
 * Description provenance: ~/matlab-mcp-server (v0.15.0) internal/adaptors/mcp/
 * tools/{single,multisession}/<tool>/definition.go.
 */

import { spawn, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, resolve as resolvePath, sep } from "node:path";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";

export { apply, argvFor, argvForSatk, Config, inject, name, START_GRACE_MS, ABORT_GRACE_MS };

const name = "tool-matlab-agent";
const inject = ["tools", "systemPrompt"];

// Grace added on top of an internal `mat` timer so the CLI's own --timeout wins
// first and mat can clean up gracefully; the outer kill only reaps what stalls.
const START_GRACE_MS = 15000;

// Margin between our internal runMat timeout and the tool timeout the host
// was told about, so the "mat call timed out (killed)" message — not a bare
// host abort — explains a timeout.
const ABORT_GRACE_MS = 5000;

const Config = z.object({
  // Path of the mat binary (make -C ~/matlab-agent build). A leading ~ is expanded.
  binPath: z.string().default("~/matlab-agent/bin/mat"),
  // MATLAB_AGENT_HOME: registry + per-session cert/log dir. Empty = CLI default.
  agentHome: z.string().default(""),
  // MATLAB_ROOT fallback when a call omits matlab_root. Empty = CLI discovery.
  matlabRoot: z.string().default(""),
  // Wall-clock budget per call; cold MATLAB startup gets its own, larger
  // budget. natural().min() rejects negative/fractional/tiny values that
  // would otherwise silently disable timeouts or the output cap.
  evalTimeoutMs: z.natural().min(1000).default(120000),
  startTimeoutMs: z.natural().min(1000).default(300000),
  // Wall-clock budget for a Simulink model_* call: model_edit and model_test
  // can compile and simulate inside one call, so they get more than the
  // plain-eval budget above.
  modelTimeoutMs: z.natural().min(1000).default(600000),
  maxOutputBytes: z.natural().min(1024).default(2000000),
});

// -------------------------------------------------------------- path + env --

/** Expand a leading ~ so shipped config can stay portable (no pinned home dirs). */
function expandUser(p) {
  const s = String(p || "");
  if (s === "~") return homedir();
  if (s.startsWith("~/") || (sep !== "/" && s.startsWith("~" + sep))) return homedir() + s.slice(1);
  return s;
}

/** Env for a mat invocation: relocate state and pin MATLAB without clobbering caller env. */
function buildEnv(cfg) {
  const env = { ...process.env };
  const home = expandUser(cfg.agentHome);
  if (home) env.MATLAB_AGENT_HOME = home;
  const root = expandUser(cfg.matlabRoot);
  if (root && !env.MATLAB_ROOT) env.MATLAB_ROOT = root;
  return env;
}

const matBin = (cfg) => expandUser(cfg.binPath);

// A failing mat may print connector apiKeys, cert paths, or per-session dirs
// before it dies; failure payloads go through this before reaching the model.
// The value alternative keeps whole quoted tokens (a value may contain spaces).
const SECRET_ASSIGN =
  /\b(api[-_ ]?key|apikey|access[-_]?token|token|secret|password|passphrase)\b(["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi;
const BEARER = /\bbearer\s+[A-Za-z0-9._~+\/-]+=*/gi;
const SECRET_FILE = /[^\s"']*\.(?:pem|crt|p12)\b/gi;
const SESSION_PATH = /[^\s"']*[\\/]\.matlab-agent[\\/][^\s"']*/g;

function sanitize(text) {
  return String(text || "")
    .replace(BEARER, "Bearer [redacted]")
    .replace(SECRET_ASSIGN, "$1$2[redacted]")
    .replace(SESSION_PATH, "[session-dir]")
    .replace(SECRET_FILE, "[redacted-path]");
}

// ---------------------------------------------------------------- mat runner --

/**
 * Kill the whole mat process group. This reaps mat plus any child still
 * sharing its group; note mat launches its MATLABs with Setsid
 * (~/matlab-agent internal/session/manager.go), so a booted MATLAB is NOT in
 * mat's group and survives this on purpose — it stays addressable through the
 * registry (stop_matlab_session / doctor). That is also why the start path
 * gives mat's own --timeout a grace margin to clean up before we kill, and
 * why startSession() refuses to swallow a lost session_id.
 *
 * Skipped once the child has already exited (exitCode/signalCode set): in the
 * window between exit and the close event the pid — and thus the process
 * group id — can be recycled, and -child.pid would then signal an unrelated
 * group. The remaining check-then-kill race is tiny and just yields ESRCH.
 */
function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
}

/** Run the mat CLI: capture stdout/stderr, enforce timeout and abort. */
function runMat(bin, argv, { timeoutMs, signal, maxOutputBytes, env }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("mat call aborted."));
      return;
    }
    const child = spawn(bin, argv, {
      stdio: ["ignore", "pipe", "pipe"],
      env: env || process.env,
      detached: true,
    });
    // Decode with a stateful UTF-8 decoder: raw Buffers coerced through
    // buf + chunk would turn a multi-byte sequence straddling a chunk
    // boundary into U+FFFD. maxOutputBytes is a byte budget over BOTH
    // streams, and truncation is append-only: an overflowing stream keeps
    // every byte already captured on either side (rewriting the buffer as a
    // slice of itself silently discarded captured output below the cap).
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    // settle() destroys these read ends; a late stream error (e.g. ECONNRESET
    // on an orphaned pipe) must not surface as an uncaught exception — the
    // child.on("error") handler only covers ChildProcess errors.
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});
    const out = { stdout: "", stderr: "" };
    let used = 0;
    let truncated = false;
    const cap = (key, chunk) => {
      const room = maxOutputBytes - used;
      if (room <= 0) {
        truncated = true;
        return;
      }
      let text = chunk;
      if (Buffer.byteLength(text, "utf8") > room) {
        truncated = true;
        let bytes = 0;
        let cut = 0;
        for (const ch of text) {
          const w = Buffer.byteLength(ch, "utf8");
          if (bytes + w > room) break;
          bytes += w;
          cut += ch.length;
        }
        text = text.slice(0, cut);
      }
      out[key] += text;
      used += Buffer.byteLength(text, "utf8");
    };
    child.stdout.on("data", (d) => cap("stdout", d));
    child.stderr.on("data", (d) => cap("stderr", d));
    // Every terminal path (close, error, timeout, abort) funnels through one
    // idempotent settle, so the timer and abort listener never outlive the
    // settled promise.
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener?.("abort", onAbort);
      // Release the pipe read ends on every terminal path so a settled
      // promise never keeps the event loop interested in the child's pipes.
      // (Real mat redirects its MATLAB's stdio to per-session log files —
      // manager.go — so no MathWorks-side holder exists; this is generic
      // hygiene for any wrapper placed at binPath.)
      child.stdout.destroy();
      child.stderr.destroy();
      fn(value);
    };
    const timer = setTimeout(() => {
      // Defensive branch: if mat already exited but close has not fired —
      // only possible via a wrapper at binPath that leaks an inherited fd to
      // a surviving child — the captured payload is complete, so resolve
      // with it instead of discarding a finished, possibly successful call.
      if (child.exitCode !== null || child.signalCode !== null) {
        settle(resolve, {
          code: child.exitCode,
          signal: child.signalCode,
          stdout: out.stdout,
          stderr: out.stderr,
          truncated,
        });
        return;
      }
      killTree(child);
      // Keep the tail of whatever mat managed to print (a connector wait or
      // license error usually appears before a stall) — without it, a
      // time-out is undiagnosable. Sanitize BEFORE the tail cut: a secret
      // straddling the 2000-char boundary would lose its regex anchor and
      // leak as a raw fragment.
      const raw = ((out.stderr || "") + (out.stderr && out.stdout ? "\n" : "") + (out.stdout || "")).trim();
      const tail = sanitize(raw).slice(-2000);
      settle(reject, new Error(
        "mat call timed out after " + timeoutMs + "ms (killed)." + (tail ? " Last output: " + tail : ""),
      ));
    }, timeoutMs);
    const onAbort = () => {
      killTree(child);
      settle(reject, new Error("mat call aborted."));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", (err) => {
      // ChildProcess "error" also fires for stdio-stream failures while the
      // process keeps running: reap before settling, because settle removes
      // the only reapers (timer + abort listener).
      killTree(child);
      settle(reject, new Error(
        "Failed to run " + JSON.stringify(bin) + ": " + err.message
          + ". Build it with: make -C ~/matlab-agent build",
      ));
    });
    child.on("close", (code, sig) =>
      settle(resolve, { code, signal: sig, stdout: out.stdout, stderr: out.stderr, truncated }),
    );
  });
}

// ------------------------------------------------------------ arg building --

/** session_id (3 | "3" | "s3") -> "s3"; null when absent. */
function sessionArg(value) {
  if (value === undefined || value === null || value === "") return null;
  const m = /^s?(\d+)$/i.exec(String(value).trim());
  if (!m) throw new Error("session_id must be an integer or s<n>, got " + JSON.stringify(value) + ".");
  return "s" + m[1];
}

function requiredText(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error(label + " is required.");
  return value;
}

/** Absolute path; a leading ~ expands to home, a relative one resolves against cwd. */
function absPath(value, label) {
  const s = expandUser(requiredText(value, label));
  return isAbsolute(s) ? s : resolvePath(process.cwd(), s);
}

function optionalPath(value, label) {
  if (value === undefined || value === null || !String(value).trim()) return null;
  return absPath(value, label);
}

/**
 * Pure argv builder (argv after the binary) for one tool call. Positionals come
 * after "--" so MATLAB code or a path starting with "-" is never read as a mat
 * flag. Exported for the unit test.
 *
 * opts.maxTimeoutSecs clamps the caller-supplied start timeout: a value above
 * what the host will let the call run would make the host SIGKILL mat
 * mid-boot, before mat's own --timeout can clean up — precisely the orphan
 * window the start grace margin exists to prevent.
 */
function argvFor(tool, a, opts = {}) {
  const argv = [tool];
  // start/list are not session-scoped: never parse (or throw on) a session_id for them.
  const session =
    tool === "start_matlab_session" || tool === "list_available_matlabs"
      ? null
      : sessionArg(a.session_id);
  switch (tool) {
    case "evaluate_matlab_code": {
      if (session) argv.push("--session", session);
      const project = optionalPath(a.project_path, "project_path");
      if (project) argv.push("--project_path", project);
      argv.push("--capture_output=" + (a.capture_output === false ? "false" : "true"));
      return argv.concat(["--", requiredText(a.code, "code")]);
    }
    case "eval_in_matlab_session": {
      if (!session) throw new Error("session_id is required for eval_in_matlab_session.");
      const project = optionalPath(a.project_path, "project_path");
      if (project) argv.push("--project_path", project);
      return argv.concat(["--", session, requiredText(a.code, "code")]);
    }
    case "check_matlab_code":
    case "run_matlab_file":
    case "run_matlab_test_file":
      if (session) argv.push("--session", session);
      return argv.concat(["--", absPath(a.script_path, "script_path")]);
    case "detect_matlab_toolboxes":
      if (session) argv.push("--session", session);
      return argv;
    case "list_available_matlabs":
      return argv;
    case "start_matlab_session": {
      const root = optionalPath(a.matlab_root, "matlab_root");
      if (root) argv.push("--matlab_root", root);
      const dir = optionalPath(a.starting_dir, "starting_dir");
      if (dir) argv.push("--starting_dir", dir);
      if (a.show_desktop) argv.push("--show_desktop");
      let timeout =
        Number.isFinite(a.timeout_secs) && a.timeout_secs > 0 ? Math.max(1, Math.floor(a.timeout_secs)) : 90;
      if (Number.isFinite(opts.maxTimeoutSecs) && opts.maxTimeoutSecs > 0) {
        timeout = Math.min(timeout, Math.floor(opts.maxTimeoutSecs));
      }
      return argv.concat(["--timeout", String(timeout)]);
    }
    case "stop_matlab_session": {
      if (!session) throw new Error("session_id is required for stop_matlab_session.");
      return argv.concat(["--", session]);
    }
    default:
      throw new Error("Unknown MATLAB tool: " + String(tool));
  }
}

// ------------------------------------------------------------------- tools --

// Tools that run against "the sole running session" when session_id is omitted
// (upstream single-session semantics). start/stop/list/eval_in manage state.
const DEFAULT_SESSION_TOOLS = new Set([
  "evaluate_matlab_code",
  "check_matlab_code",
  "run_matlab_file",
  "run_matlab_test_file",
  "detect_matlab_toolboxes",
]);

/**
 * Host-side wall-clock budget per tool. It must cover the worst-case internal
 * sequence, not one mat call: a lazy-start-capable tool can spend one eval
 * timeout, then a cold MATLAB boot (with its grace margin), then the retry —
 * so the host must not abort mid-boot and SIGKILL a starting MATLAB.
 */
function toolBudgetMs(cfg, tool) {
  // Host budget = inner runMat budget + ABORT_GRACE_MS, so our own timeout
  // message (and its kill) lands before the harness aborts the tool call.
  if (tool === "start_matlab_session") return cfg.startTimeoutMs + START_GRACE_MS + ABORT_GRACE_MS;
  if (DEFAULT_SESSION_TOOLS.has(tool)) {
    return 2 * cfg.evalTimeoutMs + cfg.startTimeoutMs + START_GRACE_MS + ABORT_GRACE_MS;
  }
  return cfg.evalTimeoutMs + ABORT_GRACE_MS;
}

// Shared result shape: a model-facing text payload plus an optional note.
const OUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    text: { type: "string", required: true, description: "Primary result text (MATLAB output or status)." },
    note: { type: "string", description: "Error, truncation, or guidance when the result is not a clean success." },
    session_id: { type: "integer", description: "New session id (start_matlab_session only)." },
  },
};
const renderOut = (_args, v) => {
  const parts = [v.text];
  if (v.session_id !== undefined && v.session_id !== null) parts.push("session_id: " + v.session_id);
  if (v.note) {
    // Empty text + note is always a failure shape (start's benign ver note
    // always accompanies text); do not let it render as a plain annotation.
    parts.push((v.text ? "[note] " : "[error] ") + v.note);
  }
  return [{ type: "text", text: parts.filter(Boolean).join("\n") || "(empty)" }];
};

const TOOL_SPECS = {
  evaluate_matlab_code: {
    description:
      "Evaluate a string of MATLAB code and return the command-window output. Runs in a specific session with session_id; otherwise the sole running session. If no session is running, one is started first (that call pays MATLAB's cold start); if several are running, pass session_id.",
    parameters: {
      code: { type: "string", required: true, description: "MATLAB code to evaluate." },
      project_path: { type: "string", description: "Absolute folder to set as MATLAB's current folder (cd) before evaluating." },
      capture_output: { type: "boolean", description: "Capture command-window/figure output via the Live Editor evaluator (default true)." },
      session_id: { type: "integer", description: "Target session id (from start_matlab_session / list_available_matlabs). Omit to use the sole running session." },
    },
  },
  eval_in_matlab_session: {
    description:
      "Evaluate MATLAB code in a specific existing session identified by session_id. Do not use restoredefaultpath — it removes the connector functions and disconnects the session.",
    parameters: {
      session_id: { type: "integer", required: true, description: "The session id to evaluate in." },
      code: { type: "string", required: true, description: "MATLAB code to evaluate." },
      project_path: { type: "string", description: "Absolute folder to cd into before evaluating." },
    },
  },
  check_matlab_code: {
    description:
      "Static code analysis of a .m file: style, potential errors, deprecated functions, and best-practice violations. Read-only (does not run the file).",
    parameters: {
      script_path: { type: "string", required: true, description: "Absolute path to the .m file to analyze." },
      session_id: { type: "integer", description: "Target session; omit to use the sole running session." },
    },
  },
  run_matlab_file: {
    description: "Execute a MATLAB script (.m or .p) by absolute path and return its output.",
    parameters: {
      script_path: { type: "string", required: true, description: "Absolute path to the script to run." },
      session_id: { type: "integer", description: "Target session; omit to use the sole running session." },
    },
  },
  run_matlab_test_file: {
    description: "Run MATLAB unit tests in a file (via runtests) and return the test results.",
    parameters: {
      script_path: { type: "string", required: true, description: "Absolute path to the test file." },
      session_id: { type: "integer", description: "Target session; omit to use the sole running session." },
    },
  },
  detect_matlab_toolboxes: {
    description: "Report installed MATLAB and toolboxes, including version numbers (ver output).",
    parameters: {
      session_id: { type: "integer", description: "Target session; omit to use the sole running session." },
    },
  },
  list_available_matlabs: {
    description:
      "List installed MATLAB versions and managed sessions with their state (running/stopped) and session ids. Use it to discover session_id values.",
    parameters: {},
  },
  start_matlab_session: {
    description:
      "Start a new, independent MATLAB session and return its session_id plus a ver summary. Each call launches a fresh headless MATLAB unless show_desktop is set; no shareMATLABSession or pre-existing MATLAB is required.",
    parameters: {
      matlab_root: { type: "string", description: "MATLAB installation root to launch (default: newest discovered)." },
      starting_dir: { type: "string", description: "Working folder for the new session (default: current directory)." },
      show_desktop: { type: "boolean", description: "Open the MATLAB desktop (default false = headless -nodesktop)." },
      timeout_secs: { type: "integer", description: "Seconds to wait for MATLAB to become ready (default 90; capped at the configured start budget)." },
    },
  },
  stop_matlab_session: {
    description: "Stop a MATLAB session and release it, given its session_id.",
    parameters: {
      session_id: { type: "integer", required: true, description: "The session id to stop." },
    },
  },
};

// ---------------------------------------------------------------- simulink --

// Names we let reach defineTool / argv[0] / pflag; the four types are what
// the CLI assembler understands (tools.json properties are typed there).
const SATK_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SATK_PARAM_TYPES = new Set(["string", "number", "integer", "boolean"]);

/**
 * Upstream ships the Simulink tools as a tools-file extension: a JSON pair of
 * {tools: MCP definitions, signatures: {function, input.order}} resolved by
 * the MCP server into a positional MATLAB call. We read the same file through
 * `mat simulink_tools --json` (the CLI owns discovery and version selection),
 * so tool names, descriptions, schemas and annotations stay MathWorks-authored
 * instead of hand-copied. Returns [] when the toolbox is not installed — the
 * plugin then stays exactly the MATLAB core surface.
 */
function discoverSimulinkTools(cfg) {
  let res;
  try {
    res = spawnSync(matBin(cfg), ["--json", "simulink_tools"], {
      encoding: "utf8",
      env: buildEnv(cfg),
      timeout: 30000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch {
    return [];
  }
  if (!res || res.status !== 0) return [];
  const parsed = parseJson(res.stdout || "");
  if (!parsed || !Array.isArray(parsed.tools)) return [];
  const out = [];
  for (const def of parsed.tools) {
    const sig = (parsed.signatures || {})[def && def.name];
    const props = def && def.inputSchema && def.inputSchema.properties;
    if (!sig || !props || typeof props !== "object") continue;
    // A corrupt tools.json (junk name, inherited-member reads, missing or
    // typed-wrong order, non-array required, out-of-tree schema type) must
    // degrade to "skip this tool", never crash plugin load: a throw here
    // lands in apply() with no catcher and takes down the WHOLE plugin.
    // The type allowlist is the load-bearing one: `type` survives the CLI's
    // typed round-trip as a plain string, and defineTool's strict compiler
    // throws on "object"/"int64"/"String"/…
    if (typeof def.name !== "string" || !SATK_NAME_RE.test(def.name)) continue;
    if (Object.hasOwn(TOOL_SPECS, def.name) || out.some((e) => e.name === def.name)) continue;
    const rawOrder = sig.input && sig.input.order;
    if (!Array.isArray(rawOrder) || !rawOrder.every((k) => typeof k === "string" && SATK_NAME_RE.test(k))) continue;
    // session_id is OUR session selector, session is the CLI's own --session
    // flag (pflag redefinition panics; last-wins would hijack the session),
    // and __proto__ would pollute the parameters object. Duplicates in the
    // order would panic the CLI's pflag registration.
    const order = [...new Set(rawOrder)];
    if (order.some((k) => k === "session_id" || k === "session" || k === "__proto__")) continue;
    const required = Array.isArray(def.inputSchema.required) ? def.inputSchema.required : [];
    const parameters = {};
    let usable = true;
    for (const key of order) {
      if (!Object.hasOwn(props, key)) {
        usable = false; // constructor/toString on the chain are not real params
        break;
      }
      const p = props[key];
      const type = p.type === undefined || p.type === null || p.type === "" ? "string" : p.type;
      if (!SATK_PARAM_TYPES.has(type)) {
        usable = false;
        break;
      }
      // defineTool's strict compiler rejects required:false — declare it
      // only when true, same dense-field convention as tool results.
      parameters[key] = { type, description: typeof p.description === "string" ? p.description : "" };
      if (required.includes(key)) parameters[key].required = true;
    }
    if (!usable) continue;
    out.push({
      name: def.name,
      spec: { description: typeof def.description === "string" && def.description ? def.description : def.name, parameters },
      signature: { function: typeof sig.function === "string" && sig.function ? sig.function : def.name, input: { order } },
    });
  }
  return out;
}

/**
 * argv for one Simulink call: every argument the signature orders is passed
 * explicitly (matching upstream's flag-free positional assembler) as a string,
 * since all SATK schema types are string/number/integer/boolean and mat
 * re-parses them. Args the signature does not order are dropped, never guessed.
 */
function argvForSatk(entry, a) {
  const argv = [entry.name];
  const session = sessionArg(a.session_id);
  if (session) argv.push("--session", session);
  for (const key of entry.signature.input.order) {
    if (a[key] === undefined || a[key] === null) {
      throw new Error("Missing required argument \"" + key + "\" for " + entry.name + ".");
    }
    argv.push("--" + key, String(a[key]));
  }
  return argv;
}



function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Spawn one headless session and return its parsed result (used for lazy
 * start). Goes through the same argvFor() contract as direct calls and throws
 * unless a usable session_id came back — a silently dropped id would leave an
 * orphaned MATLAB that no one can address or stop.
 */
async function startSession(cfg, exec) {
  const maxSecs = Math.max(1, Math.floor(cfg.startTimeoutMs / 1000));
  // Deliberately no matlab_root flag: the flag outranks a user-exported
  // MATLAB_ROOT in mat (manager.go Start prefers req.MATLABRoot over
  // discovery; matlab.go pins discovery on MATLAB_ROOT), so passing it here
  // would boot a different MATLAB than a direct call that omits the arg.
  // buildEnv is the single source of truth: it exports MATLAB_ROOT only when
  // the user has not already set it.
  const argv = argvFor("start_matlab_session", { timeout_secs: maxSecs }, { maxTimeoutSecs: maxSecs });
  argv.unshift("--json");
  const res = await runMat(matBin(cfg), argv, {
    // Grace margin so the CLI's own --timeout fires first and mat can tear
    // down gracefully; the outer group-kill only reaps a stalled start.
    timeoutMs: cfg.startTimeoutMs + START_GRACE_MS,
    signal: exec?.signal,
    maxOutputBytes: cfg.maxOutputBytes,
    env: buildEnv(cfg),
  });
  if (res.code !== 0) {
    throw new Error("Could not start a MATLAB session: " + sanitize(res.stderr || res.stdout || "mat exited " + res.code));
  }
  const parsed = parseJson(res.stdout);
  if (!parsed) {
    throw new Error(
      "Started a MATLAB session but could not parse its response (" +
        (res.truncated
          ? "output truncated at " + cfg.maxOutputBytes + " bytes — raise maxOutputBytes in the plugin config"
          : "non-JSON mat output") +
        "). One MATLAB may now be running unreferenced: run list_available_matlabs and either stop_matlab_session the orphan or reuse its id.",
    );
  }
  if (!Number.isInteger(parsed.session_id)) {
    throw new Error(
      "Started a MATLAB session but could not read its session_id (JSON without session_id)." +
        " One MATLAB may now be running unreferenced: run list_available_matlabs and either stop_matlab_session the orphan or reuse its id.",
    );
  }
  return parsed;
}

/**
 * Execute one tool: build argv, run mat, lazily start a session on demand, and
 * map the CLI result to the shared { text, note, session_id } shape.
 * satkEntry (when set) carries a Simulink extension definition + signature;
 * its argv/budget/lazy paths replace the static TOOL_SPECS ones.
 */
async function runTool(cfg, tool, args, exec, satkEntry) {
  const env = buildEnv(cfg);
  const bin = matBin(cfg);
  const jsonTool = tool === "start_matlab_session" || tool === "list_available_matlabs";
  // Inner budgets; the host budget (toolBudgetMs) carries an extra margin on
  // top so our own kill message, not a bare host abort, explains a timeout.
  let budget = cfg.evalTimeoutMs;
  if (tool === "start_matlab_session") budget = cfg.startTimeoutMs + START_GRACE_MS;
  else if (satkEntry) budget = cfg.modelTimeoutMs;

  const invoke = async (a) => {
    const argv = satkEntry
      ? argvForSatk(satkEntry, a)
      : argvFor(tool, a, { maxTimeoutSecs: Math.floor(cfg.startTimeoutMs / 1000) });
    if (jsonTool) argv.unshift("--json");
    return runMat(bin, argv, { timeoutMs: budget, signal: exec?.signal, maxOutputBytes: cfg.maxOutputBytes, env });
  };

  let res = await invoke(args);

  // Lazy start: a default-session tool with no running session (exit 3, not a
  // "multiple sessions" ambiguity) boots one and retries — matching upstream's
  // lazy MATLAB startup, and still never needing shareMATLABSession.
  if (res.code === 3 && (DEFAULT_SESSION_TOOLS.has(tool) || satkEntry) && sessionArg(args.session_id) === null) {
    if (/multiple sessions/i.test((res.stderr || "") + "\n" + (res.stdout || ""))) {
      return {
        text: "",
        note: "Multiple MATLAB sessions are running. Re-run with session_id set (see list_available_matlabs).",
      };
    }
    // startSession() throws unless the new session came back with an id, so a
    // half-started MATLAB can never be left running behind a stale exit-3 error.
    const started = await startSession(cfg, exec);
    res = await invoke({ ...args, session_id: started.session_id });
  }

  const stdout = (res.stdout || "").trim();
  const stderr = (res.stderr || "").trim();

  if (jsonTool && res.code === 0) {
    const parsed = parseJson(stdout);
    if (!parsed) {
      // Never report success on unparseable CLI output — it would masquerade
      // as "no installations/sessions" and hide a broken or newer mat CLI.
      // A truncated payload is the other cause: say so, or the model blames
      // the CLI version instead of the cap.
      return {
        text: "",
        note: "Unexpected non-JSON response from " + tool +
          (res.truncated ? "; the output hit the maxOutputBytes cap — raise it in the plugin config." : "; check the mat CLI version.") +
          // Exit-0-but-unparseable on start plausibly means MATLAB booted and
          // its id was lost in the garble — same orphan warning as the other
          // unaddressable-start paths.
          (tool === "start_matlab_session"
            ? " A MATLAB may now be running unreferenced: run list_available_matlabs and stop or reuse it."
            : ""),
      };
    }
    if (tool === "start_matlab_session") {
      // Keep the start result small: just the MATLAB version line. The full
      // toolbox inventory belongs to detect_matlab_toolboxes, not here.
      const verLine = (parsed.ver_output || "").split("\n").find((l) => l.includes("MATLAB Version:"));
      if (!Number.isInteger(parsed.session_id)) {
        // Same rule as startSession(): started-but-unaddressable is a failure,
        // not a success with a warning — the orphan must surface loudly.
        return {
          text: "",
          note:
            "MATLAB may have started, but no session id came back. Run list_available_matlabs and stop or reuse the unexpected session (mat doctor --prune also reaps it)." +
            (verLine ? "\n" + verLine.trim() : ""),
        };
      }
      const ok = {
        // No raw-stdout passthrough beyond the known fields: they can carry connector apiKey / cert paths.
        text: parsed.response_text || "MATLAB session started (session_id: " + parsed.session_id + ").",
        session_id: parsed.session_id,
      };
      // The host snapshots tool output with strict lossless-JSON rules that
      // REJECT undefined-valued properties: attach optional fields only when set.
      if (verLine) ok.note = verLine.trim();
      return ok;
    }
    // list_available_matlabs: keep only actionable fields — never expose the
    // per-session connector apiKey, cert path, or working/session dir.
    const envs = (parsed.available_matlabs || []).map((e) => `${e.version}  ${e.matlab_root}`);
    const sessions = (parsed.sessions || []).map(
      (s) => `s${s.id}  ${s.state}  pid=${s.pid}  matlab=${s.matlabRoot || "?"}  since=${s.startedAt || "?"}`,
    );
    const lines = envs.concat(sessions);
    return { text: lines.length ? lines.join("\n") : "no MATLAB installations or sessions" };
  }
  if (res.code !== 0) {
    // Failure payloads are sanitized: a failing mat can print connector
    // credentials, cert paths, or session dirs before it exits. code is null
    // when mat died from a signal rather than exit()ing.
    const why = res.code === null ? "killed by " + (res.signal || "signal") : "exited " + res.code;
    // A truncated failure payload must say so — a cut-off stack trace must
    // not read as the complete error.
    return {
      text: sanitize(stdout),
      note: "mat " + why + ": " + (sanitize(stderr) || "see the MATLAB session logs")
        + (res.truncated ? " [output truncated at " + cfg.maxOutputBytes + " bytes]" : ""),
    };
  }
  const ok = { text: stdout || "(no output)" };
  if (res.truncated) ok.note = "output truncated (" + cfg.maxOutputBytes + " bytes)";
  return ok;
}

function apply(ctx, config) {
  const cfg = config;
  const simulink = discoverSimulinkTools(cfg);

  const satkNote = simulink.length
    ? " The installed Simulink Agentic Toolkit adds these tools for models in those sessions (" +
      simulink.map((e) => e.name).join(", ") +
      "): read before editing, model_check after every edit, model_test to verify; they get a dedicated model timeout."
    : " Simulink model tools are not installed on this box (Simulink Agentic Toolkit absent): MATLAB work only.";
  ctx.systemPrompt.section({
    name: "tool:matlab",
    order: 112,
    text:
      "The MATLAB tools run MATLAB code through a local, token-lean CLI (no MCP). start_matlab_session launches an independent headless session and returns its session_id. evaluate_matlab_code / check_matlab_code / run_matlab_file / run_matlab_test_file / detect_matlab_toolboxes run against the sole running session, or a chosen one via session_id; if none is running they implicitly start one (that first call pays MATLAB's cold start), and if several are running they refuse until you pass session_id. Running several MATLABs at once is the norm — use list_available_matlabs to see live session ids, and stop_matlab_session to release one. MATLABs the tools launch never require shareMATLABSession(); that command only matters for attaching to a MATLAB the user opened by hand, which these tools do not do." +
      satkNote,
  });

  for (const [tool, spec] of Object.entries(TOOL_SPECS)) {
    ctx.tools.register(
      defineTool({
        name: tool,
        description: spec.description,
        parameters: spec.parameters,
        output: { schema: OUT_SCHEMA, render: renderOut },
        timeoutMs: toolBudgetMs(cfg, tool),
        isConcurrencySafe: (a) => !!a.session_id,
        async execute(args, exec) {
          return runTool(cfg, tool, args || {}, exec);
        },
      }),
    );
  }

  for (const entry of simulink) {
    const parameters = { ...entry.spec.parameters };
    parameters.session_id = {
      type: "integer",
      description: "Target MATLAB session holding the model; omit to use the sole running session.",
    };
    ctx.tools.register(
      defineTool({
        name: entry.name,
        description: entry.spec.description,
        parameters,
        output: { schema: OUT_SCHEMA, render: renderOut },
        // satk tools lazy-start exactly like the DEFAULT_SESSION_TOOLS, so
        // the host budget mirrors toolBudgetMs's shape: the exit-3 probe
        // attempt (its own modelTimeoutMs timer) + cold boot with its grace
        // + the real retry call. A single modelTimeoutMs here would let the
        // host SIGKILL a slow probe mid-boot.
        timeoutMs: 2 * cfg.modelTimeoutMs + cfg.startTimeoutMs + START_GRACE_MS + ABORT_GRACE_MS,
        // Same rule as the core tools: without session_id a call may lazy-start
        // a MATLAB, which mutates shared session state.
        isConcurrencySafe: (a) => !!a.session_id,
        async execute(args, exec) {
          return runTool(cfg, entry.name, args || {}, exec, entry);
        },
      }),
    );
  }

  console.log(
    "[dsh-plugin-matlab-agent] loaded — registered " +
      Object.keys(TOOL_SPECS).length +
      " MATLAB tools" +
      (simulink.length ? " + " + simulink.length + " Simulink Agentic Toolkit tools" : " (Simulink tools not installed)") +
      " (bin=" +
      matBin(cfg) +
      ")",
  );
}

