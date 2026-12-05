# plecs-mcp-server

Minimal stdio MCP server that drives **PLECS Standalone** over its native XML-RPC interface.
Built specifically because no community MCP server targeted PLECS 5.0 (verified working on **PLECS 5.0.1**).

## Stack

- Node.js 24 (no Python needed)
- `@modelcontextprotocol/sdk` (MCP stdio server)
- `@foxglove/xmlrpc` (XML-RPC client — the old `xmlrpc` npm package is broken on Node 24, do NOT use it)

## How PLECS is reached

PLECS exposes an XML-RPC server on `http://localhost:1080/RPC2` (any path works).
Enable it in PLECS: `File → Preferences → General → RPC interface` (tick, port 1080), keep PLECS running.

## Install

```powershell
cd C:\SPB_Data\.openclaw\workspace\plecs-mcp-server
npm install
```

## Register with OpenClaw

```powershell
openclaw mcp add plecs --command "C:\Program Files\nodejs\node.exe" `
  --arg "C:\SPB_Data\.openclaw\workspace\plecs-mcp-server\server.js" `
  --env PLECS_HOST=localhost --env PLECS_PORT=1080
```

Verify:

```powershell
openclaw mcp doctor plecs --probe
openclaw mcp probe plecs --json
```

## Use with Claude Code

This repo ships a `.mcp.json`, so Claude Code can load the server directly:

```bash
# from this repo's root
claude mcp add plecs --scope project -- node server.js
# or use the committed .mcp.json
claude mcp list   # confirm "plecs" is loaded
claude mcp check plecs
```

A reusable **skill** (workflow for simulating without parsing `.plecs` files) lives in
`skills/plecs-mcp-simulation/` — `SKILL.md` is in the shared `SKILL.md` + YAML-frontmatter
format, so it works in Claude Code (`~/.claude/skills/` or a project `.claude/skills/`) as
well as OpenClaw. The bundled `scripts/read_outputs.py` reads RMS/max/min directly over
XML-RPC (no MCP layer) for large models that would otherwise truncate MCP responses.

## Tools exposed

| Tool | PLECS RPC |
|------|-----------|
| plecs_status | plecs.statistics |
| plecs_list_methods | system.listMethods |
| plecs_method_help | system.methodHelp |
| plecs_load / plecs_close | plecs.load / plecs.close |
| plecs_get / plecs_set | plecs.get / plecs.set |
| plecs_get_model_tree | plecs.getModelTree |
| plecs_simulate | plecs.simulate |
| plecs_analyze | plecs.analyze |
| plecs_scope | plecs.scope |
| plecs_codegen | plecs.codegen |
| plecs_rms | plecs.simulate (wrapper) |

## Token efficiency

PLECS raw waveforms are huge: a 0.03 s run is ~293k points × 6 channels = ~1.76M floats
(≈ 20–34 MB JSON, ≈ 8M tokens), and **no XML-RPC option can compress or decimate the output**
(`OutputFormat` only accepts `Plain`; `Decimation` / `OutputTimeStep` / `MaxStep` are ignored).
So never hand raw waveforms to the model:

- Use **`plecs_rms`** for RMS/mean/min/max — it computes locally inside the MCP process and returns only
  `{rms, mean, min, max, minTime, maxTime, points}` per channel (tens of tokens). Since v0.4.0 it also
  returns min/max, so you never need to pull the raw array just for extrema.
- For other post-processing (FFT/THD/custom), run a local script via `exec` (see
  `skills/plecs-mcp-simulation/scripts/read_outputs.py`) and print only the summary.
- `plecs_get` strips the ~5 MB `SystemState` blobs by default when dumping all params; pass `full=true`
  only if you really need them. Prefer `param=<name>` to read a single parameter.
- `plecs_get_model_tree` returns a compact `[{path,kind,type}]` list by default (~5k tokens vs ~250k for
  the raw tree); pass `compact=false` only when debugging. It needs the **absolute** `.plecs` path.
- `plecs_status` accepts `summary=true` and `includeLibraries=false` for a leaner payload.
- Large results are serialized compact (no indentation); small ones stay pretty.

Measured: `getModelTree` 46× smaller; raw waveform → `plecs_rms` summary ≈ 150,000× smaller.

## Env vars

- `PLECS_HOST` (default `localhost`)
- `PLECS_PORT` (default `1080`)
- `PLECS_RPC_TIMEOUT` (default `60000` ms)

## Diagnostics

```powershell
node test-connect.js   # direct XML-RPC sanity check (no MCP layer)
```

## Notes on PLECS 5.0.1 RPC

- `plecs.statistics()` returns `{ version: [5,0,1,"hash date"], models: [...], numberOfOpenModels, numberOfRunningSimulations, ... }`.
- Each model entry: `{ id, filename, library, state, age, ageSeconds, simulationResults, ... }`.
- Method list is identical to 4.x plus `plecs.getModelTree`.
- `hasServerLicense: false` is normal for Standalone (no PLECS Web Server license); the RPC interface works regardless.
