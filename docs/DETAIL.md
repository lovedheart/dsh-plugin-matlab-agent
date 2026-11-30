# MATLAB tools (mat CLI) — detail

Exposes MATLAB code execution as native DeepSeek Harness tools, backed by the
local `mat` CLI. The names and arguments follow the MATLAB MCP Core Server
v0.15.0 surface, with a `session_id` added to every session-scoped tool so
multiple MATLABs can be driven at the same time.

## What it does

- `start_matlab_session` — launch an independent headless MATLAB, returns a
  `session_id` and a `ver` summary. Set `show_desktop` for a visible MATLAB.
- `evaluate_matlab_code` — evaluate a code string; optional `project_path` (cd)
  and `capture_output`. If no session is running it starts one automatically.
- `check_matlab_code` — static analysis of a `.m` file (read-only).
- `run_matlab_file` / `run_matlab_test_file` — run a script or unit-test file.
- `detect_matlab_toolboxes` — installed MATLAB/toolbox versions.
- `list_available_matlabs` — installed MATLABs plus live sessions and their ids.
- `eval_in_matlab_session` / `stop_matlab_session` — address or release a
  specific session.

## Sessions, and no shareMATLABSession

Every MATLAB the tools use is launched and owned by `mat`; its connector is
enabled automatically at startup. **`shareMATLABSession()` is never needed, and
the tools never attach to a MATLAB you opened by hand.** Running several
MATLABs at once is the normal case: start as many as you need, see their ids
with `list_available_matlabs`, and pass `session_id` to target one. When only
one session is running, the code tools use it without an explicit `session_id`.

## Limitations

- Attaching to a pre-existing user MATLAB (`existing` mode) is out of scope —
  that is the only case that would require `shareMATLABSession`.
- Custom `--extension-file` MCP tools from upstream are not surfaced here; this
  plugin exposes only the core MATLAB surface.
- Calls are bounded by `evalTimeoutMs` / `startTimeoutMs`, and a single result
  is truncated at `maxOutputBytes`.
