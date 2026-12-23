/**
 * The full load test report as one standalone HTML file: no scripts, no external files, charts as inline
 * SVG. Modelled on what JMeter's HTML dashboard and Gatling's report show (summary, Apdex, statistics per
 * endpoint, errors by type and endpoint, response time distribution and ranges, charts over time), plus
 * QA Lens's own pass/fail checks and the Issues they filed. Opens in a browser, prints to PDF.
 */
import {
  apdexScore,
  failType,
  fmtMinutes,
  measuredTotal,
  PRESET_INFO,
  type ApdexCounts,
  type LoadReport,
  type Stat,
} from "./load";

export type LoadReportMeta = {
  project: string;
  module: string;
  runId: string;
  status: string;
  error?: string | null;
  finishedAt?: Date | null;
  issues: { code: string; title: string; severity: string; confidence: number; status: string }[];
  /** Absolute links back to the app; left out when unknown. */
  links?: { run: string; csv?: string; issues: string };
  reviewThreshold: number;
};

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const num = (n: number) => n.toLocaleString("en-US");
const ms = (n: number | undefined) => (n === undefined ? "–" : n >= 10_000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`);
const pct = (n: number) => `${Math.round(n * 100) / 100}%`;
const clock = (sec: number) => `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;
const bytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} KB` : `${n} B`);

/** Categorical colours that read on both light and dark backgrounds. */
const PALETTE = ["#3b82f6", "#e5579a", "#14a37f", "#d99a1e", "#8b5cf6", "#0ea5c6", "#e05a4f", "#6aa84f"];
const color = (i: number) => PALETTE[i % PALETTE.length];

function apdexLabel(score: number) {
  if (score >= 0.94) return "Excellent";
  if (score >= 0.85) return "Good";
  if (score >= 0.7) return "Fair";
  if (score >= 0.5) return "Poor";
  return "Unacceptable";
}

// ---------- charts (inline SVG) ----------

type Series = { name: string; color: string; points: [number, number][]; dashed?: boolean };

function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * p) return m * p;
  return 10 * p;
}

function lineChart(opts: { series: Series[]; xMax: number; yFmt: (v: number) => string; limit?: { value: number; label: string }; xFmt?: (v: number) => string; scatter?: boolean }) {
  const W = 920;
  const H = 240;
  const L = 64;
  const R = 16;
  const T = 12;
  const B = 28;
  const all = opts.series.flatMap((s) => s.points.map((p) => p[1]));
  const yMax = niceMax(Math.max(opts.limit?.value ?? 0, ...all, 0) * 1.08);
  const xMax = Math.max(1, opts.xMax);
  const x = (v: number) => L + (v / xMax) * (W - L - R);
  const y = (v: number) => T + (1 - v / yMax) * (H - T - B);
  const xFmt = opts.xFmt ?? clock;
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" class="chart">`;
  for (let i = 0; i <= 4; i++) {
    const v = (yMax / 4) * i;
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${L - 8}" y="${y(v) + 4}" class="axis" text-anchor="end">${esc(opts.yFmt(v))}</text>`;
  }
  // Round ticks: whole seconds or minutes on a time axis, round numbers on a users axis.
  const steps = opts.xFmt ? [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000] : [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
  const tick = steps.find((st) => xMax / st <= 8) ?? xMax / 6;
  for (let v = 0; v <= xMax + 1e-9; v += tick) {
    const anchor = x(v) > W - R - 30 ? "end" : "middle";
    svg += `<line x1="${x(v)}" x2="${x(v)}" y1="${H - B}" y2="${H - B + 4}" class="grid"/><text x="${x(v)}" y="${H - 8}" class="axis" text-anchor="${anchor}">${esc(xFmt(v))}</text>`;
  }
  if (opts.limit) {
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(opts.limit.value)}" y2="${y(opts.limit.value)}" class="limit"/><text x="${W - R}" y="${y(opts.limit.value) - 5}" class="axis limit-text" text-anchor="end">${esc(opts.limit.label)}</text>`;
  }
  for (const s of opts.series) {
    if (!s.points.length) continue;
    if (opts.scatter) {
      for (const [a, b] of s.points) svg += `<circle cx="${x(a).toFixed(1)}" cy="${y(b).toFixed(1)}" r="3.5" fill="${s.color}" fill-opacity="0.75"/>`;
    } else {
      const d = s.points.map(([a, b], i) => `${i ? "L" : "M"}${x(a).toFixed(1)},${y(b).toFixed(1)}`).join("");
      svg += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2"${s.dashed ? ' stroke-dasharray="5 4"' : ""} stroke-linejoin="round"/>`;
    }
  }
  svg += "</svg>";
  const legend = opts.series.length > 1 ? `<div class="legend">${opts.series.map((s) => `<span><i style="background:${s.color}"></i>${esc(s.name)}</span>`).join("")}</div>` : "";
  return svg + legend;
}

