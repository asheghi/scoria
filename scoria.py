#!/usr/bin/env python3
"""Scoria: a live dashboard for llama.cpp-compatible servers, with GPU telemetry.

One file, Python 3.9+ standard library only. It polls a llama-server's /metrics,
/slots and /props, samples the GPUs (amd-smi, nvidia-smi or the amdgpu sysfs),
reads the host's CPU and memory, optionally tails the server log and the kernel
log, and serves the web UI and one JSON endpoint (/api/state) that the page polls.
"""

import argparse
import collections
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VERSION = "0.1.0"
HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(HERE, "web")
RATE_WINDOW = 3.0  # seconds the live rates are averaged over
HISTORY = 600  # one-second samples kept for the charts (10 minutes)


def now():
    return time.time()


# ---------------------------------------------------------------- Prometheus text

_PROM_LINE = re.compile(r'^([A-Za-z_:][A-Za-z0-9_:]*)(\{([^}]*)\})?\s+(\S+)')
_PROM_LABEL = re.compile(r'(\w+)="((?:[^"\\]|\\.)*)"')


def parse_prom(text):
    """name -> list of (labels dict, value)."""
    out = collections.defaultdict(list)
    for line in text.splitlines():
        if not line or line[0] == "#":
            continue
        m = _PROM_LINE.match(line)
        if not m:
            continue
        try:
            val = float(m.group(4))
        except ValueError:
            continue
        labels = dict(_PROM_LABEL.findall(m.group(3) or ""))
        out[m.group(1)].append((labels, val))
    return out


def prom_one(p, name, **match):
    for labels, val in p.get(name, ()):
        if all(labels.get(k) == v for k, v in match.items()):
            return val
    return None


# ---------------------------------------------------------------- shared state

class Series:
    """A fixed-length ring of (t, value) samples."""

    def __init__(self, n=HISTORY):
        self.d = collections.deque(maxlen=n)

    def add(self, t, v):
        self.d.append((round(t, 2), None if v is None else round(v, 3)))

    def dump(self):
        return list(self.d)


class State:
    def __init__(self):
        self.lock = threading.Lock()
        self.started = now()
        self.server = {"up": False, "error": "connecting", "url": None}
        self.props = {}
        self.metrics = {}
        self.slots = []
        self.live = {"state": "offline"}
        self.reqs = collections.OrderedDict()  # task -> record, from the slots and the log
        self.series = collections.defaultdict(Series)
        self.gpus = []
        self.gpu_source = None
        self.system = {}
        self.logs = collections.deque(maxlen=2000)
        self.log_seq = 0
        self.kernel = collections.deque(maxlen=200)
        self.kernel_seq = 0
        self.kernel_errors = 0
        self.kernel_source = None
        self.log_source = None

    def add_log(self, level, msg, t=None):
        msg = msg.rstrip("\n")
        if not msg:
            return
        with self.lock:
            self.log_seq += 1
            self.logs.append({"seq": self.log_seq, "t": round(t or now(), 3), "lvl": level, "msg": msg})

    def add_kernel(self, msg, t=None):
        with self.lock:
            self.kernel_seq += 1
            self.kernel_errors += 1
            self.kernel.append({"seq": self.kernel_seq, "t": round(t or now(), 3), "msg": msg})


S = State()


def upsert(task, **fields):
    """Create or update a request record; the caller holds S.lock."""
    rec = S.reqs.get(task)
    if rec is None:
        rec = S.reqs[task] = {"task": task, "status": "running"}
        while len(S.reqs) > 300:
            S.reqs.popitem(last=False)
    for k, v in fields.items():
        if v is not None:
            rec[k] = v
    return rec


# ---------------------------------------------------------------- llama-server poller

