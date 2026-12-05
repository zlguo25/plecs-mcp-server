import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { XmlRpcClient } from "@foxglove/xmlrpc";

const HOST = process.env.PLECS_HOST || "localhost";
const PORT = parseInt(process.env.PLECS_PORT || "1080", 10);
const TIMEOUT_MS = parseInt(process.env.PLECS_RPC_TIMEOUT || "60000", 10);

const client = new XmlRpcClient(`http://${HOST}:${PORT}/RPC2`);

// Promise-based XML-RPC call with a timeout.
function rpc(method, params = []) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`RPC timeout after ${TIMEOUT_MS}ms: ${method}`)),
      TIMEOUT_MS
    );
    client
      .methodCall(method, params)
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      })
      .catch((e) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      });
  });
}

function json(v) {
  const compact = JSON.stringify(v);
  // Keep small payloads pretty; emit large ones compact to save tokens.
  return compact.length <= 4000 ? JSON.stringify(v, null, 2) : compact;
}

// Parse a JSON string into an object; on failure return a fallback.
function parseOpts(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return raw; // pass through as-is (e.g. a plain string)
  }
}

function parseArgs(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [v];
  } catch {
    return [raw];
  }
}

// Accurate RMS from variable-step solver data: uniformly resample (linear
// interpolation) onto a grid at rate fs, then sqrt(mean(v^2)). Uniform
// resampling low-passes out the sub-sample-interval switching spikes that
// inflate the raw trapezoidal RMS computed on non-uniform solver data.
function rmsFromVarStep(t, v, tStart, tEnd, fs) {
  const dt = 1 / fs;
  const n = Math.round((tEnd - tStart) / dt) + 1;
  let sum = 0, sum2 = 0, i = 0;
  for (let k = 0; k < n; k++) {
    const tq = tStart + k * dt;
    while (i < t.length - 1 && t[i + 1] < tq) i++;
    let val;
    if (i >= t.length - 1) {
      val = v[v.length - 1];
    } else {
      const f = (tq - t[i]) / (t[i + 1] - t[i]);
      val = v[i] + f * (v[i + 1] - v[i]); // linear interp (exact for piecewise-linear)
    }
    sum += val;
    sum2 += val * val;
  }
  return { rms: Math.sqrt(sum2 / n), mean: sum / n, points: n };
}

const server = new McpServer({ name: "plecs-mcp", version: "0.4.0" });

// Run a tool and always return a clean text result (never throw).
async function tool(fn) {
  try {
    const result = await fn();
    return { content: [{ type: "text", text: json(result) }] };
  } catch (e) {
    return {
      isError: true,
      content: [{ type: "text", text: `RPC error: ${e && e.message ? e.message : String(e)}` }],
    };
  }
}

server.registerTool(
  "plecs_status",
  {
    description:
      "Check connection to PLECS. Calls plecs.statistics() to return the PLECS version and the list of currently open models. Use this first to confirm PLECS is running with its RPC interface enabled. Options: summary=true returns only {id,state,library} per model; includeLibraries=false hides library models.",
    inputSchema: {
      summary: z.boolean().optional().describe("Default false. true = version + per-model {id,state,library} only (token-lean)"),
      includeLibraries: z.boolean().optional().describe("Default true. false = omit library models"),
    },
  },
  async ({ summary, includeLibraries }) =>
    tool(async () => {
      const st = await rpc("plecs.statistics", []);
      if (!summary && includeLibraries !== false) return { statistics: st };
      const models = (st.models || [])
        .filter((m) => includeLibraries !== false || !m.library)
        .map((m) => (summary ? { id: m.id, state: m.state, library: !!m.library } : m));
      return { statistics: { ...st, models } };
    })
);

server.registerTool(
  "plecs_list_methods",
  {
    description:
      "List every XML-RPC method PLECS currently exposes (system.listMethods). Useful for discovering version-specific methods.",
    inputSchema: {},
  },
  async () => tool(async () => ({ methods: await rpc("system.listMethods", []) }))
);

server.registerTool(
  "plecs_method_help",
  {
    description:
      "Get PLECS' own help text for one XML-RPC method (system.methodHelp).",
    inputSchema: { method: z.string().describe("RPC method name, e.g. 'plecs.simulate'") },
  },
  async ({ method }) => tool(async () => await rpc("system.methodHelp", [method]))
);

server.registerTool(
  "plecs_load",
  {
    description:
      "Open a .plecs model file in PLECS (plecs.load). Pass the absolute path to the file. Returns PLECS' raw load result.",
    inputSchema: { path: z.string().describe("Absolute path to a .plecs model file") },
  },
  async ({ path }) => tool(async () => await rpc("plecs.load", [path]))
);

server.registerTool(
  "plecs_close",
  {
    description:
      "Close an open model by name (plecs.close). Does not save. Use the model name exactly as shown by plecs_status.",
    inputSchema: { model: z.string().describe("Model name as shown by plecs_status") },
  },
  async ({ model }) => tool(async () => await rpc("plecs.close", [model]))
);

