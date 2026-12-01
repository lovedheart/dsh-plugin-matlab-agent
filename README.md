# dsh-plugin-matlab-agent

Native MATLAB tools for DeepSeek Harness: the MATLAB MCP Core Server surface
(evaluate / check / run / test / toolboxes, plus multi-session control) exposed
as **native DSH tools** on top of the local [`mat`](../../matlab-agent) CLI.
No MCP client and no resident MCP tool schemas — each call shells out to the
`mat` binary, so the per-session prompt overhead of an MCP server disappears.

The tool names and arguments mirror upstream `matlab-mcp-server` v0.15.0, plus a
`session_id` on every session-scoped tool so several headless MATLABs can be
addressed at once. When the [Simulink Agentic
Toolkit](https://github.com/matlab/simulink-agentic-toolkit) is installed, it is
fully compatible: all nine `model_*` tools (read/edit/check/test a model,
headless) register automatically — see below.

## Sessions

There is no implicit MATLAB. Call `start_matlab_session` to launch an
independent headless MATLAB (returns a `session_id`); the code tools then run in
the sole running session, or a specific one via `session_id`. `mat` launches and
owns every MATLAB it talks to, so **no `shareMATLABSession()` and no attach to a
user-opened MATLAB is involved** — that upstream mode is intentionally out of
scope here. Running several MATLABs concurrently is the normal case.

## Requirements

- The `mat` CLI built and reachable (`make -C ~/matlab-agent build`), or set
  `binPath` in this bundle's config.
- A MATLAB install (R2023a+ recommended); pin with `matlabRoot` config or
  `MATLAB_ROOT`.

## Simulink Agentic Toolkit (optional extension)

If the [Simulink Agentic Toolkit](https://github.com/matlab/simulink-agentic-toolkit)
toolbox is installed for the MATLAB that `mat` launches, its nine `model_*`
tools (`model_overview` / `model_read` / `model_edit` / `model_check` /
`model_read_diagnostics` / `model_test` / `model_query_params` /
`model_resolve_params` / `model_scan`) register **automatically** as native
tools alongside the MATLAB core set. The plugin reads `mat simulink_tools` at
load time (upstream's tools-file extension contract), so tool names,
descriptions, schemas and `annotations` stay MathWorks-authored and track the
installed toolbox version; nothing to configure or restart when the toolbox
appears or updates. Without the toolbox the plugin is unchanged — MATLAB core
only. The tools run headless: the same registry sessions as the core tools, no
MCP server and no `shareMATLABSession`.

| Key | Default | Meaning |
|---|---|---|
| `modelTimeoutMs` | 600000 | per-call budget for `model_*` (compile + simulate inside one call) |

## Configuration (`cordis.patch.yml`)

| Key | Default | Meaning |
|---|---|---|
| `binPath` | `~/matlab-agent/bin/mat` | mat binary |
| `agentHome` | CLI default | `MATLAB_AGENT_HOME` (registry + logs) |
| `matlabRoot` | CLI discovery | `MATLAB_ROOT` fallback |
| `evalTimeoutMs` | 120000 | per-call budget |
| `startTimeoutMs` | 300000 | cold-start budget |
| `modelTimeoutMs` | 600000 | per-call budget for Simulink `model_*` tools |
| `maxOutputBytes` | 2000000 | output truncation |

## Tests

`node --test` (validates the argv builder and the full tool wiring).