class Llama(threading.Thread):
    """Polls one llama-server (or one model of a router with --model)."""

    def __init__(self, url, api_key=None, model=None, interval=1.0):
        super().__init__(daemon=True, name="llama")
        self.url = url.rstrip("/")
        self.key = api_key
        self.model = model
        self.interval = interval
        self.last_props = 0
        self.prev = {}     # slot id -> deque of (t, id_task, n_decoded, n_processed), the last few seconds
        self.open = set()  # tasks seen running
        S.server["url"] = self.url

    def get(self, path, timeout=15):
        q = path
        if self.model:
            q += ("&" if "?" in q else "?") + "model=" + urllib.parse.quote(self.model)
        req = urllib.request.Request(self.url + q)
        if self.key:
            req.add_header("Authorization", "Bearer " + self.key)
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read().decode("utf-8", "replace")

    def run(self):
        while True:
            t0 = now()
            try:
                self.poll()
            except Exception as e:  # keep polling whatever happens
                msg = str(getattr(e, "reason", e)) or e.__class__.__name__
                with S.lock:
                    S.server.update(up=False, error=msg)
                    S.live = {"state": "offline", "error": msg}
                    S.series["decode"].add(now(), None)
                    S.series["prefill"].add(now(), None)
            time.sleep(max(0.1, self.interval - (now() - t0)))

    def poll(self):
        t = now()
        if t - self.last_props > 30 or not S.props:
            try:
                props = json.loads(self.get("/props"))
                props.pop("chat_template", None)
                props.pop("chat_template_caps", None)
                dgs = props.get("default_generation_settings") or {}
                keep = {k: props.get(k) for k in ("model_alias", "model_path", "model_ftype", "total_slots",
                                                  "build_info", "modalities", "is_sleeping")}
                keep["n_ctx"] = dgs.get("n_ctx") or props.get("n_ctx")
                with S.lock:
                    S.props = keep
                self.last_props = t
            except Exception:
                self.last_props = t
        metrics = {}
        try:
            metrics = parse_prom(self.get("/metrics"))
        except urllib.error.HTTPError as e:
            if e.code not in (404, 501):
                raise
        slots = []
        try:
            slots = json.loads(self.get("/slots"))
            if isinstance(slots, dict):
                slots = slots.get("slots", [])
        except urllib.error.HTTPError as e:
            if e.code not in (404, 501):
                raise
        t = now()
        self.update(t, metrics, slots)

    def update(self, t, p, slots):
        m = {}
        names = {
            "prompt_tokens_total": "llamacpp:prompt_tokens_total",
            "prompt_cached_total": "llamacpp:prompt_tokens_cached_total",
            "prompt_seconds_total": "llamacpp:prompt_seconds_total",
            "predicted_total": "llamacpp:tokens_predicted_total",
            "predicted_seconds_total": "llamacpp:tokens_predicted_seconds_total",
            "n_decode_total": "llamacpp:n_decode_total",
            "n_tokens_max": "llamacpp:n_tokens_max",
            "processing": "llamacpp:requests_processing",
            "deferred": "llamacpp:requests_deferred",
            "kv_usage": "llamacpp:kv_cache_usage_ratio",
            "draft_total": "llamacpp:spec_decode_num_draft_tokens_total",
            "accepted_total": "llamacpp:spec_decode_num_accepted_tokens_total",
            "drafts": "llamacpp:spec_decode_num_drafts_total",
            "prompt_cache_hit": "avalon:prompt_cache_hit_ratio",
            "host_avail": "avalon:host_memory_available_bytes",
        }
        for k, n in names.items():
            v = prom_one(p, n)
            if v is not None:
                m[k] = v
        pos = [(int(l.get("position", 0)), v) for l, v in p.get("llamacpp:spec_decode_num_accepted_tokens_per_pos_total", ())]
        if pos:
            m["accepted_per_pos"] = [v for _, v in sorted(pos)]
        # Avalon: where the memory is, and the GPU expert cache
        mem = {}
        for labels, v in p.get("avalon:memory_bytes", ()):
            mem.setdefault(labels.get("tier", "?"), {}).setdefault(labels.get("device", "?"), {})[labels.get("kind", "?")] = v
        for labels, v in p.get("avalon:device_memory_bytes", ()):
            mem.setdefault("device", {}).setdefault(labels.get("device", "?"), {})[labels.get("state", "?")] = v
        if mem:
            m["memory"] = mem
        moe = {}
        for labels, v in p.get("avalon:moe_pool_experts", ()):
            moe.setdefault(labels.get("device", "?"), {})["pool_" + labels.get("state", "?")] = v
        for labels, v in p.get("avalon:moe_hit_ratio", ()):
            moe.setdefault(labels.get("device", "?"), {})["hit"] = v
        for labels, v in p.get("avalon:moe_probes_total", ()):
            moe.setdefault(labels.get("device", "?"), {})["probes_" + labels.get("result", "?")] = v
        for key in ("moe_fills_total", "moe_evictions_total", "moe_fill_failures_total", "moe_dispatch_failures_total"):
            for labels, v in p.get("avalon:" + key, ()):
                moe.setdefault(labels.get("device", "?"), {})[key[4:]] = v
        for labels, v in p.get("avalon:moe_miss_wait_seconds_sum", ()):
            moe.setdefault(labels.get("device", "?"), {})["wait_sum"] = v
        for labels, v in p.get("avalon:moe_miss_wait_seconds_count", ()):
            moe.setdefault(labels.get("device", "?"), {})["wait_count"] = v
        if moe:
            m["moe"] = moe

        # live rates from the slots: n_decoded and n_prompt_tokens_processed move while a request runs
        dec_rate = pre_rate = 0.0
        busy = reading = False
        live_slots = []
        progress = None
        for s in slots:
            sid = s.get("id", 0)
            nt = (s.get("next_token") or [{}])
            nt = nt[0] if isinstance(nt, list) and nt else (nt if isinstance(nt, dict) else {})
            task = s.get("id_task", -1)
            proc = bool(s.get("is_processing"))
            n_dec = nt.get("n_decoded", 0) or 0
            n_prompt = s.get("n_prompt_tokens", 0) or 0
            n_done = s.get("n_prompt_tokens_processed", 0) or 0
            n_cache = s.get("n_prompt_tokens_cache", 0) or 0
            hist = self.prev.setdefault(sid, collections.deque(maxlen=32))
            while hist and (hist[0][1] != task or t - hist[0][0] > RATE_WINDOW):
                hist.popleft()
            pt = hist[0] if hist else None
            d_rate = p_rate = None
            phase = "idle"
            if proc:
                busy = True
                todo = max(0, n_prompt - n_cache)
                phase = "generating" if (n_dec > 0 or (todo and n_done >= todo)) else "reading"
                if phase == "reading":
                    reading = True
                    if todo:
                        progress = (n_done, todo)
                # rates over the last RATE_WINDOW seconds, so one quiet poll does not read as a stall
                if pt and t - pt[0] > 0.5:
                    dt = t - pt[0]
                    if n_dec > pt[2]:
                        d_rate = (n_dec - pt[2]) / dt
                    if n_done > pt[3]:
                        p_rate = (n_done - pt[3]) / dt
                self.open.add(task)
                with S.lock:
                    rec = upsert(task, slot=sid, prompt=n_prompt, cached=n_cache, processed=n_done, decoded=n_dec, last=t)
                    rec.setdefault("start", t)
                    if n_dec and "first_token" not in rec:
                        rec["first_token"] = t
                dec_rate += d_rate or 0
                pre_rate += p_rate or 0
            hist.append((t, task, n_dec, n_done))
            live_slots.append({
                "id": sid, "phase": phase, "task": task, "n_ctx": s.get("n_ctx"),
                "prompt": n_prompt, "cached": n_cache, "processed": n_done, "decoded": n_dec,
                "remain": nt.get("n_remain"), "speculative": s.get("speculative"),
                "decode_rate": d_rate, "prefill_rate": p_rate,
                "temperature": (s.get("params") or {}).get("temperature"),
                "max_tokens": (s.get("params") or {}).get("n_predict"),
            })
        running = {s["task"] for s in live_slots if s["phase"] != "idle"}
        finished = [task for task in self.open if task not in running]
        self.open -= set(finished)

        state = "generating" if busy and not reading else ("reading" if reading else "idle")
        if busy and reading and dec_rate > 0:
            state = "generating"
        with S.lock:
            S.server.update(up=True, error=None)
            S.metrics = m
            S.slots = live_slots
            S.live = {"state": state, "decode": dec_rate if busy else None, "prefill": pre_rate if busy else None,
                      "progress": progress, "deferred": m.get("deferred")}
            # a zero right after a phase starts only means the window has no data yet: leave it out, not on the floor
            S.series["decode"].add(t, dec_rate if busy and dec_rate > 0 else None)
            S.series["prefill"].add(t, pre_rate if busy and pre_rate > 0 else None)
            for task in finished:
                rec = upsert(task, status="done")
                rec.setdefault("end", rec.get("last", t))