server.registerTool(
  "plecs_get",
  {
    description:
      "Read a parameter from a model (plecs.get). path uses '/' separated levels, e.g. 'BuckConv/L1' or just 'BuckConv' for model-level params. Leave param empty to read all parameters.",
    inputSchema: {
      path: z.string().describe("Component path, e.g. 'BuckConv/L1'"),
      param: z.string().optional().describe("Parameter name; empty = all"),
      full: z.boolean().optional().describe("When dumping all params, include heavy SystemState blobs (default false)"),
    },
  },
  async ({ path, param, full }) =>
    tool(async () => {
      const res = await rpc("plecs.get", [path, param || ""]);
      if (param || full || !res || typeof res !== "object" || Array.isArray(res)) return res;
      const out = { ...res };
      for (const k of ["SystemState", "StoredSystemState", "CodeGenInliningExceptions"]) {
        if (k in out) {
          const n = JSON.stringify(out[k]).length;
          out[k] = `[omitted ${n} chars; pass full=true to include]`;
        }
      }
      return out;
    })
);

server.registerTool(
  "plecs_set",
  {
    description:
      "Set a parameter on a model (plecs.set). Change is in-memory only (does not write to disk).",
    inputSchema: {
      path: z.string().describe("Component path, e.g. 'BuckConv/L1'"),
      param: z.string().describe("Parameter name, e.g. 'L'"),
      value: z.string().describe("New value as a string, e.g. '1e-4'"),
    },
  },
  async ({ path, param, value }) => tool(async () => await rpc("plecs.set", [path, param, value]))
);

server.registerTool(
  "plecs_get_model_tree",
  {
    description:
      "Get the component tree of an open model (plecs.getModelTree). Needs the ABSOLUTE path of the .plecs file. By default returns a compact flat list [{path,kind,type}] that omits noisy property/parameter/connection nodes; pass compact=false for the raw ~1 MB tree. Use it to discover component paths and Output ports before plecs_get/plecs_set.",
    inputSchema: {
      model: z.string().describe("Absolute path to the .plecs file (getModelTree requires an absolute path)"),
      compact: z.boolean().optional().describe("Default true: flat {path,kind,type} list. false: raw tree"),
    },
  },
  async ({ model, compact }) =>
    tool(async () => {
      const raw = await rpc("plecs.getModelTree", [model]);
      if (compact === false) return raw;
      let tree;
      try {
        const txt =
          Buffer.isBuffer(raw) ? raw.toString("utf8")
          : typeof raw === "string" ? raw
          : raw && Array.isArray(raw.data) ? Buffer.from(raw.data).toString("utf8")
          : JSON.stringify(raw);
        tree = JSON.parse(txt);
      } catch {
        return raw;
      }
      const SKIP = new Set(["property", "parameter", "connection", "setting", "terminal", "scopePlot", "scopeFourierPlot"]);
      const flat = [];
      (function walk(node, prefix) {
        const name = node.name ?? "";
        const kind = node.kind ?? "";
        const type = node.type ?? "";
        const p = prefix ? prefix + "/" + name : name;
        if (!SKIP.has(kind)) flat.push({ path: p, kind, type });
        for (const c of node.children || []) walk(c, p);
      })(tree, "");
      return { count: flat.length, nodes: flat };
    })
);

server.registerTool(
  "plecs_simulate",
  {
    description:
      "Run a time-domain simulation (plecs.simulate). model is the open model name. opts is a JSON object, e.g. {\"ModelVars\":{\"Vin\":48},\"TimeSpan\":0.005,\"SolverOpts\":{\"Solver\":\"radau\"},\"OutputFormat\":\"Plain\"}. Blocking call; returns PLECS' raw result.",
    inputSchema: {
      model: z.string().describe("Open model name"),
      opts: z.string().optional().describe("JSON object of simulation options"),
    },
  },
  async ({ model, opts }) =>
    tool(async () => await rpc("plecs.simulate", [model, parseOpts(opts, {})]))
);

server.registerTool(
  "plecs_analyze",
  {
    description:
      "Run a frequency/steady-state analysis (plecs.analyze). analysis is the analysis name exactly as defined in the model's Analysis Tools (e.g. 'ACSweep'). opts is a JSON object, e.g. {\"AnalysisOpts\":{\"FrequencyRange\":[10,100000],\"NumPoints\":50,\"Perturbation\":\"Pert\",\"Response\":\"Resp\"}}.",
    inputSchema: {
      model: z.string().describe("Open model name"),
      analysis: z.string().describe("Analysis name as defined in the model"),
      opts: z.string().optional().describe("JSON object of analysis options"),
    },
  },
  async ({ model, analysis, opts }) =>
    tool(async () => await rpc("plecs.analyze", [model, analysis, parseOpts(opts, {})]))
);

