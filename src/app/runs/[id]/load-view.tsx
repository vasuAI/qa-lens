import Link from "next/link";
import { apdexScore, failType, fmtMinutes, judgedSteps, measuredTotal, PRESET_INFO, type LoadReport, type PhaseStat, type TimePoint } from "@/lib/load";

const fmtMs = (ms: number) => (ms >= 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`);
const num = (n: number) => n.toLocaleString("en-IN");

/** Results of an API load run: verdicts, numbers per endpoint and stage, and the run over time. */
export function LoadResults({ report, moduleId, runId, running }: { report: LoadReport | null; moduleId: string; runId: string; running: boolean }) {
  if (!report || report.kind !== "load") {
    return (
      <section className="card p-4 text-sm text-muted">
        {running ? "The load test is running; live numbers are in the log below and the report appears when it ends." : "This run has no report. The log below says why."}
      </section>
    );
  }
  const s = report.settings;
  const measured = measuredTotal(report) ?? report.total;
  const fails = report.verdicts.filter((v) => v.status === "FAIL").length;
  const passes = report.verdicts.filter((v) => v.status === "PASS").length;
  // The endpoint that decides each limit: a fast endpoint must not hide a slow one in a run-wide number.
  const judged = judgedSteps(report);
  const slowest = judged.reduce<(typeof judged)[number] | null>((m, x) => (!m || x.stat.p95 > m.stat.p95 ? x : m), null);
  const worstErr = judged.reduce<(typeof judged)[number] | null>((m, x) => (!m || x.stat.errorPct > m.stat.errorPct ? x : m), null);
  const p95 = slowest?.stat.p95 ?? measured.p95;
  const errPct = worstErr?.stat.errorPct ?? measured.errorPct;
  const slow = p95 > s.p95Ms;
  const erring = errPct > s.errorPct;
  // Stopped before the judged stages: show the numbers, but do not call them a pass or a fail.
  const judgedAny = judged.length > 0;
  const limitBadge = (over: boolean): [string, string] => (!judgedAny ? ["Not judged", "b-neutral"] : over ? ["Over limit", "b-blocker"] : ["Within limit", "b-ok"]);

  const errors = report.detail?.errors ?? report.steps.flatMap((st, i) => Object.entries(st.errorKinds).map(([type, count]) => ({ step: i, type, count, examples: [] })));
  const apdex = report.detail ? apdexScore(report.detail.apdex.total) : null;

  return (
    <div className="grid gap-4">
      <div className="card flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <div className="min-w-0 text-[13px]">
          <span className="font-semibold">Full report</span>
          <span className="block text-xs text-muted">
            Summary, Apdex{apdex !== null ? ` ${apdex.toFixed(2)}` : ""}, statistics per endpoint, errors with examples, response time ranges and charts over time. One HTML file to share or print.
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          <a className="btn btn-primary" href={`/api/runs/${runId}/load-report`} target="_blank" rel="noreferrer">
            Open report
          </a>
          <a className="btn" href={`/api/runs/${runId}/load-report?download=1`}>
            Download HTML
          </a>
          {report.detail && (
            <a className="btn" href={`/api/runs/${runId}/load-samples.csv`}>
              Every request (CSV)
            </a>
          )}
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card
          title="Result"
          badge={fails ? [`${fails} failed`, "b-blocker"] : judgedAny ? [`${passes} passed`, "b-ok"] : ["Not judged", "b-neutral"]}
          big={fails ? "Limits broken" : judgedAny ? "Within limits" : "Not judged"}
          foot={`${PRESET_INFO[report.preset].label} test · ${report.engine === "k6" ? "k6" : "built-in engine"} · ${fmtMinutes(report.seconds)}`}
        />
        <Card
          title="Throughput"
          badge={[`${report.peakUsers} users at peak`, "b-neutral"]}
          big={`${measured.rps} req/s`}
          foot={`${num(report.total.count)} requests in all`}
        />
        <Card
          title="Slowest p95"
          badge={limitBadge(slow)}
          big={fmtMs(p95)}
          foot={`limit ${fmtMs(s.p95Ms)}${slowest && judged.length > 1 ? ` · ${slowest.key}` : ""}`}
        />
        <Card
          title="Most errors"
          badge={limitBadge(erring)}
          big={`${errPct}%`}
          foot={`limit ${s.errorPct}%${worstErr && errPct > 0 && judged.length > 1 ? ` · ${worstErr.key}` : ""} · ${num(measured.failed)} of ${num(measured.count)} failed in all`}
        />
      </div>
      <p className="-mt-1 text-xs text-muted">
        {judgedAny ? "The cards above judge " : "The run ended before "}{report.preset === "stress" ? `the stress steps up to ${s.users} users` : report.preset === "spike" ? "the baseline before the spike" : "the time at peak"}{judgedAny ? "; ramp-up and ramp-down are left out." : ", so its numbers are shown but not judged."}
        {report.previous && (
          <>
            {" "}
            Last comparable run ({report.previous.at.slice(0, 10)}): p95 {fmtMs(report.previous.p95)}, errors {report.previous.errorPct}%, {report.previous.rps} req/s ·{" "}
            <Link href={`/runs/${report.previous.runId}?m=${moduleId}`} className="underline">
              open
            </Link>
          </>
        )}
      </p>

      <section className="card overflow-hidden">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 className="text-sm font-semibold">Checks</h2>
          <Link href={`/modules/${moduleId}?tab=issues&surf=API+load`} className="text-xs text-muted hover:text-ink">
            {report.findings.length} issue{report.findings.length === 1 ? "" : "s"} ›
          </Link>
        </div>
        {report.verdicts.map((v) => (
          <div key={v.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-line px-4 py-2.5 last:border-b-0">
            <span className="min-w-0 text-[13px]">
              <span className="block">{v.title}</span>
              <span className="block text-xs text-muted">{v.detail}</span>
            </span>
            <span className={`badge ${v.status === "PASS" ? "b-ok" : v.status === "FAIL" ? "b-blocker" : "b-neutral"}`}>{v.status === "PASS" ? "Pass" : v.status === "FAIL" ? "Fail" : "Info"}</span>
          </div>
        ))}
        {!report.verdicts.length && <p className="px-4 py-3 text-sm text-muted">No checks: too few requests were made.</p>}
      </section>

      <section className="card overflow-hidden">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 className="text-sm font-semibold">Over time</h2>
          <span className="text-xs text-muted">5-second steps · dashed lines are the limits</span>
        </div>
        <Timeline report={report} />
      </section>

      <section className="card overflow-x-auto">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 className="text-sm font-semibold">{report.mode === "flow" ? "Flow steps" : "Endpoints"}</h2>
          <span className="text-xs text-muted">whole run, ramps included</span>
        </div>
        <table className="w-full whitespace-nowrap text-[13px]">
          <thead className="text-left text-xs text-muted">
            <tr className="border-b border-line">
              {["", "Requests", "req/s", "p50", "p95", "p99", "Max", "Errors", "Responses"].map((h) => (
                <th key={h} className={`px-3 py-2 font-medium ${h && h !== "Responses" ? "text-right" : ""}`}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {report.steps.map((st) => (
              <tr key={st.key} className="border-b border-line last:border-b-0">
                <td className="px-3 py-2 font-mono text-xs">{st.key}</td>
                <td className="px-3 py-2 text-right font-mono">{num(st.count)}</td>
                <td className="px-3 py-2 text-right font-mono">{st.rps}</td>
                <td className="px-3 py-2 text-right font-mono">{fmtMs(st.p50)}</td>
                <td className={`px-3 py-2 text-right font-mono ${st.p95 > s.p95Ms ? "text-blocker" : ""}`}>{fmtMs(st.p95)}</td>
                <td className="px-3 py-2 text-right font-mono">{fmtMs(st.p99)}</td>
                <td className="px-3 py-2 text-right font-mono">{fmtMs(st.max)}</td>
                <td className={`px-3 py-2 text-right font-mono ${st.errorPct > s.errorPct ? "text-blocker" : ""}`}>{st.errorPct}%</td>
                <td className="px-3 py-2 text-xs text-muted">
                  {Object.entries(st.statuses)
                    .sort((a, b) => b[1] - a[1])
                    .map(([c, n]) => `${c} × ${num(n)}`)
                    .join(", ")}
                  {Object.keys(st.errorKinds).length > 0 && <span className="block">{Object.entries(st.errorKinds).map(([k, n]) => `${k} × ${num(n)}`).join(", ")}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {report.total.failed > 0 && (
        <section className="card overflow-x-auto">
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <h2 className="text-sm font-semibold">Errors</h2>
            <span className="text-xs text-muted">
              {num(report.total.failed)} of {num(report.total.count)} requests failed ({report.total.errorPct}%)
            </span>
          </div>
          <table className="w-full text-[13px]">
            <thead className="text-left text-xs text-muted">
              <tr className="border-b border-line">
                <th className="px-3 py-2 font-medium">Endpoint</th>
                <th className="px-3 py-2 font-medium">Error</th>
                <th className="px-3 py-2 text-right font-medium">Requests</th>
                <th className="px-3 py-2 font-medium">Example answer</th>
              </tr>
            </thead>
            <tbody>
              {errors.slice(0, 12).map((e) => {
                const x = e.examples[0];
                return (
                  <tr key={`${e.step}|${e.type}`} className="border-b border-line align-top last:border-b-0">
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-xs">{report.steps[e.step]?.key}</td>
                    <td className="whitespace-nowrap px-3 py-2">{e.type}</td>
                    <td className="px-3 py-2 text-right font-mono">{num(e.count)}</td>
                    <td className="max-w-[420px] px-3 py-2 text-xs text-muted">
                      {x ? (
                        <>
                          <span className="font-mono">{x.u}</span>
                          <span className="block break-words font-mono">{(x.m?.trim() || failType(x.c, x.e)).slice(0, 160)}</span>
                        </>
                      ) : (
                        "–"
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {errors.length > 12 && <p className="px-4 py-2 text-xs text-muted">{errors.length - 12} more error types are in the full report.</p>}
        </section>
      )}

      <section className="card overflow-x-auto">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 className="text-sm font-semibold">Stages</h2>
          <span className="text-xs text-muted">{report.stages.length} planned · {fmtMinutes(report.plannedSeconds)}</span>
        </div>
        <table className="w-full whitespace-nowrap text-[13px]">
          <thead className="text-left text-xs text-muted">
            <tr className="border-b border-line">
              {["Stage", "Time", "Requests", "req/s", "p95", "Errors"].map((h) => (
                <th key={h} className={`px-3 py-2 font-medium ${h !== "Stage" ? "text-right" : ""}`}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {report.phases.map((p: PhaseStat) => (
              <tr key={p.index} className="border-b border-line last:border-b-0">
                <td className="px-3 py-2">{p.label}</td>
                <td className="px-3 py-2 text-right font-mono text-xs text-muted">
                  {clock(p.from)}–{clock(p.to)}
                </td>
                <td className="px-3 py-2 text-right font-mono">{num(p.stat.count)}</td>
                <td className="px-3 py-2 text-right font-mono">{p.stat.rps}</td>
                <td className={`px-3 py-2 text-right font-mono ${p.stat.count && p.stat.p95 > s.p95Ms ? "text-blocker" : ""}`}>{p.stat.count ? fmtMs(p.stat.p95) : "–"}</td>
                <td className={`px-3 py-2 text-right font-mono ${p.stat.errorPct > s.errorPct ? "text-blocker" : ""}`}>{p.stat.count ? `${p.stat.errorPct}%` : "–"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {report.notes.length > 0 && (
        <section className="card grid gap-1 p-4 text-xs text-muted">
          {report.notes.map((n, i) => (
            <p key={i}>{n}</p>
          ))}
        </section>
      )}
    </div>
  );
}

const clock = (sec: number) => `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;

function Card(p: { title: string; badge: [string, string]; big: string; foot: string }) {
  return (
    <div className="card grid min-w-0 content-start gap-2 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[13.5px] font-semibold">{p.title}</span>
        <span className={`badge ${p.badge[1]}`}>{p.badge[0]}</span>
      </div>
      <div className="text-[22px] font-semibold tracking-tight">{p.big}</div>
      <div className="truncate text-xs text-muted" title={p.foot}>
        {p.foot}
      </div>
    </div>
  );
}

/** Four small charts on one time axis: users, throughput, p95 and errors, with the stages shaded. */
function Timeline({ report }: { report: LoadReport }) {
  const pts = report.timeline;
  if (pts.length < 2) return <p className="px-4 py-3 text-sm text-muted">Too short to chart.</p>;
  const W = 720;
  const left = 76;
  const right = 16;
  const rowH = 74;
  const gap = 18;
  const end = Math.max(report.seconds, pts[pts.length - 1].t + 5);
  const X = (t: number) => left + (t / end) * (W - left - right);
  const rows: { key: keyof TimePoint; name: string; unit: (v: number) => string; limit?: number; color: string }[] = [
    { key: "users", name: "Users", unit: (v) => `${Math.round(v)}`, color: "var(--muted)" },
    { key: "rps", name: "Req/s", unit: (v) => `${Math.round(v)}`, color: "var(--accent)" },
    { key: "p95", name: "p95", unit: (v) => fmtMs(Math.round(v)), limit: report.settings.p95Ms, color: "var(--major)" },
    { key: "errorPct", name: "Errors", unit: (v) => `${+v.toFixed(1)}%`, limit: report.settings.errorPct, color: "var(--blocker)" },
  ];
  const H = rows.length * (rowH + gap) + 24;
  let stageStart = 0;
  const bands = report.stages.map((st) => {
    const b = { from: stageStart, to: stageStart + st.seconds, phase: st.phase, label: st.label };
    stageStart += st.seconds;
    return b;
  });
  const ticks: number[] = [];
  const step = end <= 120 ? 15 : end <= 600 ? 60 : end <= 3600 ? 300 : 1800;
  for (let t = 0; t <= end; t += step) ticks.push(t);

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="block w-full" role="img" aria-label="Users, requests per second, p95 and errors over the run">
      {rows.map((row, i) => {
        const y0 = 10 + i * (rowH + gap);
        const values = pts.map((p) => p[row.key] as number);
        const max = Math.max(1e-9, ...values, (row.limit ?? 0) * 1.15);
        const Y = (v: number) => y0 + rowH - (v / max) * rowH;
        const d = pts.map((p, j) => `${j ? "L" : "M"}${X(p.t + 2.5).toFixed(1)} ${Y(p[row.key] as number).toFixed(1)}`).join("");
        return (
          <g key={row.key}>
            {bands
              .filter((b) => b.phase === "peak" || b.phase === "step" || b.phase === "spike" || b.phase === "baseline" || b.phase === "recovery")
              .map((b, j) => (
                <rect key={j} x={X(b.from)} y={y0} width={Math.max(0, X(Math.min(b.to, end)) - X(b.from))} height={rowH} fill="var(--accent)" opacity={b.phase === "spike" ? 0.1 : 0.05} />
              ))}
            <line x1={left} x2={W - right} y1={y0 + rowH} y2={y0 + rowH} stroke="var(--line)" />
            <text x={left - 8} y={y0 + 11} textAnchor="end" fontSize="11" fill="var(--ink)" fontWeight={600}>
              {row.name}
            </text>
            <text x={left - 8} y={y0 + 25} textAnchor="end" fontSize="10.5" fill="var(--muted)">
              {row.unit(Math.max(...values))}
            </text>
            {row.limit !== undefined && (
              <line x1={left} x2={W - right} y1={Y(row.limit)} y2={Y(row.limit)} stroke={row.color} strokeDasharray="4 4" opacity={0.7} />
            )}
            <path d={d} fill="none" stroke={row.color} strokeWidth={1.6} strokeLinejoin="round" />
          </g>
        );
      })}
      {ticks.map((t) => (
        <text key={t} x={X(t)} y={H - 6} textAnchor="middle" fontSize="10.5" fill="var(--muted)">
          {clock(t)}
        </text>
      ))}
    </svg>
  );
}