# The log gives exact per-request timings; they join the slot-derived records by task id.
_T_PROMPT = re.compile(r"task (\d+) \| prompt eval time =\s*([\d.]+) ms /\s*(\d+) tokens.*?([\d.]+) tokens per second")
_T_EVAL = re.compile(r"task (\d+) \|\s+eval time =\s*([\d.]+) ms /\s*(\d+) tokens.*?([\d.]+) tokens per second")
_T_DRAFT = re.compile(r"task (\d+) \| draft acceptance = ([\d.]+) \(\s*(\d+) accepted /\s*(\d+) generated\)(?:, mean len =\s*([\d.]+))?")
_T_TOTAL = re.compile(r"task (\d+) \|\s+total time =\s*([\d.]+) ms")
_T_RELEASE = re.compile(r"task (\d+) \| stop processing: n_tokens = (\d+)")


def note_timing(msg, t):
    mm = _T_RELEASE.search(msg)
    if mm:
        with S.lock:
            upsert(int(mm.group(1)), n_tokens=int(mm.group(2)))
        return True
    for rx, fn in ((_T_PROMPT, lambda g: {"prompt_ms": float(g[1]), "prompt_n": int(g[2]), "prompt_tps": float(g[3])}),
                   (_T_EVAL, lambda g: {"eval_ms": float(g[1]), "eval_n": int(g[2]), "eval_tps": float(g[3])}),
                   (_T_DRAFT, lambda g: {"accept": float(g[1]), "accepted": int(g[2]), "drafted": int(g[3]),
                                         "mean_len": float(g[4]) if g[4] else None}),
                   (_T_TOTAL, lambda g: {"total_ms": float(g[1])})):
        mm = rx.search(msg)
        if mm:
            g = mm.groups()
            task = int(g[0])
            with S.lock:
                rec = upsert(task)
                rec.setdefault("timing", {}).update(fn(g))
                if rx is _T_TOTAL:
                    rec["status"] = "done"
                    rec["end"] = t
                    rec["start"] = t - float(g[1]) / 1000
            return True
    return False