server.registerTool(
  "plecs_scope",
  {
    description:
      "Control a Scope block (plecs.scope). command is one of ClearTraces / HoldTrace / RemoveTrace / SaveTraces / LoadTraces. args is a JSON array of command arguments, e.g. '[\"C:/out/wave.trace\"]' for SaveTraces.",
    inputSchema: {
      scope: z.string().describe("Scope path, e.g. 'BuckConv/Scope'"),
      command: z.string().describe("Scope command name"),
      args: z.string().optional().describe("JSON array of command arguments"),
    },
  },
  async ({ scope, command, args }) =>
    tool(async () => await rpc("plecs.scope", [scope, command, parseArgs(args)]))
);

server.registerTool(
  "plecs_codegen",
  {
    description:
      "Trigger code generation for a model (plecs.codegen). opts is a JSON object, e.g. {\"GenerateCode\":true,\"BuildCode\":true}.",
    inputSchema: {
      model: z.string().describe("Open model name"),
      opts: z.string().optional().describe("JSON object of codegen options"),
    },
  },
  async ({ model, opts }) =>
    tool(async () => await rpc("plecs.codegen", [model, parseOpts(opts, {})]))
);

server.registerTool(
  "plecs_rms",
  {
    description:
      "Run a time-domain simulation and compute accurate RMS + mean of each output channel. Uses uniform resampling (default 20x the switching frequency fsw) to reject the high-frequency switching spikes that inflate RMS when computed directly on raw variable-step solver data. One call: runs simulate internally and returns compact {rms, mean, min, max, minTime, maxTime} per channel (no huge data dump).",
    inputSchema: {
      model: z.string().describe("Open model name"),
      opts: z.string().optional().describe("JSON simulation options, e.g. {\"ModelVars\":{\"Pref\":11000},\"TimeSpan\":0.12}"),
      window: z.string().optional().describe("JSON array [tStart, tEnd] in seconds; default = full simulated span"),
      fs: z.number().optional().describe("Resampling frequency in Hz; overrides fsw/fs_mult"),
      fsw: z.number().optional().describe("Switching frequency in Hz; used to pick fs = fs_mult * fsw"),
      fs_mult: z.number().optional().describe("Resampling rate as a multiple of fsw (default 20)"),
    },
  },
  async ({ model, opts, window, fs, fsw, fs_mult }) =>
    tool(async () => {
      const res = await rpc("plecs.simulate", [model, parseOpts(opts, {})]);
      const time = res.Time;
      const values = res.Values ?? {};
      if (!Array.isArray(time) || time.length < 2) {
        return { error: "no output data (does the model have a top-level Outport?)", channels: {} };
      }
      let tStart = time[0], tEnd = time[time.length - 1];
      if (window) {
        const w = JSON.parse(window);
        if (Array.isArray(w) && w.length >= 2) { tStart = w[0]; tEnd = w[1]; }
      }
      let Fs = fs;
      if (!Fs) {
        let Fsw = fsw;
        if (!Fsw) {
          try {
            const init = await rpc("plecs.get", [model, "InitializationCommands"]);
            const m = /fsw\s*=\s*([0-9.eE+\-]+)/.exec(String(init));
            if (m) Fsw = parseFloat(m[1]);
          } catch { /* ignore */ }
        }
        if (!Fsw) Fsw = 70e3;
        Fs = (fs_mult ?? 20) * Fsw;
      }
      // Window index bounds for raw min/max (extrema kept on the raw waveform).
      let lo = 0;
      while (lo < time.length && time[lo] < tStart) lo++;
      let hi = time.length - 1;
      while (hi >= 0 && time[hi] > tEnd) hi--;
      const channels = {};
      for (const ch of Object.keys(values)) {
        const arr = values[ch];
        if (!Array.isArray(arr) || arr.length < 2) continue;
        const r = rmsFromVarStep(time, arr, tStart, tEnd, Fs);
        let mn = Infinity, mx = -Infinity, mnT = null, mxT = null;
        for (let i = lo; i <= hi; i++) {
          const x = arr[i];
          if (x < mn) { mn = x; mnT = time[i]; }
          if (x > mx) { mx = x; mxT = time[i]; }
        }
        channels[ch] = {
          rms: Number(r.rms.toFixed(6)),
          mean: Number(r.mean.toFixed(6)),
          min: Number(mn.toFixed(6)),
          max: Number(mx.toFixed(6)),
          minTime: mnT,
          maxTime: mxT,
          points: r.points,
        };
      }
      return { fs: Fs, window: [tStart, tEnd], channels };
    })
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[plecs-mcp] connected to PLECS XML-RPC at ${HOST}:${PORT}`);
}

main().catch((e) => {
  console.error("[plecs-mcp] fatal:", e && e.message ? e.message : e);
  process.exit(1);
});
