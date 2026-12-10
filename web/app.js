"use strict";
/* Scoria: polls /api/state once a second and draws the page. No framework, no build step. */

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const GiB = 1024 ** 3, MiB = 1024 ** 2;

const st = { snap: null, series: {}, logs: [], logSeq: 0, kernSeq: 0, tab: "req", lfilter: "all", follow: true,
  lastProbe: null, hot: [], failures: 0 };

/* ---------- formatting ---------- */
function num(v, d = 0) {
  if (v == null || !isFinite(v)) return "-";
  return Number(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}
function rate(v) { return v == null ? "-" : v >= 1000 ? num(v, 0) : v >= 100 ? num(v, 0) : num(v, 1); }
function tok(n) {
  if (n == null) return "-";
  if (n >= 1e9) return num(n / 1e9, 2) + "B";
  if (n >= 1e6) return num(n / 1e6, 2) + "M";
  if (n >= 1e4) return num(n / 1e3, 1) + "K";
  return num(n);
}
function bytes(b, d = 1) {
  if (b == null) return "-";
  if (b >= GiB) return num(b / GiB, d) + '<span class="u">GiB</span>';
  return num(b / MiB, 0) + '<span class="u">MiB</span>';
}
function dur(s) {
  if (s == null || !isFinite(s)) return "-";
  if (s < 1) return num(s * 1000, 0) + '<span class="u">ms</span>';
  if (s < 60) return num(s, 1) + '<span class="u">s</span>';
  if (s < 3600) return Math.floor(s / 60) + "m " + String(Math.floor(s % 60)).padStart(2, "0") + "s";
  if (s < 86400) return Math.floor(s / 3600) + "h " + String(Math.floor((s % 3600) / 60)).padStart(2, "0") + "m";
  return Math.floor(s / 86400) + "d " + Math.floor((s % 86400) / 3600) + "h";
}
function clock(t) {
  const d = new Date(t * 1000);
  return d.toLocaleTimeString("en-GB", { hour12: false });
}
function u(v, unit) { return v == null ? "-" : v + '<span class="u">' + unit + "</span>"; }

/* ---------- live charts ----------
   Time runs on a log scale: the newest seconds take the right of the chart and older data folds into the left, so one chart
   shows both the last moments and the last five minutes. The charts redraw every animation frame against the client clock, so
   the data slides and compresses continuously; samples arrive slightly ahead of the drawn "now" and slide in from the edge. */
const TAU = 4;      // seconds: the scale is near-linear for ages below this, logarithmic beyond
const LAG = 1.2;    // seconds the drawn "now" trails the newest sample, so new data slides in instead of popping
const LIVE = {};    // element id -> { key, opt }
let clockOffset = 0;
const clientNow = () => Date.now() / 1000 + clockOffset;
function ageX(age, W) {
  const L = Math.log1p(W / TAU);
  return age >= 0 ? 1000 * (1 - Math.log1p(age / TAU) / L) : 1000 * (1 + -age / (TAU * L));
}
function chart(id, key, opt) { LIVE[id] = { key, opt }; drawChart(id); }
function drawChart(id) {
  const spec = LIVE[id], el = document.getElementById(id);
  if (!spec || !el || !el.isConnected) return;
  lineChart(el, st.filled?.[spec.key] || st.series[spec.key] || [], spec.opt);
}
/* A request shorter than the server's 3 s rate window leaves no samples, or one. The log has its exact rate, so such a
   request is drawn as a flat stretch at that rate over the time it ran. */
function fillFromRequests(series, reqs, span) {
  const add = [], spans = [];
  for (const r of reqs) {
    const sp = span(r);
    if (!sp || sp[1] <= sp[0]) continue;
    let real = 0;
    for (const p of series) if (p[1] != null && p[0] >= sp[0] - 0.5 && p[0] <= sp[1] + 0.5) real++;
    if (real >= 3) continue;  // the live samples already describe it
    spans.push(sp);
    const n = Math.max(2, Math.min(8, Math.round(sp[1] - sp[0]) + 1));
    for (let i = 0; i < n; i++) add.push([sp[0] + ((sp[1] - sp[0]) * i) / (n - 1), sp[2]]);
  }
  if (!add.length) return series;
  const inSpan = (t) => spans.some((sp) => t >= sp[0] - 0.5 && t <= sp[1] + 0.5);
  return series.filter((p) => !inSpan(p[0])).concat(add).sort((a, b) => a[0] - b[0]);
}
function lineChart(el, pts, opt) {
  const W = opt.window, t1 = clientNow() - LAG, t0 = t1 - W;
  const vals = pts.filter((p) => p[0] >= t0 && p[1] != null).map((p) => p[1]);
  let max = opt.max ?? niceMax(Math.max(...vals, opt.floor ?? 1));
  const Y = (v) => 100 - (Math.min(v, max) / max) * 100;
  let d = "", area = "", bridge = "", run = [], newest = null, tip = null, prevTip = null;
  const flush = () => {
    if (!run.length) return;
    // average the samples that fall into the same few units of width: old data, folded tight, is smoothed more
    const buckets = new Map();
    for (const p of smooth(run, opt.smooth ?? 3)) {
      const x = ageX(t1 - p[0], W), b = Math.round(x / 4);
      const e = buckets.get(b) || [0, 0, 0];
      e[0] += x; e[1] += p[1]; e[2]++;
      buckets.set(b, e);
    }
    let xy = [...buckets.values()].map((e) => [e[0] / e[2], Y(e[1] / e[2])]);
    if (xy.length === 1) xy.push([xy[0][0] + 3, xy[0][1]]);
    if (prevTip && prevTip.t > run[0][0] - (opt.bridge ?? 90))
      bridge += "M" + prevTip.xy[0].toFixed(1) + "," + prevTip.xy[1].toFixed(1) + "L" + xy[0][0].toFixed(1) + "," + xy[0][1].toFixed(1);
    tip = xy[xy.length - 1];
    prevTip = { t: run[run.length - 1][0], xy: tip };
    const curve = spline(xy);
    d += "M" + xy[0][0].toFixed(1) + "," + xy[0][1].toFixed(1) + curve;
    area += "M" + xy[0][0].toFixed(1) + ",100L" + xy[0][0].toFixed(1) + "," + xy[0][1].toFixed(1) + curve + "L" + xy[xy.length - 1][0].toFixed(1) + ",100Z";
    run = [];
  };
  let prevT = null;
  for (const p of pts) {
    if (p[0] < t0) continue;
    if (p[1] == null || (prevT != null && p[0] - prevT > (opt.gap ?? 5))) flush();
    if (p[1] != null) { run.push(p); newest = p; }
    prevT = p[0];
  }
  flush();
  // build the SVG once per element; later frames only change attributes
  const c = opt.color || "var(--accent)";
  if (!el._c || el._c.color !== c) {
    const gid = "g" + el.id.replace(/\W/g, "");
    const marks = (opt.marks ?? [[10, "10s"], [60, "1m"]]);
    el.innerHTML =
      `<svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true"><defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${c}" stop-opacity=".28"/><stop offset="1" stop-color="${c}" stop-opacity="0"/></linearGradient></defs>` +
      [0.5, 1].map((f) => `<line x1="0" x2="1000" y1="${100 - f * 100}" y2="${100 - f * 100}" stroke="var(--line-soft)" vector-effect="non-scaling-stroke"/>`).join("") +
      marks.map(([a]) => `<line x1="${ageX(a, W).toFixed(1)}" x2="${ageX(a, W).toFixed(1)}" y1="0" y2="100" stroke="var(--line-soft)" stroke-dasharray="2 4" vector-effect="non-scaling-stroke"/>`).join("") +
      `<line x1="0" x2="1000" y1="100" y2="100" stroke="var(--line)" vector-effect="non-scaling-stroke"/>` +
      (opt.area !== false ? `<path class="a" fill="url(#${gid})"/>` : "") +
      `<path class="b" fill="none" stroke="${c}" stroke-opacity=".38" stroke-width="1" stroke-dasharray="3 4" vector-effect="non-scaling-stroke"/>` +
      `<path class="l" fill="none" stroke="${c}" stroke-width="${opt.width || 1.6}" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>` +
      `<i class="dot" style="background:${c};color:${c}"></i>` +
      (opt.ticks !== false ? `<span class="tk" style="top:0"></span><span class="tk" style="top:50%"></span>` : "") +
      (opt.xl !== false ? `<div class="xl"><span style="left:0">${opt.span || "5m"}</span>${marks.map(([a, l]) => `<span style="left:${ageX(a, W) / 10}%">${l}</span>`).join("")}<span style="left:100%">now</span></div>` : "");
    el._c = { color: c, a: el.querySelector("path.a"), b: el.querySelector("path.b"), l: el.querySelector("path.l"), dot: el.querySelector(".dot"), tk: el.querySelectorAll(".tk"), max: null };
  }
  const C = el._c;
  if (C.a) C.a.setAttribute("d", area);
  C.l.setAttribute("d", d);
  C.b.setAttribute("d", bridge);
  if (C.tk.length && C.max !== max) {
    const f = opt.fmt || tok;
    C.tk[0].textContent = f(max); C.tk[1].textContent = f(max / 2); C.max = max;
  }
  // a dot rides the newest sample while it is fresh
  const age = newest ? t1 - newest[0] : Infinity;
  if (age >= 0 && age < 4) {
    const f = tip[0] / 1000, y = tip[1];
    C.dot.style.left = `calc(var(--cw) * ${f.toFixed(4)})`; C.dot.style.top = y + "%"; C.dot.style.opacity = age < 2.5 ? 1 : (4 - age) / 1.5;
  } else C.dot.style.opacity = 0;
}
function animate() {
  if (!document.hidden) for (const id of Object.keys(LIVE)) {
    if (!document.getElementById(id)) { delete LIVE[id]; continue; }
    drawChart(id);
  }
  setTimeout(() => requestAnimationFrame(animate), 33);
}
/* centred moving average over k samples, then a monotone cubic path through the points (no overshoot) */
function smooth(run, k) {
  if (k <= 1 || run.length < 3) return run;
  const h = Math.floor(k / 2);
  return run.map((p, i) => {
    let sum = 0, n = 0;
    for (let j = Math.max(0, i - h); j <= Math.min(run.length - 1, i + h); j++) { sum += run[j][1]; n++; }
    return [p[0], sum / n];
  });
}
function spline(p) {
  const n = p.length;
  if (n < 2) return "";
  if (n === 2) return "L" + p[1][0].toFixed(1) + "," + p[1][1].toFixed(1);
  const dx = [], m = [], tg = [];
  for (let i = 0; i < n - 1; i++) { dx[i] = p[i + 1][0] - p[i][0] || 1e-6; m[i] = (p[i + 1][1] - p[i][1]) / dx[i]; }
  tg[0] = m[0]; tg[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i++) tg[i] = m[i - 1] * m[i] <= 0 ? 0 : (3 * (dx[i - 1] + dx[i])) / ((2 * dx[i] + dx[i - 1]) / m[i - 1] + (dx[i] + 2 * dx[i - 1]) / m[i]);
  let d = "";
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    d += "C" + (p[i][0] + h).toFixed(1) + "," + (p[i][1] + tg[i] * h).toFixed(1) + " " + (p[i + 1][0] - h).toFixed(1) + "," + (p[i + 1][1] - tg[i + 1] * h).toFixed(1) + " " + p[i + 1][0].toFixed(1) + "," + p[i + 1][1].toFixed(1);
  }
  return d;
}
function niceMax(v) {
  if (!(v > 0)) return 1;
  const e = Math.pow(10, Math.floor(Math.log10(v))), m = v / e;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * e;
}
function bars(el, vals, color, fmt) {
  const max = niceMax(Math.max(...vals.map((v) => v || 0), 1));
  const n = Math.max(vals.length, 12), w = 1000 / n;
  const rects = vals.map((v, i) => {
    const h = ((v || 0) / max) * 100;
    return `<rect x="${(i * w + w * 0.18).toFixed(1)}" y="${(100 - h).toFixed(1)}" width="${(w * 0.64).toFixed(1)}" height="${h.toFixed(1)}" fill="${color}" rx="2"/>`;
  }).join("");
  el.innerHTML = `<svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true"><line x1="0" x2="1000" y1="100" y2="100" stroke="var(--line)" vector-effect="non-scaling-stroke"/>${rects}</svg>` +
    `<span class="tk" style="position:absolute;right:0;top:-14px;font:11px/1 var(--font-mono);color:var(--fg-3)">${fmt(max)}</span>`;
}