# ---------------------------------------------------------------- log tailers

def classify(level, msg):
    lv = (level or "").lower()
    if lv.startswith(("err", "crit", "fatal")) or re.search(r"\b(error|failed|assert|abort)\b", msg, re.I) and lv != "info":
        return "err"
    if lv.startswith("warn"):
        return "warn"
    return "info"


_TEXT_LVL = re.compile(r"^(?:\S+\s+)?([IWEDF])\s")


LOGCLOCK = {"offset": None, "last": None}


def handle_log_line(line, anchor=None):
    """anchor: the wall time the newest line of this batch was written (file mtime), to place old lines in time."""
    line = line.rstrip("\n")
    if not line.strip():
        return
    level, msg, t = "info", line, None
    if line.startswith("{"):
        try:
            j = json.loads(line)
            msg = (j.get("msg") or j.get("message") or "").rstrip("\n")
            level = j.get("level", "info")
            us = j.get("time")
            if isinstance(us, (int, float)):
                if anchor is not None or LOGCLOCK["offset"] is None or (LOGCLOCK["last"] is not None and LOGCLOCK["last"] - us > 60e6):
                    base = anchor if anchor is not None else now()
                    LOGCLOCK["offset"] = base - us / 1e6
                LOGCLOCK["last"] = max(us, LOGCLOCK["last"] or 0) if (LOGCLOCK["last"] or 0) - us <= 60e6 else us
                t = LOGCLOCK["offset"] + us / 1e6
        except ValueError:
            pass
    else:
        m = _TEXT_LVL.match(line)
        if m:
            level = {"I": "info", "W": "warn", "E": "error", "D": "debug", "F": "fatal"}[m.group(1)]
    if level == "debug":
        return
    note_timing(msg, t or now())
    S.add_log(classify(level, msg), msg, t)


class FileTail(threading.Thread):
    def __init__(self, path):
        super().__init__(daemon=True, name="log")
        self.path = path
        S.log_source = path

    def run(self):
        pos = None
        ino = None
        while True:
            try:
                st = os.stat(self.path)
                if ino != st.st_ino or (pos is not None and st.st_size < pos):
                    ino, pos = st.st_ino, max(0, st.st_size - 256 * 1024) if pos is None else 0
                    first = True
                else:
                    first = False
                if st.st_size > pos:
                    with open(self.path, "rb") as f:
                        f.seek(pos)
                        data = f.read(4 * 1024 * 1024)
                    cut = data.rfind(b"\n")
                    if cut >= 0:
                        lines = data[:cut + 1].decode("utf-8", "replace").splitlines()
                        if first and pos:
                            lines = lines[1:]  # partial first line after seeking back
                        if first and lines:
                            try:
                                last_us = json.loads(lines[-1]).get("time")
                                LOGCLOCK["offset"] = st.st_mtime - last_us / 1e6
                                LOGCLOCK["last"] = None  # the batch starts earlier than its last line
                            except (ValueError, AttributeError, TypeError):
                                pass
                        for ln in lines:
                            handle_log_line(ln)
                        pos += cut + 1
            except FileNotFoundError:
                pass
            except Exception as e:
                S.add_log("warn", "scoria: log tail: %s" % e)
                time.sleep(5)
            time.sleep(0.5)


