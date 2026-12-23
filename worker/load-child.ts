/**
 * Built-in load engine. Runs in its own Node process (forked by load-engines.ts) so thousands of
 * in-flight requests never slow the worker that drives mobile and web runs.
 *
 * Protocol: the parent sends { type: "start", plan } once and { type: "stop" } to end early.
 * This process sends { type: "batch", samples, examples, users, t } about twice a second and { type: "done" }.
 */
import { performance } from "node:perf_hooks";
import { createdId, failType, pickJson, resolveStep, statusOk, usersAt, type FailExample, type LoadPlan, type Sample, type Vars } from "../src/lib/load";

type Msg = { type: "start"; plan: LoadPlan } | { type: "stop" };

let stopped = false;
let buffer: Sample[] = [];
let examples: FailExample[] = [];
/** Records POST steps created (step, id, user), so the run can delete them afterwards. */
let created: { s: number; id: string; u: number }[] = [];
/** A few failed requests per endpoint and failure type are kept whole for the report. */
const exampleCount = new Map<string, number>();
const EXAMPLES = 5;
let running = 0;
let t0 = 0;

const now = () => performance.now() - t0;
const send = (msg: unknown) => new Promise<void>((resolve) => (process.send ? process.send(msg, () => resolve()) : resolve()));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function errorKind(err: unknown): string {
  const e = err as { name?: string; cause?: { code?: string; name?: string }; code?: string };
  if (e?.name === "TimeoutError" || e?.cause?.name === "TimeoutError") return "timeout";
  return e?.cause?.code || e?.code || e?.name || "network error";
}

/** Shared request budget so the whole run never passes the requests-per-second cap. */
function makeLimiter(rps: number) {
  let tokens = rps;
  let last = performance.now();
  return async () => {
    for (;;) {
      const t = performance.now();
      tokens = Math.min(rps, tokens + ((t - last) / 1000) * rps);
      last = t;
      if (tokens >= 1) {
        tokens -= 1;
        return;
      }
      await sleep(Math.max(1, ((1 - tokens) / rps) * 1000));
    }
  };
}

async function run(plan: LoadPlan) {
  t0 = performance.now();
  const take = makeLimiter(plan.rpsCap);
  const end = plan.seconds * 1000;
  let target = 0;

  async function user(id: number) {
    running++;
    // Values persist for this user across iterations, like a k6 VU: a token saved once is reused.
    const vars: Vars = { ...plan.users[id % plan.users.length], vu: String(id + 1) };
    const idUser = id % plan.users.length;
    try {
      while (!stopped && id < target && now() < end) {
        for (let i = 0; i < plan.steps.length; i++) {
          if (stopped || id >= target || now() >= end) return;
          const step = plan.steps[i];
          const req = resolveStep(plan, step, vars);
          await take();
          const start = now();
          let status = 0;
          let kind: string | undefined;
          let text = "";
          let bytes = 0;
          let message = "";
          try {
            const res = await fetch(req.url, {
              method: step.method,
              headers: req.headers,
              body: req.body || undefined,
              signal: AbortSignal.timeout(plan.timeoutMs),
            });
            status = res.status;
            const raw = await res.arrayBuffer();
            bytes = raw.byteLength;
            if (step.extract.length || step.cleanup || !statusOk(status)) text = new TextDecoder().decode(raw);
            message = text;
          } catch (err) {
            kind = errorKind(err);
            message = err instanceof Error ? [err.message, (err.cause as Error | undefined)?.message].filter(Boolean).join(": ") : String(err);
          }
          const ok = statusOk(status);
          buffer.push({ t: Math.round(start), s: i, d: Math.round((now() - start) * 10) / 10, c: status, ok, ...(kind ? { e: kind } : {}), ...(bytes ? { b: bytes } : {}) });
          if (!ok) {
            const key = `${i}|${failType(status, kind)}`;
            const seen = exampleCount.get(key) ?? 0;
            if (seen < EXAMPLES) {
              exampleCount.set(key, seen + 1);
              const u = new URL(req.url);
              examples.push({ t: Math.round(start), s: i, c: status, ...(kind ? { e: kind } : {}), u: u.pathname + u.search, m: message.slice(0, 300) });
            }
          }
          if (ok && step.cleanup) {
            try {
              const id = createdId(JSON.parse(text));
              if (id) created.push({ s: i, id, u: idUser });
            } catch {
              // No JSON id: the record is reported as not cleaned up.
            }
          }
          if (ok && step.extract.length) {
            try {
              const json = JSON.parse(text) as unknown;
              for (const x of step.extract) {
                const v = pickJson(json, x.path);
                if (v !== undefined && v !== null) vars[x.name] = typeof v === "object" ? JSON.stringify(v) : String(v);
              }
            } catch {
              // Not JSON: later steps that need the value will fail and show up in the report.
            }
          }
          // In a flow, a failed step leaves later steps without their values: back off, then start the next
          // iteration. Never retry at once: a user whose login fails would otherwise hammer the server.
          if (!ok && plan.mode === "flow") {
            await sleep(Math.max(1000, plan.thinkMs) * (0.5 + Math.random()));
            break;
          }
          if (plan.thinkMs) await sleep(plan.thinkMs * (0.5 + Math.random()));
        }
      }
    } finally {
      running--;
    }
  }

  const spawned = new Set<number>();
  const users: Promise<void>[] = [];
  let lastFlush = 0;
  while (!stopped && now() < end) {
    target = Math.round(usersAt(plan.stages, now() / 1000));
    for (let id = 0; id < target; id++) {
      if (spawned.has(id)) continue;
      spawned.add(id);
      users.push(
        user(id).finally(() => {
          spawned.delete(id);
        }),
      );
    }
    if (now() - lastFlush >= 500) {
      lastFlush = now();
      const out = buffer;
      const ex = examples;
      const made = created;
      buffer = [];
      examples = [];
      created = [];
      await send({ type: "batch", samples: out, examples: ex, created: made, users: running, t: Math.round(now()) });
    }
    await sleep(100);
  }
  target = 0;
  stopped = true;
  // Requests in flight finish (or time out) so their samples count.
  await Promise.race([Promise.allSettled(users), sleep(plan.timeoutMs + 1000)]);
  await send({ type: "batch", samples: buffer, examples, created, users: 0, t: Math.round(now()) });
  buffer = [];
  examples = [];
  await send({ type: "done" });
  process.exit(0);
}

process.on("message", (msg: Msg) => {
  if (msg.type === "start") void run(msg.plan);
  if (msg.type === "stop") stopped = true;
});
process.on("disconnect", () => process.exit(0));