/* ---------- polling ---------- */
async function poll(full) {
  try {
    const r = await fetch(`api/state?full=${full ? 1 : 0}&log=${st.logSeq}&kern=${st.kernSeq}`, { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const s = await r.json();
    st.failures = 0;
    merge(s, full);
    render();
  } catch (e) {
    st.failures++;
    if (st.failures > 2) {
      $("state").textContent = "dashboard unreachable";
      $("state").dataset.s = "offline";
    }
  }
}
function merge(s, full) {
  for (const [k, pts] of Object.entries(s.series || {})) {
    if (full || !st.series[k]) { st.series[k] = pts.slice(); continue; }
    const arr = st.series[k], last = arr.length ? arr[arr.length - 1][0] : 0;
    for (const p of pts) if (p[0] > last) arr.push(p);
    if (arr.length > 700) arr.splice(0, arr.length - 600);
  }
  for (const l of s.logs || []) st.logs.push({ t: l.t, lvl: l.lvl, msg: l.msg, k: "l" + l.seq });
  for (const k of s.kernel || []) st.logs.push({ t: k.t, lvl: "kern", msg: k.msg, k: "k" + k.seq });
  if ((s.kernel || []).length) st.logs.sort((a, b) => a.t - b.t);
  if (st.logs.length > 2000) st.logs.splice(0, st.logs.length - 2000);
  st.newLogs = (s.logs || []).length + (s.kernel || []).length;
  st.logSeq = s.log_seq; st.kernSeq = s.kernel_seq;
  st.snap = s;
  clockOffset = s.now - Date.now() / 1000;
  st.filled = {
    decode: fillFromRequests(st.series.decode || [], s.requests, (r) => {
      const tm = r.timing || {};
      if (!tm.eval_tps || r.end == null) return null;
      return [r.end - (tm.eval_ms || 0) / 1000, r.end, tm.eval_tps];
    }),
    prefill: fillFromRequests(st.series.prefill || [], s.requests, (r) => {
      const tm = r.timing || {};
      if (!tm.prompt_tps || r.start == null || tm.prompt_n < 64) return null;  // a few tokens of prefill is noise, not a rate
      return [r.start, r.start + (tm.prompt_ms || 0) / 1000, tm.prompt_tps];
    }),
  };
}

/* ---------- render ---------- */
function render() {
  const s = st.snap;
  if (!s) return;
  header(s);
  hero(s);
  vram(s);
  footer(s);
  if (st.tab === "req") requests(s);
  if (st.tab === "slots") slots(s);
  if (st.tab === "hw") hardware(s);
  if (st.tab === "logs" || st.newLogs) logs(s);
  const nreq = s.requests.length;
  $("n-req").textContent = nreq ? nreq : "";
  $("n-slots").textContent = s.slots.length ? s.slots.filter((x) => x.phase !== "idle").length + "/" + s.slots.length : "";
  $("n-slots").className = s.slots.some((x) => x.phase !== "idle") ? "hot" : "";
  $("n-hw").textContent = s.kernel_errors ? s.kernel_errors + " faults" : (s.gpus.length ? s.gpus.length + " GPU" : "");
  $("n-hw").className = s.kernel_errors ? "err" : "";
  $("n-kern").textContent = s.kernel_errors || "";
  $("n-kern").className = s.kernel_errors ? "err" : "";
}

function modelName(s) {
  const p = s.props || {};
  if (p.model_alias) return p.model_alias;
  if (p.model_path) return p.model_path.split("/").pop().replace(/\.gguf$/, "");
  return s.server.up ? "llama-server" : "no server";
}

function header(s) {
  $("model").textContent = modelName(s);
  document.title = (s.live.state === "generating" && s.live.decode ? rate(s.live.decode) + " tok/s · " : "") + "Scoria · " + modelName(s);
  const p = s.props || {};
  const chips = [];
  if (p.n_ctx) chips.push(tok(p.n_ctx) + " ctx");
  if (p.build_info) chips.push(p.build_info);
  $("build").hidden = !chips.length;
  $("build").textContent = chips.join(" · ");
  const L = s.live, el = $("state");
  let text = { idle: "Idle", reading: "Reading prompt", generating: "Generating", offline: "Offline" }[L.state] || L.state;
  if (L.state === "offline" && s.server.error) text = "Offline · " + s.server.error;
  if (L.deferred) text += " · " + L.deferred + " queued";
  el.textContent = text;
  el.dataset.s = L.state;
  const pr = L.progress;
  $("pct").hidden = $("pbar").hidden = !pr;
  if (pr) {
    const f = pr[0] / pr[1];
    $("pct").textContent = Math.floor(f * 100) + "%";
    $("pbar").firstElementChild.style.width = (f * 100).toFixed(1) + "%";
  }
  $("host").textContent = s.host + " · " + (s.server.url || "").replace(/^https?:\/\//, "");
}

function lastDone(s) { return s.requests.find((r) => r.timing && (r.timing.eval_tps || r.timing.prompt_tps)) || s.requests[0]; }
function reqTokens(r) {
  const tm = r.timing || {};
  const out = tm.eval_n ?? r.decoded;
  const prompt = r.prompt ?? (r.n_tokens != null && out != null ? r.n_tokens - out : null);
  const cached = r.cached ?? (prompt != null && tm.prompt_n != null ? Math.max(0, prompt - tm.prompt_n) : null);
  return { prompt, cached, out, fresh: tm.prompt_n ?? r.processed };
}
function reqRates(r) {
  const tm = r.timing || {};
  const ft = r.first_token, end = r.end ?? r.last;
  const pre = tm.prompt_tps ?? (ft && r.processed ? r.processed / Math.max(0.05, ft - r.start) : null);
  const dec = tm.eval_tps ?? (ft && end && r.decoded > 1 ? r.decoded / Math.max(0.05, end - ft) : null);
  return { pre, dec };
}
function recent(name, n = 3) {
  const a = st.series[name] || [];
  const vals = [];
  for (let i = a.length - 1; i >= 0 && vals.length < n; i--) { if (a[i][1] == null) break; vals.push(a[i][1]); }
  return vals.length ? vals.reduce((x, y) => x + y, 0) / vals.length : null;
}

function hero(s) {
  const L = s.live, m = s.metrics || {}, t1 = s.now, last = lastDone(s);
  const live = s.slots.find((x) => x.phase !== "idle");
  // decode
  const dv = $("dec-v"), pv = $("pre-v");
  let dsub = "", psub = "";
  const liveDec = recent("decode") ?? (L.decode || null);
  if (L.state === "generating" && liveDec) {
    const r = liveDec;
    dv.innerHTML = rate(r) + "<small>tok/s</small>";
    dv.className = "v big live";
    if (live) dsub = `task ${live.task} · ${num(live.decoded)} tokens`;
  } else if (last) {
    const rr = reqRates(last);
    dv.innerHTML = rate(rr.dec) + "<small>tok/s</small>";
    dv.className = "v big " + (rr.dec != null ? "idle" : "none");
    dsub = `last request · ${num(reqTokens(last).out)} tokens`;
  } else { dv.innerHTML = "-"; dv.className = "v big none"; }
  const acc = last?.timing?.accept;
  if (m.draft_total) {
    const a = m.accepted_total / m.draft_total;
    dsub += (dsub ? " · " : "") + `draft ${num((acc ?? a) * 100, 0)}% accepted`;
  }
  $("dec-sub").textContent = dsub;
  $("dec-k").textContent = m.predicted_seconds_total ? "mean " + rate(m.predicted_total / m.predicted_seconds_total) + " tok/s" : "";
  // prefill
  const livePre = recent("prefill") ?? (L.prefill || null);
  if (L.state === "reading" && livePre) {
    const r = livePre;
    pv.innerHTML = rate(r) + "<small>tok/s</small>";
    pv.className = "v mid live";
    if (live) psub = `${tok(live.processed)} / ${tok(Math.max(0, live.prompt - live.cached))} new · ${tok(live.cached)} cached`;
  } else if (last) {
    const rr = reqRates(last);
    pv.innerHTML = rate(rr.pre) + "<small>tok/s</small>";
    pv.className = "v mid " + (rr.pre != null ? "idle" : "none");
    const tk = reqTokens(last);
    psub = `last request · ${tok(tk.fresh)} new · ${tok(tk.cached)} cached`;
  } else { pv.innerHTML = "-"; pv.className = "v mid none"; }
  $("pre-sub").textContent = psub;
  $("pre-k").textContent = m.prompt_seconds_total ? "mean " + rate(m.prompt_tokens_total / m.prompt_seconds_total) + " tok/s" : "";
  const W = 300;
  chart("dec-chart", "decode", { window: W, fmt: (v) => num(v) });
  chart("pre-chart", "prefill", { window: W, color: "var(--ember-hot)", fmt: (v) => tok(v), smooth: 5, gap: 12 });
}

/* ---------- VRAM honeycomb ---------- */
let mapGeo = null;
function vram(s) {
  const g = s.gpus[0];
  const mem = s.metrics?.memory;
  const el = $("mem-map");
  let total = g?.vram_total, used = g?.vram_used;
  let cats = [];
  const dev = mem?.gpu ? Object.keys(mem.gpu)[0] : null;
  if (dev) {
    const k = mem.gpu[dev], d = mem.device?.[dev] || {};
    total = total || d.total;
    if (used == null && d.total != null) used = d.total - d.free;
    const kvRes = Math.max(0, (k.kv_cache || 0) - (k.kv_cache_hosted || 0));
    cats = [
      { n: "Weights", c: "var(--m-weights)", b: k.dense_weights || 0 },
      { n: "Experts", c: "var(--m-experts)", b: (k.experts_pool || 0) + (k.experts_zones || 0), id: "exp" },
      { n: "KV cache", c: "var(--m-kv)", b: kvRes },
      { n: "Compute", c: "var(--m-compute)", b: k.compute || 0 },
    ];
    const known = cats.reduce((a, c) => a + c.b, 0);
    cats.push({ n: "Other", c: "var(--m-other)", b: Math.max(0, (used || known) - known) });
  } else if (used != null) {
    cats = [{ n: "Used", c: "var(--m-weights)", b: used }];
  }
  if (!total) {
    $("mem-leg").innerHTML = "";
    $("mem-key").innerHTML = `<span>${s.gpu_source ? "" : "no GPU telemetry"}</span>`;
    el.innerHTML = "";
    return;
  }
  const free = Math.max(0, total - cats.reduce((a, c) => a + c.b, 0));
  $("mem-h").innerHTML = `VRAM <span>${bytes(used).replace(/<[^>]+>/g, " ")}/ ${bytes(total, 0).replace(/<[^>]+>/g, " ")}</span>`;
  $("mem-leg").innerHTML = cats.filter((c) => c.b > 64 * MiB || c.n === "Weights").map((c) =>
    `<div><span style="--c:${c.c}">${c.n}</span><b>${bytes(c.b)}</b></div>`).join("") +
    `<div><span class="free">Free</span><b>${bytes(free)}</b></div>`;

  // geometry: pointy-top hexes in offset rows, sized to the box
  const W = el.clientWidth, H = el.clientHeight;
  const N = 96;
  if (!mapGeo || mapGeo.W !== W || mapGeo.H !== H) {
    let best = null;
    for (let cols = 6; cols <= 24; cols++) {
      const rows = Math.ceil(N / cols);
      const r = Math.min(W / (cols * Math.sqrt(3) + Math.sqrt(3) / 2), H / (rows * 1.5 + 0.5));
      if (!best || r > best.r) best = { cols, rows, r };
    }
    const { cols, rows, r } = best, hw = Math.sqrt(3) * r;
    const ox = (W - (cols * hw + hw / 2)) / 2, oy = (H - (rows * 1.5 * r + 0.5 * r)) / 2;
    const cells = [];
    for (let i = 0; i < N; i++) {
      const row = Math.floor(i / cols), col = i % cols;
      const cx = ox + hw / 2 + col * hw + (row % 2 ? hw / 2 : 0), cy = oy + r + row * 1.5 * r;
      const rr = r * 0.9;
      const pts = [0, 1, 2, 3, 4, 5].map((k) => { const a = Math.PI / 180 * (60 * k - 30); return (cx + rr * Math.cos(a)).toFixed(1) + "," + (cy + rr * Math.sin(a)).toFixed(1); }).join(" ");
      cells.push(pts);
    }
    mapGeo = { W, H, cells };
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" aria-hidden="true">${cells.map((p, i) => `<polygon points="${p}" data-i="${i}"/>`).join("")}</svg>`;
  }
  // assign cells to categories in order
  const per = total / N;
  const assign = [];
  let acc = 0;
  for (const c of cats) {
    const start = Math.round(acc / per); acc += c.b; const end = Math.min(N, Math.round(acc / per));
    for (let i = start; i < end; i++) assign[i] = c;
  }
  // expert-cache misses light a few expert cells while the model runs
  const moe = s.metrics?.moe ? Object.values(s.metrics.moe)[0] : null;
  let hotN = 0;
  if (moe && moe.probes_hit != null) {
    const p = [moe.probes_hit, moe.probes_miss];
    if (st.lastProbe) {
      const dh = p[0] - st.lastProbe[0], dm = p[1] - st.lastProbe[1];
      if (dh + dm > 0) hotN = Math.min(8, Math.ceil((dm / (dh + dm)) * 60));
    }
    st.lastProbe = p;
  }
  const expCells = assign.map((c, i) => (c && c.id === "exp" ? i : -1)).filter((i) => i >= 0);
  const hot = new Set();
  for (let k = 0; k < hotN && expCells.length; k++) hot.add(expCells[Math.floor(Math.random() * expCells.length)]);
  el.querySelectorAll("polygon").forEach((pg, i) => {
    const c = assign[i];
    if (!c) { pg.setAttribute("class", "free"); pg.style.fill = ""; pg.style.fillOpacity = ""; return; }
    pg.setAttribute("class", hot.has(i) ? "hot" : "");
    pg.style.fill = c.c;
    pg.style.fillOpacity = hot.has(i) ? 1 : (0.5 + ((i * 2654435761) % 997) / 997 * 0.35).toFixed(2);
  });
  let right = g ? esc(g.name) : "";
  if (moe && moe.hit != null) right = `expert hit <i>${num(moe.hit * 100, 1)}%</i> · pool <i>${num(moe.pool_used)}/${num(moe.pool_total)}</i>`;
  $("mem-key").innerHTML = `<span>1 cell = ${bytes(per, 2).replace(/<[^>]+>/g, " ")}</span><span>${right}</span>`;
}

/* ---------- tabs ---------- */
function requests(s) {
  const rows = [];
  for (const sl of s.slots.filter((x) => x.phase !== "idle")) {
    rows.push(`<tr class="live"><td>now</td><td>${sl.task}</td><td class="r">${tok(sl.prompt)}</td><td class="r">${tok(sl.cached)}</td>` +
      `<td class="r">${rate(sl.prefill_rate)}</td><td class="r">${num(sl.decoded)}</td><td class="r">${rate(sl.decode_rate)}</td><td class="r">-</td><td class="r">${sl.phase}</td></tr>`);
  }
  for (const r of s.requests) {
    const rr = reqRates(r), tm = r.timing || {}, tk = reqTokens(r);
    const total = tm.total_ms ? tm.total_ms / 1000 : (r.end ?? r.last) - r.start;
    rows.push(`<tr><td class="dim">${clock(r.start)}</td><td>${r.task}</td><td class="r">${tok(tk.prompt)}</td><td class="r dim">${tok(tk.cached)}</td>` +
      `<td class="r">${rate(rr.pre)}</td><td class="r">${num(tk.out)}</td><td class="r rate">${rate(rr.dec)}</td>` +
      `<td class="r">${tm.accept != null ? num(tm.accept * 100, 0) + "%" : "-"}</td><td class="r">${dur(total)}</td></tr>`);
  }
  const table = rows.length
    ? `<table><thead><tr><th>Time</th><th>Task</th><th class="r">Prompt</th><th class="r">Cached</th><th class="r">Prefill t/s</th><th class="r">Output</th><th class="r">Decode t/s</th><th class="r">Draft</th><th class="r">Time</th></tr></thead><tbody>${rows.join("")}</tbody></table>`
    : `<div class="empty">No requests yet. Rates come from the server's /slots; exact timings from its log${s.log_source ? "" : " (start Scoria with --log-file or --journal-unit)"}.</div>`;

  const m = s.metrics || {};
  const done = s.requests.slice(0, 30).reverse();
  const kv = (a, b) => `<div><dt>${a}</dt><dd>${b}</dd></div>`;
  let draft = "";
  if (m.draft_total) {
    const pos = m.accepted_per_pos || [];
    const maxp = Math.max(...pos, 1);
    draft = `<h3>Speculative decoding</h3><dl class="kv">` +
      kv("Accepted", num(m.accepted_total / m.draft_total * 100, 1) + "%") +
      kv("Tokens per draft", num(1 + m.accepted_total / Math.max(1, m.drafts), 2)) + `</dl>` +
      (pos.length ? `<div class="pos">${pos.map((v, i) => `<div><i style="height:${(v / maxp * 100).toFixed(0)}%"></i><em>+${i + 1}</em></div>`).join("")}</div>` : "");
  }
  $("p-req").innerHTML = `<div class="rq"><div>${table}</div>` +
    `<div class="side"><h3>Decode <span>last ${done.length}</span></h3><div class="cx" id="rq-dec"></div><h3>Prefill <span>tok/s</span></h3><div class="cx" id="rq-pre"></div></div>` +
    `<div class="fixed"><h3>Since server start</h3><dl class="kv">` +
    kv("Prompt tokens", tok(m.prompt_tokens_total)) + kv("Served from cache", tok(m.prompt_cached_total)) +
    kv("Generated", tok(m.predicted_total)) +
    kv("Mean prefill", m.prompt_seconds_total ? rate(m.prompt_tokens_total / m.prompt_seconds_total) + '<span class="u">tok/s</span>' : "-") +
    kv("Mean decode", m.predicted_seconds_total ? rate(m.predicted_total / m.predicted_seconds_total) + '<span class="u">tok/s</span>' : "-") +
    kv("Largest context", tok(m.n_tokens_max)) +
    (m.prompt_cache_hit != null ? kv("Prompt cache hit", num(m.prompt_cache_hit * 100, 1) + "%") : "") +
    `</dl>${draft}</div></div>`;
  bars($("rq-dec"), done.map((r) => reqRates(r).dec), "var(--accent)", (v) => num(v));
  bars($("rq-pre"), done.map((r) => reqRates(r).pre), "var(--ember-hot)", (v) => tok(v));
}

function slots(s) {
  if (!s.slots.length) { $("p-slots").innerHTML = `<div class="empty">${s.server.up ? "The server does not expose /slots (start llama-server with --slots)." : "Server offline."}</div>`; return; }
  const h = `<div class="srw h"><span>Slot</span><span>State</span><span>Context</span><span>Prompt</span><span>Output</span><span>Rate</span></div>`;
  const rows = s.slots.map((x) => {
    const n = x.n_ctx || 1, busy = x.phase !== "idle";
    const c = (x.cached / n) * 100, p = (Math.min(x.processed, Math.max(0, x.prompt - x.cached)) / n) * 100, d = (x.decoded / n) * 100;
    const used = x.cached + x.processed + x.decoded;
    const r = x.phase === "reading" ? x.prefill_rate : x.decode_rate;
    return `<div class="srw"><span class="p">${x.id}</span><span class="p ${busy ? "hot" : ""}">${x.phase}<small>${x.task >= 0 ? "task " + x.task : ""}</small></span>` +
      `<span><div class="ctxbar"><i style="width:${c}%;background:var(--m-weights);opacity:.55"></i><i style="width:${p}%;background:var(--ember-hot)"></i><i style="width:${d}%;background:var(--accent)"></i></div>` +
      `<div class="ctxlab">${tok(busy ? used : x.prompt + x.decoded)} / ${tok(n)} tokens${x.cached ? " · " + tok(x.cached) + " cached" : ""}${x.speculative ? " · speculative" : ""}</div></span>` +
      `<span class="p">${tok(x.prompt)}<small>${x.phase === "reading" ? tok(x.processed) + " read" : "tokens"}</small></span>` +
      `<span class="p">${num(x.decoded)}<small>${x.max_tokens > 0 ? "max " + tok(x.max_tokens) : "tokens"}</small></span>` +
      `<span class="p ${busy ? "hot" : ""}">${busy ? rate(r) : "-"}<small>${busy ? "tok/s" : ""}</small></span></div>`;
  }).join("");
  $("p-slots").innerHTML = `<div class="slots">${h}${rows}</div>`;
}

function hardware(s) {
  const t1 = s.now, W = 300;
  const gpus = s.gpus.map((g) => {
    const i = g.index;
    const sub = [g.arch, g.cus ? g.cus + " CU" : null, g.vram_type].filter(Boolean).join(" · ");
    const met = (id, lbl, val, unit, extra) => `<div class="met"><div class="row"><span class="lbl">${lbl}</span><span class="num">${val == null ? "-" : val}${val == null ? "" : '<span class="u">' + unit + "</span>"}</span></div><div class="spark" id="${id}"></div>${extra || ""}</div>`;
    const cell = (a, b, cls) => `<div><dt>${a}</dt><dd class="${cls || ""}">${b}</dd></div>`;
    return `<div class="gpu"><div class="gh"><span class="gn">${esc(g.name)}</span><span class="gm">${esc(sub)}</span></div>` +
      `<div class="gch">` +
      met(`sp-u${i}`, "Utilization", g.util == null ? null : num(g.util), "%") +
      met(`sp-p${i}`, "Power", g.power == null ? null : num(g.power), g.power_cap ? "W / " + num(g.power_cap) : "W") +
      met(`sp-t${i}`, "Temperature", g.temp == null ? null : num(g.temp), "°C") +
      met(`sp-v${i}`, "VRAM", g.vram_used == null ? null : num(g.vram_used / GiB, 1), "/ " + num(g.vram_total / GiB, 0) + " GiB") +
      `</div><dl class="cells">` +
      cell("Core clock", u(g.clock == null ? null : num(g.clock), "MHz")) +
      cell("Memory clock", u(g.mem_clock == null ? null : num(g.mem_clock), "MHz")) +
      cell("Memory busy", u(g.mem_util == null ? null : num(g.mem_util), "%")) +
      cell(g.vendor === "amd" ? "Hotspot · mem" : "Fan", g.vendor === "amd" ? (g.hotspot == null ? "-" : num(g.hotspot) + " · " + num(g.mem_temp) + '<span class="u">°C</span>') : u(g.fan == null ? null : num(g.fan), "%"),
        g.hotspot > 95 ? "warn" : "") +
      cell(g.vendor === "amd" ? "Fan" : "PCIe", g.vendor === "amd" ? (g.fan_rpm != null ? num(g.fan_rpm) + '<span class="u">rpm</span>' : "-") : esc(g.pcie || "-")) +
      cell("GPU faults", s.kernel_source ? (s.kernel_errors ? num(s.kernel_errors) + '<span class="u">since boot</span>' : "none") : "-", s.kernel_errors ? "err" : "") +
      cell("PCIe", esc(g.pcie || "-")) +
      cell("Throttle", esc(g.throttle || "none"), g.throttle ? "warn" : "") +
      cell("GTT", g.gtt_used != null ? bytes(g.gtt_used) : "-") +
      `</dl></div>`;
  }).join("");
  const sy = s.system || {}, m = s.metrics || {};
  const kv = (a, b) => `<div><dt>${a}</dt><dd>${b}</dd></div>`;
  const ramF = sy.mem_total ? sy.mem_used / sy.mem_total * 100 : 0;
  let avalon = "";
  const moe = m.moe ? Object.values(m.moe)[0] : null;
  const host = m.memory?.host?.CPU;
  if (moe || host) {
    avalon = `<h3>Engine memory</h3><dl class="kv">` +
      (host?.dense_weights ? kv("Weights in RAM", bytes(host.dense_weights)) : "") +
      (m.host_avail != null ? kv("Host available", bytes(m.host_avail)) : "") +
      (moe ? kv("Expert cache hit", num(moe.hit * 100, 1) + "%") + kv("Pool", num(moe.pool_used) + " / " + num(moe.pool_total)) +
        kv("Fills · evictions", num(moe.fills_total) + " · " + num(moe.evictions_total)) +
        (moe.wait_count ? kv("Mean miss wait", num(moe.wait_sum / moe.wait_count * 1000, 2) + '<span class="u">ms</span>') : "") +
        ((moe.fill_failures_total || moe.dispatch_failures_total) ? kv("Failures", num((moe.fill_failures_total || 0) + (moe.dispatch_failures_total || 0))) : "") : "") +
      `</dl>`;
  }
  const side = `<div class="side"><h3>Host <span>${esc(s.host)}</span></h3>` +
    `<dl class="kv">${kv("CPU", u(sy.cpu == null ? null : num(sy.cpu, 0), "% of " + (sy.cpus || "?")))}${kv("Load", sy.load ? sy.load.map((x) => num(x, 2)).join(" ") : "-")}</dl>` +
    `<div class="spark" id="sp-cpu" style="height:34px;margin:4px 0 10px"></div>` +
    `<dl class="kv">${kv("Memory", sy.mem_total ? bytes(sy.mem_used) + " / " + bytes(sy.mem_total, 0) : "-")}</dl>` +
    `<div class="hbar"><i style="width:${ramF}%;background:var(--m-weights)"></i></div>` +
    `<dl class="kv">${kv("Swap", bytes(sy.swap_used || 0))}${kv("Uptime", dur(sy.uptime))}</dl>${avalon}</div>`;
  $("p-hw").innerHTML = `<div class="hw"><div class="gpus" style="--n:${Math.min(2, s.gpus.length || 1)}">${gpus || `<div class="empty">No GPU telemetry (${s.gpu_source ? s.gpu_source : "amd-smi, nvidia-smi and the amdgpu sysfs not found"}).</div>`}</div>${side}</div>`;
  for (const g of s.gpus) {
    const i = g.index, o = { window: W, gap: 5, ticks: false, xl: false };
    chart(`sp-u${i}`, `gpu${i}.util`, { ...o, max: 100, color: "var(--accent)" });
    chart(`sp-p${i}`, `gpu${i}.power`, { ...o, max: g.power_cap || undefined, color: "var(--ember-hot)" });
    chart(`sp-t${i}`, `gpu${i}.temp`, { ...o, max: 100, color: "var(--sulfur)" });
    chart(`sp-v${i}`, `gpu${i}.vram_used`, { ...o, max: g.vram_total || undefined, color: "var(--glass)" });
  }
  chart("sp-cpu", "cpu", { window: W, max: 100, ticks: false, xl: false, color: "var(--m-weights)" });
}

let logRendered = 0;
function logs(s) {
  const el = $("log");
  $("log-status").textContent = (s.log_source ? "Server log: " + s.log_source : "No server log (use --log-file or --journal-unit)") +
    (s.kernel_source ? " · kernel GPU faults via " + s.kernel_source : "");
  if (st.logs.length < logRendered || el.childElementCount !== logRendered) { el.innerHTML = ""; logRendered = 0; }
  const frag = document.createDocumentFragment();
  for (const l of st.logs.slice(logRendered)) {
    const d = document.createElement("div");
    d.className = l.lvl;
    d.innerHTML = `<i>${clock(l.t)}</i><span>${esc(l.msg)}</span>`;
    frag.appendChild(d);
  }
  el.appendChild(frag);
  while (el.childElementCount > 2000) el.removeChild(el.firstChild);
  logRendered = el.childElementCount;
  if (st.follow && st.tab === "logs") el.scrollTop = el.scrollHeight;
}

function footer(s) {
  const last = [...st.logs].reverse().find((l) => !/^\[mem\]|print_timing|get_availabl/.test(l.msg)) || st.logs[st.logs.length - 1];
  $("ticker-t").textContent = last ? clock(last.t) + "  " + last.msg.replace(/\s+/g, " ") : "";
  $("ticker").dataset.lvl = last ? last.lvl : "";
  const m = s.metrics || {};
  $("totals").innerHTML = `<b>${num(s.requests.length)}</b> requests · <b>${tok(m.predicted_total)}</b> generated` +
    (s.kernel_errors ? ` · <b class="err">${s.kernel_errors}</b> GPU faults since boot` : "");
  $("src").textContent = "gpu " + (s.gpu_source || "none") + " · scoria " + s.v;
}

/* ---------- interaction ---------- */
function setTab(t) {
  st.tab = t;
  for (const b of document.querySelectorAll("#tabs button")) b.setAttribute("aria-selected", b.dataset.t === t ? "true" : "false");
  for (const p of ["req", "slots", "hw", "logs"]) $("p-" + p).hidden = p !== t;
  $("lfilter").hidden = t !== "logs";
  $("jump").hidden = true;
  render();
  if (t === "logs") { const el = $("log"); el.scrollTop = el.scrollHeight; st.follow = true; }
}
document.addEventListener("DOMContentLoaded", () => {
  for (const b of document.querySelectorAll("#tabs button")) b.addEventListener("click", () => setTab(b.dataset.t));
  for (const b of document.querySelectorAll("#lfilter button")) b.addEventListener("click", () => {
    st.lfilter = b.dataset.f;
    for (const x of document.querySelectorAll("#lfilter button")) x.setAttribute("aria-pressed", x === b ? "true" : "false");
    $("log").className = st.lfilter === "all" ? "" : "f-" + st.lfilter;
    $("log").scrollTop = $("log").scrollHeight;
  });
  $("ticker").addEventListener("click", () => setTab("logs"));
  $("log").addEventListener("scroll", () => {
    const el = $("log");
    st.follow = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    $("jump").hidden = st.follow || st.tab !== "logs";
  });
  $("jump").addEventListener("click", () => { const el = $("log"); el.scrollTop = el.scrollHeight; st.follow = true; $("jump").hidden = true; });
  document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = { r: "req", s: "slots", h: "hw", l: "logs", 1: "req", 2: "slots", 3: "hw", 4: "logs" }[e.key];
    if (k) setTab(k);
  });
  window.addEventListener("resize", () => { mapGeo = null; render(); });
  poll(true);
  animate();
  let n = 0;
  setInterval(() => { n++; poll(n % 120 === 0); }, 1000);
});