class CmdTail(threading.Thread):
    """Follows a command's output (journalctl -f) line by line, restarting it if it exits."""

    def __init__(self, argv, handler, name):
        super().__init__(daemon=True, name=name)
        self.argv = argv
        self.handler = handler

    def run(self):
        while True:
            try:
                p = subprocess.Popen(self.argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, bufsize=1)
                for line in p.stdout:
                    self.handler(line)
                p.wait()
            except Exception:
                pass
            time.sleep(10)


KERNEL_RX = re.compile(r"amdgpu.*(fault|error|timeout|reset|hang|ring .* timeout)|NVRM: Xid|gpu.*hang|GPU reset", re.I)


def kernel_line(line):
    line = line.rstrip("\n")
    if KERNEL_RX.search(line):
        S.add_kernel(line)


# ---------------------------------------------------------------- GPUs

def _val(x):
    if isinstance(x, dict):
        x = x.get("value")
    if isinstance(x, (int, float)):
        return float(x)
    try:
        return float(x)
    except (TypeError, ValueError):
        return None


class GPUs(threading.Thread):
    def __init__(self, mode="auto", interval=1.0):
        super().__init__(daemon=True, name="gpu")
        self.mode = mode
        self.interval = interval
        self.static = {}
        self.cpu_prev = None

    def detect(self):
        if self.mode in ("auto", "nvidia") and shutil.which("nvidia-smi"):
            try:
                if self.nvidia():
                    return "nvidia-smi"
            except Exception:
                pass
        if self.mode in ("auto", "amd") and shutil.which("amd-smi"):
            try:
                if self.amdsmi():
                    return "amd-smi"
            except Exception:
                pass
        if self.mode in ("auto", "amd", "sysfs") and self.sysfs():
            return "sysfs"
        return None

    def run(self):
        source = None if self.mode == "none" else self.detect()
        S.gpu_source = source
        fn = {"nvidia-smi": self.nvidia, "amd-smi": self.amdsmi, "sysfs": self.sysfs}.get(source)
        while True:
            t0 = now()
            gpus = []
            if fn:
                try:
                    gpus = fn() or []
                    big = [g for g in gpus if (g.get("vram_total") or 0) > 4 * 1024 ** 3]
                    if big:
                        gpus = big
                except Exception as e:
                    gpus = []
                    S.add_log("warn", "scoria: %s: %s" % (source, e))
            sysinfo = self.system()
            with S.lock:
                S.gpus = gpus
                S.system = sysinfo
                for g in gpus:
                    i = g["index"]
                    for k in ("util", "power", "temp", "vram_used", "mem_util", "clock"):
                        S.series["gpu%d.%s" % (i, k)].add(t0, g.get(k))
                S.series["cpu"].add(t0, sysinfo.get("cpu"))
                S.series["ram"].add(t0, sysinfo.get("mem_used"))
            time.sleep(max(0.2, self.interval - (now() - t0)))

    # NVIDIA ---------------------------------------------------------------
    NV_FIELDS = ["index", "name", "utilization.gpu", "utilization.memory", "memory.used", "memory.total",
                 "power.draw", "power.limit", "temperature.gpu", "clocks.sm", "clocks.mem", "fan.speed",
                 "pcie.link.gen.current", "pcie.link.width.current", "pstate", "clocks_throttle_reasons.active"]

    def nvidia(self):
        out = subprocess.run(["nvidia-smi", "--query-gpu=" + ",".join(self.NV_FIELDS), "--format=csv,noheader,nounits"],
                             capture_output=True, text=True, timeout=10)
        if out.returncode:
            return []
        gpus = []
        for line in out.stdout.strip().splitlines():
            f = [x.strip() for x in line.split(",")]
            if len(f) < len(self.NV_FIELDS):
                continue
            n = lambda i: _val(f[i]) if f[i] not in ("[N/A]", "N/A", "[Not Supported]") else None
            mib = 1024 * 1024
            gpus.append({
                "index": int(f[0]), "vendor": "nvidia", "name": f[1],
                "util": n(2), "mem_util": n(3),
                "vram_used": (n(4) or 0) * mib, "vram_total": (n(5) or 0) * mib,
                "power": n(6), "power_cap": n(7), "temp": n(8), "clock": n(9), "mem_clock": n(10),
                "fan": n(11), "pcie": "Gen%s x%s" % (f[12], f[13]) if f[12] not in ("[N/A]",) else None,
                "pstate": f[14], "throttle": None if f[15] in ("0x0000000000000000", "[N/A]", "[Not Supported]") else f[15],
            })
        return gpus

    # AMD: amd-smi ------------------------------------------------------------
    def amdsmi(self):
        if not self.static:
            st = subprocess.run(["amd-smi", "static", "--asic", "--vram", "--json"], capture_output=True, text=True, timeout=20)
            data = json.loads(st.stdout)
            data = data.get("gpu_data", data) if isinstance(data, dict) else data
            for g in data:
                asic = g.get("asic") or {}
                self.static[g.get("gpu")] = {"name": asic.get("market_name") or "AMD GPU",
                                             "arch": asic.get("target_graphics_version"),
                                             "cus": asic.get("num_compute_units"),
                                             "vram_type": (g.get("vram") or {}).get("type")}
        out = subprocess.run(["amd-smi", "metric", "-u", "-p", "-c", "-t", "-m", "-f", "-P", "--json"],
                             capture_output=True, text=True, timeout=10)
        data = json.loads(out.stdout)
        data = data.get("gpu_data", data) if isinstance(data, dict) else data
        gpus = []
        for g in data:
            i = g.get("gpu", len(gpus))
            D = lambda x: x if isinstance(x, dict) else {}
            u, pw, tp, mu, ck, fan, pc = (D(g.get(k)) for k in ("usage", "power", "temperature", "mem_usage", "clock", "fan", "pcie"))
            gfx = D(ck.get("gfx_0")).get("clk")
            mem = D(ck.get("mem_0")).get("clk")
            st = self.static.get(i, {})
            mib = 1024 * 1024
            used = _val(mu.get("used_vram"))
            total = _val(mu.get("total_vram"))
            gpus.append({
                "index": i, "vendor": "amd", "name": st.get("name", "AMD GPU"), "arch": st.get("arch"),
                "cus": st.get("cus"), "vram_type": st.get("vram_type"),
                "util": _val(u.get("gfx_activity")), "mem_util": _val(u.get("umc_activity")),
                "vram_used": used * mib if used is not None else None,
                "vram_total": total * mib if total is not None else None,
                "gtt_used": (_val(mu.get("used_gtt")) or 0) * mib,
                "power": _val(pw.get("socket_power")), "power_cap": self.power_cap(i),
                "temp": _val(tp.get("edge")), "hotspot": _val(tp.get("hotspot")), "mem_temp": _val(tp.get("mem")),
                "clock": _val(gfx), "mem_clock": _val(mem),
                "fan": _val(fan.get("usage")), "fan_rpm": _val(fan.get("rpm")),
                "pcie": ("Gen%d x%s" % ({2.5: 1, 5: 2, 8: 3, 16: 4, 32: 5}.get(_val(pc.get("speed")), 0), pc.get("width"))
                         if pc.get("width") not in (None, "N/A") else None),
            })
        return gpus

    def amd_cards(self):
        base = "/sys/class/drm"
        cards = []
        try:
            names = sorted(os.listdir(base))
        except OSError:
            return cards
        for n in names:
            if not re.fullmatch(r"card\d+", n):
                continue
            dev = os.path.join(base, n, "device")
            try:
                if open(os.path.join(dev, "vendor")).read().strip() != "0x1002":
                    continue
                if not os.path.exists(os.path.join(dev, "mem_info_vram_total")):
                    continue
                total = int(open(os.path.join(dev, "mem_info_vram_total")).read())
            except OSError:
                continue
            if total <= 4 * 1024 ** 3:  # skip integrated GPUs with a small carve-out
                continue
            cards.append(dev)
        return cards

    def power_cap(self, i):
        cards = self.amd_cards()
        if i < len(cards):
            hw = self.hwmon(cards[i])
            if hw:
                v = _read_num(os.path.join(hw, "power1_cap"))
                return v / 1e6 if v else None
        return None

    @staticmethod
    def hwmon(dev):
        try:
            hs = os.listdir(os.path.join(dev, "hwmon"))
            return os.path.join(dev, "hwmon", hs[0]) if hs else None
        except OSError:
            return None

    # AMD: sysfs only -----------------------------------------------------------
    def sysfs(self):
        gpus = []
        for i, dev in enumerate(self.amd_cards()):
            hw = self.hwmon(dev)
            r = lambda name: _read_num(os.path.join(dev, name))
            h = lambda name: _read_num(os.path.join(hw, name)) if hw else None
            power = h("power1_average") or h("power1_input")
            cap = h("power1_cap")
            temps = {}
            if hw:
                for k in range(1, 4):
                    lab = _read_str(os.path.join(hw, "temp%d_label" % k))
                    v = h("temp%d_input" % k)
                    if lab and v is not None:
                        temps[lab] = v / 1000
            gpus.append({
                "index": i, "vendor": "amd", "name": _read_str(os.path.join(dev, "product_name")) or "AMD GPU",
                "util": r("gpu_busy_percent"), "mem_util": r("mem_busy_percent"),
                "vram_used": r("mem_info_vram_used"), "vram_total": r("mem_info_vram_total"),
                "gtt_used": r("mem_info_gtt_used"),
                "power": power / 1e6 if power else None, "power_cap": cap / 1e6 if cap else None,
                "temp": temps.get("edge"), "hotspot": temps.get("junction"), "mem_temp": temps.get("mem"),
                "clock": (h("freq1_input") or 0) / 1e6 or None, "mem_clock": (h("freq2_input") or 0) / 1e6 or None,
                "fan_rpm": h("fan1_input"),
            })
        return gpus

    # host --------------------------------------------------------------------
    def system(self):
        out = {}
        try:
            with open("/proc/stat") as f:
                parts = [int(x) for x in f.readline().split()[1:]]
            idle = parts[3] + (parts[4] if len(parts) > 4 else 0)
            total = sum(parts[:8])
            if self.cpu_prev:
                dt = total - self.cpu_prev[0]
                if dt > 0:
                    out["cpu"] = 100.0 * (1 - (idle - self.cpu_prev[1]) / dt)
            self.cpu_prev = (total, idle)
        except (OSError, ValueError, IndexError):
            pass
        try:
            mi = {}
            with open("/proc/meminfo") as f:
                for line in f:
                    k, v = line.split(":", 1)
                    mi[k] = int(v.split()[0]) * 1024
            out["mem_total"] = mi.get("MemTotal")
            out["mem_avail"] = mi.get("MemAvailable")
            out["mem_used"] = (mi.get("MemTotal", 0) - mi.get("MemAvailable", 0))
            out["swap_used"] = mi.get("SwapTotal", 0) - mi.get("SwapFree", 0)
            out["cached"] = mi.get("Cached")
        except (OSError, ValueError):
            pass
        try:
            out["load"] = [float(x) for x in open("/proc/loadavg").read().split()[:3]]
            out["cpus"] = os.cpu_count()
            out["uptime"] = float(open("/proc/uptime").read().split()[0])
        except (OSError, ValueError):
            pass
        return out