function barChart(rows: { label: string; value: number; color?: string }[], fmt: (v: number) => string) {
  const W = 920;
  const rowH = 26;
  const L = 150;
  const max = Math.max(1, ...rows.map((r) => r.value));
  let svg = `<svg viewBox="0 0 ${W} ${rows.length * rowH + 6}" role="img" class="chart">`;
  rows.forEach((r, i) => {
    const w = (r.value / max) * (W - L - 110);
    const yy = i * rowH + 4;
    svg += `<text x="${L - 10}" y="${yy + 15}" class="axis" text-anchor="end">${esc(r.label)}</text><rect x="${L}" y="${yy}" width="${Math.max(r.value ? 2 : 0, w)}" height="${rowH - 8}" rx="3" fill="${r.color ?? PALETTE[0]}"/><text x="${L + w + 8}" y="${yy + 15}" class="axis">${esc(fmt(r.value))}</text>`;
  });
  return svg + "</svg>";
}

/** One stacked bar per row: share of each band. */
function stackedBars(rows: { label: string; parts: { value: number; color: string }[] }[], bands: { name: string; color: string }[]) {
  const html = rows
    .map((r) => {
      const total = r.parts.reduce((n, p) => n + p.value, 0) || 1;
      const segs = r.parts
        .filter((p) => p.value)
        .map((p) => `<span style="width:${((p.value / total) * 100).toFixed(2)}%;background:${p.color}" title="${num(p.value)}"></span>`)
        .join("");
      return `<div class="stack-row"><div class="stack-label">${esc(r.label)}</div><div class="stack">${segs}</div><div class="stack-n">${r.parts.map((p) => num(p.value)).join(" · ")}</div></div>`;
    })
    .join("");
  return html + `<div class="legend">${bands.map((b) => `<span><i style="background:${b.color}"></i>${esc(b.name)}</span>`).join("")}</div>`;
}

function donut(ok: number, failed: number) {
  const total = ok + failed || 1;
  const r = 52;
  const c = 2 * Math.PI * r;
  const f = (failed / total) * c;
  return `<svg viewBox="0 0 140 140" class="donut" role="img"><circle cx="70" cy="70" r="${r}" fill="none" stroke="var(--ok)" stroke-width="20"/>${
    failed ? `<circle cx="70" cy="70" r="${r}" fill="none" stroke="var(--bad)" stroke-width="20" stroke-dasharray="${f.toFixed(2)} ${(c - f).toFixed(2)}" transform="rotate(-90 70 70)"/>` : ""
  }<text x="70" y="68" text-anchor="middle" class="donut-big">${pct((ok / total) * 100)}</text><text x="70" y="90" text-anchor="middle" class="axis">passed</text></svg>`;
}

// ---------- tables ----------

const statCells = (s: Stat, seconds: number, a?: ApdexCounts) =>
  `<td>${num(s.count)}</td><td>${num(s.failed)}</td><td class="${s.errorPct > 0 ? "bad" : ""}">${pct(s.errorPct)}</td><td>${ms(s.avg)}</td><td>${ms(s.min)}</td><td>${ms(s.p50)}</td><td>${ms(s.p90)}</td><td>${ms(s.p95)}</td><td>${ms(s.p99)}</td><td>${ms(s.max)}</td><td>${seconds > 0 ? (s.count / seconds).toFixed(1) : "–"}</td>${
    a ? `<td>${apdexScore(a).toFixed(2)}</td>` : "<td>–</td>"
  }`;

