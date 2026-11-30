# dsh-plugin-matlab-agent

Native MATLAB tools for DeepSeek Harness: the MATLAB MCP Core Server surface
(evaluate / check / run / test / toolboxes, plus multi-session control) exposed
as **native DSH tools** on top of the local [`mat`](../../matlab-agent) CLI.
No MCP client and no resident MCP tool schemas — each call shells out to the
`mat` binary, so the per-session prompt overhead of an MCP server disappears.

The tool names and arguments mirror upstream `matlab-mcp-server` v0.15.0, plus a
`session_id` on every session-scoped tool so several headless MATLABs can be
addressed at once.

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

## Configuration (`cordis.patch.yml`)

| Key | Default | Meaning |
|---|---|---|
| `binPath` | `~/matlab-agent/bin/mat` | mat binary |
| `agentHome` | CLI default | `MATLAB_AGENT_HOME` (registry + logs) |
| `matlabRoot` | CLI discovery | `MATLAB_ROOT` fallback |
| `evalTimeoutMs` | 120000 | per-call budget |
| `startTimeoutMs` | 300000 | cold-start budget |
| `maxOutputBytes` | 2000000 | output truncation |

## Tests

`node --test` (validates the argv builder and the full tool wiring).