def _read_str(path):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return None


def _read_num(path):
    s = _read_str(path)
    try:
        return float(s) if s is not None else None
    except ValueError:
        return None


# ---------------------------------------------------------------- HTTP

def snapshot(log_since=0, kern_since=0, full=True):
    with S.lock:
        snap = {
            "v": VERSION, "now": round(now(), 3), "started": S.started,
            "host": socket.gethostname(),
            "server": dict(S.server), "props": S.props, "metrics": S.metrics, "slots": S.slots,
            "live": S.live,
            "requests": sorted((dict(r, timing=dict(r.get("timing", {}))) for r in S.reqs.values()
                                if r.get("status") == "done" and "start" in r),
                               key=lambda r: r["start"], reverse=True)[:100], "gpus": S.gpus, "gpu_source": S.gpu_source, "system": S.system,
            "log_source": S.log_source, "kernel_source": S.kernel_source,
            "kernel_errors": S.kernel_errors,
            "logs": [l for l in S.logs if l["seq"] > log_since][-500:],
            "log_seq": S.log_seq,
            "kernel": [k for k in S.kernel if k["seq"] > kern_since][-100:],
            "kernel_seq": S.kernel_seq,
        }
        if full:
            snap["series"] = {k: s.dump() for k, s in S.series.items()}
        else:
            snap["series"] = {k: s.dump()[-3:] for k, s in S.series.items()}
    return snap


