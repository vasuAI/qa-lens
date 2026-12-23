/**
 * Before any load: every test user runs the flow once (or the first user calls each endpoint once),
 * slowly and in order. What fails with one user would fail for all of them under load and only bury
 * the real numbers, so it is left out and named:
 * - a test user whose flow fails with a 4xx (wrong password, expired token) is left out;
 * - an endpoint that answers 4xx with one user (missing or wrong path value) is left out.
 * 5xx answers are kept: a server error with one user is a bug the load run should show at scale.
 * Records its POST calls create are returned, so the run's cleanup deletes them too.
 */
import { createdId, pickJson, resolveStep, statusOk, type LoadPlan, type Vars } from "../src/lib/load";
import type { Created } from "./load-engines";

function made(plan: LoadPlan, stepIndex: number, out: Outcome): string | null {
  if (!plan.steps[stepIndex].cleanup || !statusOk(out.status)) return null;
  try {
    return createdId(JSON.parse(out.body));
  } catch {
    return null;
  }
}

type Outcome = { status: number; error?: string; body: string };

async function send(plan: LoadPlan, stepIndex: number, vars: Vars): Promise<Outcome> {
  const step = plan.steps[stepIndex];
  const req = resolveStep(plan, step, vars);
  try {
    const res = await fetch(req.url, { method: step.method, headers: req.headers, body: req.body || undefined, signal: AbortSignal.timeout(plan.timeoutMs) });
    return { status: res.status, body: await res.text() };
  } catch (err) {
    const e = err as { name?: string; cause?: { code?: string } };
    return { status: 0, body: "", error: e.name === "TimeoutError" ? "timeout" : e.cause?.code || e.name || "network error" };
  }
}

const said = (o: Outcome) => (o.status ? `${o.status}${o.body ? ` ${o.body.replace(/\s+/g, " ").slice(0, 80)}` : ""}` : `no response (${o.error})`);

export async function preflight(plan: LoadPlan, note: (line: string) => Promise<void>): Promise<{ plan: LoadPlan | null; error?: string; created: Created[] }> {
  const created: Created[] = [];
  if (plan.mode === "flow") {
    const kept: Vars[] = [];
    for (let u = 0; u < plan.users.length; u++) {
      const vars: Vars = { ...plan.users[u], vu: String(u + 1) };
      let failed: string | null = null;
      const mine: { s: number; id: string }[] = [];
      for (let i = 0; i < plan.steps.length; i++) {
        const out = await send(plan, i, vars);
        const id = made(plan, i, out);
        if (id) mine.push({ s: i, id });
        if (!statusOk(out.status)) {
          if (out.status >= 500 || !out.status) {
            await note(`Preflight: test user ${u + 1}, step ${plan.steps[i].key} answered ${said(out)}; kept, since a server error is worth measuring`);
            break;
          }
          failed = `step ${plan.steps[i].key} answered ${said(out)}`;
          break;
        }
        try {
          const json = JSON.parse(out.body) as unknown;
          for (const x of plan.steps[i].extract) {
            const v = pickJson(json, x.path);
            if (v === undefined || v === null) {
              failed = `step ${plan.steps[i].key} has no ${x.path} in its response for "${x.name}"`;
              break;
            }
            vars[x.name] = typeof v === "object" ? JSON.stringify(v) : String(v);
          }
        } catch {
          if (plan.steps[i].extract.length) failed = `step ${plan.steps[i].key} did not answer JSON, so "${plan.steps[i].extract[0].name}" cannot be saved`;
        }
        if (failed) break;
      }
      // Cleanup deletes with the headers of the user at that index among the users who stay.
      for (const m of mine) created.push({ ...m, u: failed ? 0 : kept.length });
      if (failed) await note(`Preflight: test user ${u + 1} left out: ${failed}`);
      else kept.push(plan.users[u]);
    }
    if (!kept.length) return { plan: null, created, error: "No test user could complete the flow once. Fix the flow or the test users in Setup › API; nothing was load tested." };
    if (kept.length < plan.users.length) plan.notes.push(`${plan.users.length - kept.length} of ${plan.users.length} test users were left out: their flow failed in the preflight.`);
    await note(`Preflight: ${kept.length} of ${plan.users.length} test user${plan.users.length === 1 ? "" : "s"} completed the flow`);
    return { plan: { ...plan, users: kept }, created };
  }

  const keep: number[] = [];
  for (let i = 0; i < plan.steps.length; i++) {
    const out = await send(plan, i, { ...plan.users[0], vu: "1" });
    if (statusOk(out.status) || out.status >= 500 || !out.status) {
      const id = made(plan, i, out);
      if (id) created.push({ s: keep.length, id, u: 0 });
      keep.push(i);
      if (!statusOk(out.status)) await note(`Preflight: ${plan.steps[i].key} answered ${said(out)} with one user; kept, since a server error is worth measuring`);
      continue;
    }
    const why = `${plan.steps[i].key} answers ${said(out)} even with one user`;
    plan.notes.push(`Left out ${why}. Check its path values, params or auth in Setup › API.`);
    await note(`Preflight: left out ${why}`);
  }
  if (!keep.length) return { plan: null, created, error: "Every endpoint failed with a single user (see the preflight lines). Fix the base URL, auth or params in Setup › API; nothing was load tested." };
  await note(`Preflight: ${keep.length} of ${plan.steps.length} endpoints answer with one user`);
  return { plan: { ...plan, steps: keep.map((i) => plan.steps[i]) }, created };
}
