# -*- coding: utf-8 -*-
"""PLECS XML-RPC direct read: simulate and compute RMS/max/min over a window.

Usage:
    python read_outputs.py <model> <t0> <t1> [--var K=V]... [--timespan S] [--fs HZ] [--fsw HZ]

Avoids MCP response truncation for large models. PLECS must be running with
its RPC interface enabled on localhost:1080.

RMS uses uniform resampling at fs (default 20*fsw), matching plecs_rms.
max/min are taken on the raw variable-step waveform.
"""
import sys, math, argparse
import xmlrpc.client

RPC = "http://localhost:1080/RPC2"


def compute(t, v, t0, t1, fs):
    # window slice
    lo = next((i for i, x in enumerate(t) if x >= t0), 0)
    hi = len(t) - 1 - next((i for i, x in enumerate(reversed(t)) if x <= t1), 0)
    ts, vs = t[lo:hi + 1], v[lo:hi + 1]
    vmax, vmin = max(vs), min(vs)
    # uniform resample for RMS (matches plecs_rms linear-interp approach)
    dt = 1.0 / fs
    ssum, cnt, j = 0.0, 0, 0
    m = len(ts)
    tt = t0
    while tt <= t1 and j < m - 1:
        while j < m - 1 and ts[j + 1] < tt:
            j += 1
        a, b = ts[j], ts[j + 1]
        va, vb = vs[j], vs[j + 1]
        val = va + (vb - va) * (tt - a) / (b - a) if b > a else va
        ssum += val * val
        cnt += 1
        tt += dt
    rms = math.sqrt(ssum / cnt) if cnt else 0.0
    return rms, vmax, vmin


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("model")
    ap.add_argument("t0", type=float)
    ap.add_argument("t1", type=float)
    ap.add_argument("--var", action="append", default=[], help="ModelVar K=V (repeatable)")
    ap.add_argument("--timespan", type=float, default=None)
    ap.add_argument("--fs", type=float, default=None)
    ap.add_argument("--fsw", type=float, default=70000.0)
    ap.add_argument("--fs-mult", type=float, default=20.0)
    args = ap.parse_args()

    modelvars = {}
    for kv in args.var:
        k, v = kv.split("=", 1)
        try:
            modelvars[k] = float(v)
        except ValueError:
            modelvars[k] = v

    s = xmlrpc.client.ServerProxy(RPC)
    timespan = args.timespan if args.timespan else args.t1
    r = getattr(s, "plecs.simulate")(args.model, {
        "ModelVars": modelvars,
        "TimeSpan": timespan,
        "OutputFormat": "Plain",
    })
    t, values = r["Time"], r["Values"]

    fs = args.fs if args.fs else args.fsw * args.fs_mult
    for i, v in enumerate(values):
        rms, vmax, vmin = compute(t, v, args.t0, args.t1, fs)
        print("ch%d: rms=%.6f max=%.6f min=%.6f" % (i, rms, vmax, vmin))


if __name__ == "__main__":
    main()