TYPES = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
         ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json",
         ".txt": "text/plain; charset=utf-8"}


class Handler(BaseHTTPRequestHandler):
    server_version = "scoria/" + VERSION
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def send(self, code, body, ctype, extra=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        u = urllib.parse.urlsplit(self.path)
        q = urllib.parse.parse_qs(u.query)
        if u.path == "/api/state":
            def qi(k):
                try:
                    return int(q.get(k, ["0"])[0])
                except ValueError:
                    return 0
            snap = snapshot(qi("log"), qi("kern"), full=q.get("full", ["1"])[0] != "0")
            return self.send(200, json.dumps(snap, separators=(",", ":")), "application/json")
        if u.path == "/healthz":
            return self.send(200, "ok\n", "text/plain")
        path = u.path
        if path == "/":
            path = "/index.html"
        full = os.path.realpath(os.path.join(WEB, path.lstrip("/")))
        if not full.startswith(os.path.realpath(WEB) + os.sep) or not os.path.isfile(full):
            return self.send(404, "not found\n", "text/plain")
        ext = os.path.splitext(full)[1]
        with open(full, "rb") as f:
            body = f.read()
        cache = {"Cache-Control": "public, max-age=86400"} if ext == ".woff2" else None
        self.send(200, body, TYPES.get(ext, "application/octet-stream"), cache)


def main():
    ap = argparse.ArgumentParser(description="Scoria: live dashboard for llama.cpp-compatible servers")
    ap.add_argument("--server", default=os.environ.get("SCORIA_SERVER", "http://127.0.0.1:8080"),
                    help="llama-server base URL (default %(default)s)")
    ap.add_argument("--model", help="router mode: the model to watch (sent as ?model=)")
    ap.add_argument("--api-key", default=os.environ.get("LLAMA_API_KEY"), help="Bearer key for the server (env LLAMA_API_KEY)")
    ap.add_argument("--listen", default=os.environ.get("SCORIA_LISTEN", "127.0.0.1:8090"), help="host:port (default %(default)s)")
    ap.add_argument("--log-file", help="llama-server log to tail (--log-file output, JSONL or text)")
    ap.add_argument("--journal-unit", help="tail this systemd unit's journal instead of a file")
    ap.add_argument("--user-unit", action="store_true", help="--journal-unit is a user unit")
    ap.add_argument("--kernel", choices=["auto", "on", "off"], default="auto",
                    help="watch the kernel log for GPU faults (journalctl -k; needs adm/systemd-journal)")
    ap.add_argument("--gpu", choices=["auto", "amd", "nvidia", "sysfs", "none"], default="auto")
    ap.add_argument("--interval", type=float, default=1.0, help="poll interval in seconds")
    a = ap.parse_args()

    Llama(a.server, a.api_key, a.model, a.interval).start()
    GPUs(a.gpu, a.interval).start()
    if a.log_file:
        FileTail(os.path.expanduser(a.log_file)).start()
    elif a.journal_unit:
        argv = ["journalctl", "-f", "-n", "300", "-o", "cat", "-u", a.journal_unit]
        if a.user_unit:
            argv.insert(1, "--user")
        S.log_source = "journal:" + a.journal_unit
        CmdTail(argv, handle_log_line, "journal").start()
    if a.kernel != "off" and shutil.which("journalctl"):
        test = subprocess.run(["journalctl", "-k", "-n", "1", "-q"], capture_output=True, text=True)
        if test.returncode == 0 and (test.stdout.strip() or a.kernel == "on"):
            S.kernel_source = "journalctl -k"
            CmdTail(["journalctl", "-k", "-b", "-f", "-o", "short-iso"], kernel_line, "kernel").start()

    host, _, port = a.listen.rpartition(":")
    httpd = ThreadingHTTPServer((host or "127.0.0.1", int(port)), Handler)
    httpd.daemon_threads = True
    print("scoria %s on http://%s  (server %s, gpu %s)" % (VERSION, a.listen, a.server, a.gpu), file=sys.stderr, flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