// ---------- the page ----------

export function loadReportHtml(report: LoadReport, meta: LoadReportMeta): string {
  const d = report.detail;
  const s = report.settings;
  const info = PRESET_INFO[report.preset];
  const fails = report.verdicts.filter((v) => v.status === "FAIL").length;
  const passes = report.verdicts.filter((v) => v.status === "PASS").length;
  const judged = measuredTotal(report);
  const result = meta.status === "CANCELLED" ? ["Stopped", "warn"] : fails ? ["Failed", "bad"] : judged ? ["Passed", "ok"] : ["Not judged", "warn"];
  const seconds = Math.max(1, report.seconds);
  const started = new Date(report.startedAt);
  const ended = new Date(started.getTime() + report.seconds * 1000);
  const when = (t: Date) => t.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const peakRps = Math.max(0, ...report.timeline.map((p) => p.rps));
  const T = d?.apdex.t ?? s.p95Ms;
  const F = d?.apdex.f ?? s.p95Ms * 4;

  const sections: string[] = [];

  // Summary
  const card = (label: string, big: string, foot: string, tone = "") => `<div class="card ${tone}"><div class="label">${esc(label)}</div><div class="big">${big}</div><div class="foot">${foot}</div></div>`;
  sections.push(`<section id="summary"><h2>Summary</h2><div class="cards">
${card("Result", esc(result[0]), `${passes} checks passed · ${fails} failed`, result[1])}
${card("Requests", num(report.total.count), `${num(report.total.failed)} failed (${pct(report.total.errorPct)})`, report.total.errorPct > s.errorPct ? "bad" : report.total.failed ? "warn" : "")}
${card("Throughput", `${report.total.rps} req/s`, `peak ${peakRps} req/s · cap ${num(report.rpsCap)}`)}
${card("Response time p95", ms(report.total.p95), `avg ${ms(report.total.avg)} · p99 ${ms(report.total.p99)} · max ${ms(report.total.max)}`)}
${card("Apdex", d ? apdexScore(d.apdex.total).toFixed(2) : "–", d ? `${apdexLabel(apdexScore(d.apdex.total))} · T ${ms(T)}, F ${ms(F)}` : "not recorded for this run")}
${card("Users", num(report.peakUsers), `peak · ${num(s.users)} planned at peak`)}
${card("Duration", fmtMinutes(report.seconds), `planned ${fmtMinutes(report.plannedSeconds)}`)}
${card("Data received", d ? bytes(d.bytesReceived) : "–", d ? `${bytes(Math.round(d.bytesReceived / seconds))}/s${report.engine === "k6" ? " · with headers" : " · bodies only"}` : "")}
</div>
${judged ? `<p class="muted">The pass or fail checks judge ${report.preset === "stress" ? "the stress steps up to the expected peak" : report.preset === "spike" ? "the baseline before the spike" : "the time at peak"}; ramp-up and ramp-down are left out. The numbers on this page cover the whole run.</p>` : `<p class="muted">The run ended before the stages that are judged, so its numbers are shown but not judged.</p>`}
${meta.error ? `<p class="note bad">${esc(meta.error)}</p>` : ""}
${report.previous ? `<p class="muted">Last comparable run (${esc(when(new Date(report.previous.at)))}): p95 ${ms(report.previous.p95)}, errors ${pct(report.previous.errorPct)}, ${report.previous.rps} req/s.</p>` : ""}
</section>`);

  // Checks and issues
  const tone = (st: string) => (st === "PASS" ? "ok" : st === "FAIL" ? "bad" : "info");
  sections.push(`<section id="checks"><h2>Checks</h2><table><thead><tr><th>Result</th><th>Check</th><th>Detail</th></tr></thead><tbody>${report.verdicts
    .map((v) => `<tr><td><span class="pill ${tone(v.status)}">${v.status === "PASS" ? "Pass" : v.status === "FAIL" ? "Fail" : "Info"}</span></td><td>${esc(v.title)}</td><td class="muted">${esc(v.detail)}</td></tr>`)
    .join("")}</tbody></table>
<h3>Issues filed</h3>${
    meta.issues.length
      ? `<table><thead><tr><th>ID</th><th>Severity</th><th>Issue</th><th>Confidence</th></tr></thead><tbody>${meta.issues
          .map((i) => `<tr><td class="mono">${esc(i.code)}</td><td>${esc(i.severity)}</td><td>${esc(i.title)}</td><td>${i.confidence}%${i.confidence < meta.reviewThreshold && i.status === "OPEN" ? ' <span class="pill warn">Needs review</span>' : ""}</td></tr>`)
          .join("")}</tbody></table>${meta.links ? `<p class="muted"><a href="${esc(meta.links.issues)}">Open these issues in QA Lens</a></p>` : ""}`
      : `<p class="muted">No issues were filed by this run.</p>`
  }</section>`);

  // Statistics
  const stepApdex = (i: number) => d?.apdex.steps[i];
  sections.push(`<section id="statistics"><h2>Statistics</h2>
<div class="split"><div>${donut(report.total.count - report.total.failed, report.total.failed)}<p class="center muted">${num(report.total.count - report.total.failed)} passed · ${num(report.total.failed)} failed</p></div>
<div class="grow"><h3>Apdex</h3><p class="muted">Application Performance Index: 1 is every user satisfied. Satisfied up to ${ms(T)} (the p95 limit), tolerating up to ${ms(F)}; slower or failed requests count as frustrated.</p>
<table><thead><tr><th>Endpoint</th><th>Apdex</th><th>Rating</th><th>Satisfied</th><th>Tolerating</th><th>Frustrated</th></tr></thead><tbody>${
    d
      ? [...report.steps.map((st, i) => [st.key, d.apdex.steps[i]] as const), ["Total", d.apdex.total] as const]
          .map(([k, a]) => `<tr${k === "Total" ? ' class="total"' : ""}><td>${esc(k)}</td><td>${apdexScore(a).toFixed(2)}</td><td>${apdexLabel(apdexScore(a))}</td><td>${num(a.satisfied)}</td><td>${num(a.tolerating)}</td><td>${num(a.frustrated)}</td></tr>`)
          .join("")
      : `<tr><td colspan="6" class="muted">Not recorded for this run.</td></tr>`
  }</tbody></table></div></div>
<h3>Requests per endpoint</h3><div class="scroll"><table class="num"><thead><tr><th>Endpoint</th><th>Samples</th><th>Failed</th><th>Error %</th><th>Average</th><th>Min</th><th>Median</th><th>p90</th><th>p95</th><th>p99</th><th>Max</th><th>Req/s</th><th>Apdex</th></tr></thead><tbody>${report.steps
    .map((st, i) => `<tr><td>${esc(st.key)}</td>${statCells(st, seconds, stepApdex(i))}</tr>`)
    .join("")}<tr class="total"><td>Total</td>${statCells(report.total, seconds, d?.apdex.total)}</tr></tbody></table></div>
<h3>Responses by status</h3><table><thead><tr><th>Endpoint</th><th>Responses</th></tr></thead><tbody>${report.steps
    .map((st) => `<tr><td>${esc(st.key)}</td><td class="mono">${Object.entries(st.statuses).map(([c, n]) => `${esc(c)} × ${num(n)}`).join(", ") || "–"}</td></tr>`)
    .join("")}</tbody></table>
</section>`);

  // Response times
  if (d) {
    const bands = [
      { name: `up to ${ms(T)}`, color: "var(--ok)" },
      { name: `${ms(T)} to ${ms(F)}`, color: "var(--warn)" },
      { name: `over ${ms(F)}`, color: "#e8833a" },
      { name: "failed", color: "var(--bad)" },
    ];
    const parts = (a: ApdexCounts) => [a.satisfied, a.tolerating, a.frustrated - a.failed, a.failed].map((value, i) => ({ value, color: bands[i].color }));
    sections.push(`<section id="response-times"><h2>Response times</h2>
<h3>Response time ranges</h3>${stackedBars([...report.steps.map((st, i) => ({ label: st.key, parts: parts(d.apdex.steps[i]) })), { label: "Total", parts: parts(d.apdex.total) }], bands)}
<h3>Distribution</h3>${barChart(d.distribution.map((b) => ({ label: b.label, value: b.count })), (v) => num(v))}
</section>`);
  }

  // Errors
  const errorTypes = new Map<string, number>();
  // With detail, each failed request has exactly one type; older runs fall back to status and error counts.
  if (d) for (const e of d.errors) errorTypes.set(e.type, (errorTypes.get(e.type) ?? 0) + e.count);
  else for (const st of report.steps) {
    for (const [code, n] of Object.entries(st.statuses)) {
      const c = Number(code);
      if (code === "no response" || !(c >= 200 && c < 400)) {
        const type = code === "no response" ? null : `HTTP ${code}`;
        if (type) errorTypes.set(type, (errorTypes.get(type) ?? 0) + n);
      }
    }
    for (const [kind, n] of Object.entries(st.errorKinds)) errorTypes.set(kind, (errorTypes.get(kind) ?? 0) + n);
  }
  const totalErrors = report.total.failed;
  const types = [...errorTypes.entries()].sort((a, b) => b[1] - a[1]);
  const perStepErrors = report.steps.map((st, i) => {
    const list = d ? d.errors.filter((e) => e.step === i) : Object.entries(st.errorKinds).map(([type, count]) => ({ step: i, type, count, examples: [] }));
    return { st, list: list.slice(0, 5) };
  });
  sections.push(`<section id="errors"><h2>Errors</h2>${
    totalErrors
      ? `<p>${num(totalErrors)} of ${num(report.total.count)} requests failed (${pct(report.total.errorPct)}). A request fails when it gets no answer or an answer outside 2xx and 3xx.</p>
<h3>Errors by type</h3><table class="num"><thead><tr><th>Type</th><th>Count</th><th>% of errors</th><th>% of all requests</th></tr></thead><tbody>${types
          .map(([t, n]) => `<tr><td>${esc(t)}</td><td>${num(n)}</td><td>${pct((n / totalErrors) * 100)}</td><td>${pct((n / Math.max(1, report.total.count)) * 100)}</td></tr>`)
          .join("")}</tbody></table>
<h3>Top 5 errors by endpoint</h3><div class="scroll"><table><thead><tr><th>Endpoint</th><th>Samples</th><th>Errors</th>${[1, 2, 3, 4, 5].map((n) => `<th>Error ${n}</th>`).join("")}</tr></thead><tbody>${perStepErrors
          .filter((x) => x.st.failed)
          .map(({ st, list }) => `<tr><td>${esc(st.key)}</td><td>${num(st.count)}</td><td>${num(st.failed)}</td>${[0, 1, 2, 3, 4].map((k) => `<td>${list[k] ? `${esc(list[k].type)} × ${num(list[k].count)}` : ""}</td>`).join("")}</tr>`)
          .join("")}</tbody></table></div>
${
  d?.errors.some((e) => e.examples.length)
    ? `<h3>Failed request examples</h3><p class="muted">Up to 5 per endpoint and error type, as the server answered. Time is from the start of the run.</p>${d.errors
        .filter((e) => e.examples.length)
        .map(
          (e) => `<details open><summary><b>${esc(report.steps[e.step]?.key ?? `Step ${e.step + 1}`)}</b> · ${esc(e.type)} · ${num(e.count)} requests</summary><table><thead><tr><th>Time</th><th>Request</th><th>Answer</th></tr></thead><tbody>${e.examples
            .map((x) => `<tr><td class="mono">${clock(x.t / 1000)}</td><td class="mono">${esc(x.u ?? "")}</td><td class="mono wrap">${esc(x.m?.trim() || failType(x.c, x.e))}</td></tr>`)
            .join("")}</tbody></table></details>`,
        )
        .join("")}`
    : ""
}`
      : `<p>No request failed: every request got a 2xx or 3xx answer.</p>`
  }</section>`);

  // Over time
  const tl = report.timeline;
  const xMax = report.seconds;
  const charts: string[] = [];
  charts.push(`<h3>Active users</h3>${lineChart({ series: [{ name: "Users", color: color(4), points: tl.map((p) => [p.t, p.users]) }], xMax, yFmt: (v) => String(Math.round(v)) })}`);
  charts.push(
    `<h3>Throughput</h3>${lineChart({ series: [{ name: "Requests per second", color: color(0), points: tl.map((p) => [p.t, p.rps]) }], xMax, yFmt: (v) => `${Math.round(v)}/s`, limit: { value: report.rpsCap, label: `cap ${report.rpsCap}/s` } })}`,
  );
  if (d) {
    const pts = (pick: (i: number, k: number) => number) => report.steps.map((st, i) => ({ name: st.key, color: color(i), points: d.stepTimeline.map((p, k) => [p.t, pick(i, k)] as [number, number]) }));
    charts.push(`<h3>Response time p95 per endpoint</h3>${lineChart({ series: pts((i, k) => d.stepTimeline[k].p95[i]), xMax, yFmt: (v) => ms(v), limit: { value: s.p95Ms, label: `limit ${ms(s.p95Ms)}` } })}`);
    charts.push(`<h3>Median response time per endpoint</h3>${lineChart({ series: pts((i, k) => d.stepTimeline[k].p50[i]), xMax, yFmt: (v) => ms(v) })}`);
    charts.push(`<h3>Requests per second per endpoint</h3>${lineChart({ series: pts((i, k) => d.stepTimeline[k].rps[i]), xMax, yFmt: (v) => `${Math.round(v)}/s` })}`);
    charts.push(`<h3>Errors per endpoint</h3>${lineChart({ series: pts((i, k) => d.stepTimeline[k].errorPct[i]), xMax, yFmt: (v) => `${+v.toFixed(v < 10 ? 1 : 0)}%`, limit: { value: s.errorPct, label: `limit ${s.errorPct}%` } })}`);
    charts.push(
      `<h3>Responses per second by status</h3>${lineChart({ series: d.codes.map((c, i) => ({ name: c, color: c.startsWith("2") || c.startsWith("3") ? (i === 0 ? "var(--ok)" : color(i + 2)) : c === "no response" ? "var(--bad)" : color(i + 5), points: d.codeTimeline.map((p) => [p.t, p.perSec[i]] as [number, number]) })), xMax, yFmt: (v) => `${Math.round(v)}/s` })}`,
    );
  } else {
    charts.push(`<h3>Response time p95</h3>${lineChart({ series: [{ name: "p95", color: color(1), points: tl.map((p) => [p.t, p.p95]) }], xMax, yFmt: (v) => ms(v), limit: { value: s.p95Ms, label: `limit ${ms(s.p95Ms)}` } })}`);
    charts.push(`<h3>Errors</h3>${lineChart({ series: [{ name: "Errors", color: "var(--bad)", points: tl.map((p) => [p.t, p.errorPct]) }], xMax, yFmt: (v) => `${+v.toFixed(v < 10 ? 1 : 0)}%` })}`);
  }
  const loadPts = tl.filter((p) => p.users > 0 && p.rps > 0).map((p) => [p.users, p.p95] as [number, number]);
  if (loadPts.length > 2) {
    charts.push(
      `<h3>Response time against users</h3><p class="muted">Each dot is 5 seconds of the run: how many users were active and the p95 in that time. A line that bends up shows where the API starts to slow down.</p>${lineChart({ series: [{ name: "p95", color: color(1), points: loadPts }], xMax: Math.max(...loadPts.map((p) => p[0])), xFmt: (v) => `${Math.round(v)} users`, yFmt: (v) => ms(v), scatter: true, limit: { value: s.p95Ms, label: `limit ${ms(s.p95Ms)}` } })}`,
    );
  }
  sections.push(`<section id="over-time"><h2>Over time</h2><p class="muted">${d ? `${d.bucketSec}-second` : "5-second"} steps from the start of the run. Dashed lines are the limits.</p>${charts.join("")}</section>`);

  // Stages
  sections.push(`<section id="stages"><h2>Stages</h2><div class="scroll"><table class="num"><thead><tr><th>Stage</th><th>Time</th><th>Users</th><th>Requests</th><th>Req/s</th><th>Average</th><th>p95</th><th>p99</th><th>Errors</th></tr></thead><tbody>${report.phases
    .map((p) => `<tr><td>${esc(p.label)}</td><td class="mono">${clock(p.from)}–${clock(p.to)}</td><td>${p.users}</td><td>${num(p.stat.count)}</td><td>${p.stat.rps}</td><td>${ms(p.stat.avg)}</td><td>${ms(p.stat.p95)}</td><td>${ms(p.stat.p99)}</td><td class="${p.stat.errorPct > s.errorPct ? "bad" : ""}">${pct(p.stat.errorPct)}</td></tr>`)
    .join("")}</tbody></table></div></section>`);

  // Setup
  const row = (k: string, v: string) => `<tr><th>${esc(k)}</th><td>${v}</td></tr>`;
  sections.push(`<section id="setup"><h2>Test setup</h2><table class="kv"><tbody>
${row("Test", `${esc(info.label)}: ${esc(info.question)}`)}
${row("Target", `<span class="mono">${esc(report.baseUrl)}</span>`)}
${row("Engine", report.engine === "k6" ? "k6" : "Built-in (Node, on the QA Lens worker)")}
${row("Traffic", report.mode === "flow" ? `A flow of ${report.steps.length} steps per user` : `${report.steps.length} endpoints, one after another per user`)}
${row("Users", `${num(s.users)} at peak${report.preset === "stress" ? ", then past it in steps" : ""}`)}
${row("Time at peak", fmtMinutes(s.minutes * 60))}
${row("Pause between requests", `${num(s.thinkMs)} ms, ±50%`)}
${row("Pass limits", `p95 under ${ms(s.p95Ms)}, errors under ${pct(s.errorPct)}`)}
${row("Test users", s.testUsers ? `${s.testUsers} rows` : "One shared login (the module's auth header)")}
${row("Safety cap", `${num(report.rpsCap)} requests per second in all`)}
${s.approvedBy ? row("Approved by", `${esc(s.approvedBy)}${s.window ? `, ${esc(s.window)}` : ""}`) : ""}
${row("Started", esc(when(started)))}
${row("Ended", esc(when(meta.finishedAt ?? ended)))}
${row("Run", `<span class="mono">${esc(meta.runId)}</span>${meta.links ? ` · <a href="${esc(meta.links.run)}">open in QA Lens</a>` : ""}${meta.links?.csv ? ` · <a href="${esc(meta.links.csv)}">every request as CSV</a>` : ""}`)}
</tbody></table>
<h3>Planned stages</h3><table class="num"><thead><tr><th>Stage</th><th>Length</th><th>Users at the end</th></tr></thead><tbody>${report.stages.map((st) => `<tr><td>${esc(st.label)}</td><td>${fmtMinutes(st.seconds)}</td><td>${st.target}</td></tr>`).join("")}</tbody></table>
${report.notes.length ? `<h3>Notes</h3><ul>${report.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}
</section>`);

  const nav = [
    ["summary", "Summary"],
    ["checks", "Checks"],
    ["statistics", "Statistics"],
    ...(d ? [["response-times", "Response times"]] : []),
    ["errors", `Errors${totalErrors ? ` (${num(totalErrors)})` : ""}`],
    ["over-time", "Over time"],
    ["stages", "Stages"],
    ["setup", "Setup"],
  ];

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(`${info.label} test report · ${meta.module}`)}</title>
<style>
:root{--bg:#f7f7f5;--panel:#fff;--ink:#1d1d1b;--muted:#6b6b66;--line:#e4e3de;--ok:#1f9d63;--bad:#d64541;--warn:#d4a017;--info:#5b6b85;--accent:#3b82f6}
@media (prefers-color-scheme: dark){:root{--bg:#141413;--panel:#1d1d1b;--ink:#ecebe6;--muted:#a3a29b;--line:#34342f;--ok:#3cbf80;--bad:#f0605b;--warn:#e6b93a;--info:#93a3bd;--accent:#6ea2ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
header{background:var(--panel);border-bottom:1px solid var(--line);padding:24px 32px}header h1{margin:4px 0 6px;font-size:24px}
.crumb{color:var(--muted);font-size:13px}nav{position:sticky;top:0;z-index:2;background:var(--panel);border-bottom:1px solid var(--line);padding:0 32px;display:flex;gap:4px;overflow-x:auto}
nav a{padding:10px 12px;color:var(--muted);text-decoration:none;white-space:nowrap;font-size:13px}nav a:hover{color:var(--ink)}
main{max-width:1200px;margin:0 auto;padding:8px 32px 48px}section{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:20px 24px;margin-top:20px}
h2{margin:0 0 14px;font-size:18px}h3{margin:22px 0 8px;font-size:14px}a{color:var(--accent)}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:12px}.card{border:1px solid var(--line);border-radius:8px;padding:12px 14px}
.card .label{color:var(--muted);font-size:12px}.card .big{font-size:22px;font-weight:600;margin:2px 0}.card .foot{color:var(--muted);font-size:12px}
.card.ok{border-left:4px solid var(--ok)}.card.bad{border-left:4px solid var(--bad)}.card.warn{border-left:4px solid var(--warn)}
table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--muted);font-weight:500;font-size:12px}
table.num td:not(:first-child),table.num th:not(:first-child){text-align:right;white-space:nowrap}tr.total td{font-weight:600}
table.kv th{width:200px}.scroll{overflow-x:auto}.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}.wrap{white-space:pre-wrap;word-break:break-word;max-width:520px}
.muted{color:var(--muted)}.center{text-align:center}.bad{color:var(--bad)}.note{padding:8px 12px;border-radius:6px;background:color-mix(in srgb,var(--bad) 10%,transparent)}
.pill{display:inline-block;padding:1px 8px;border-radius:99px;font-size:12px;font-weight:500}.pill.ok{background:color-mix(in srgb,var(--ok) 15%,transparent);color:var(--ok)}
.pill.bad{background:color-mix(in srgb,var(--bad) 15%,transparent);color:var(--bad)}.pill.info{background:color-mix(in srgb,var(--info) 15%,transparent);color:var(--info)}.pill.warn{background:color-mix(in srgb,var(--warn) 18%,transparent);color:var(--warn)}
.chart{width:100%;height:auto;display:block}.chart .grid{stroke:var(--line)}.chart .axis{fill:var(--muted);font-size:11px}.chart .limit{stroke:var(--bad);stroke-dasharray:6 5;opacity:.7}.chart .limit-text{fill:var(--bad)}
.legend{display:flex;flex-wrap:wrap;gap:6px 16px;margin:6px 0 4px;font-size:12px;color:var(--muted)}.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;vertical-align:-1px}
.split{display:flex;gap:24px;align-items:flex-start;flex-wrap:wrap}.grow{flex:1;min-width:320px}.donut{width:160px}.donut-big{font-size:17px;font-weight:600;fill:var(--ink)}
.stack-row{display:grid;grid-template-columns:minmax(140px,260px) 1fr minmax(120px,auto);gap:12px;align-items:center;margin:6px 0;font-size:13px}.stack{display:flex;height:16px;border-radius:4px;overflow:hidden;background:var(--line)}
.stack span{display:block;height:100%}.stack-n{color:var(--muted);font-size:12px;text-align:right}details{margin:8px 0}summary{cursor:pointer;padding:4px 0}
footer{text-align:center;color:var(--muted);font-size:12px;padding:24px}
@media (max-width:700px){header,main{padding-left:16px;padding-right:16px}nav{padding:0 16px}section{padding:16px}.stack-row{grid-template-columns:1fr}}
@media print{nav{display:none}body{background:#fff}section{break-inside:avoid-page;border:none;padding:8px 0}}
</style></head><body>
<header><div class="crumb">${esc(meta.project)} / ${esc(meta.module)}</div><h1>${esc(info.label)} test report</h1>
<div class="crumb"><span class="pill ${result[1]}">${esc(result[0])}</span> · ${esc(when(started))} · ${esc(fmtMinutes(report.seconds))} · ${num(report.peakUsers)} users at peak · ${esc(report.baseUrl)}</div></header>
<nav>${nav.map(([id, label]) => `<a href="#${id}">${esc(label)}</a>`).join("")}</nav>
<main>${sections.join("\n")}</main>
<footer>QA Lens API load test · run ${esc(meta.runId)} · generated ${esc(when(new Date()))}</footer>
</body></html>`;
}
