/**
 * After a load run that called POST endpoints: delete the records those calls created, through the
 * module's matching DELETE endpoint, with the headers of the test user who created each one.
 */
import { fillPath, fillVars, statusOk, type LoadPlan } from "../src/lib/load";
import type { Created } from "./load-engines";

/** Most records one run deletes (LOAD_CLEANUP_MAX); more are reported as left behind. */
export const CLEANUP_MAX = Math.max(0, Number(process.env.LOAD_CLEANUP_MAX) || 20_000);
const PARALLEL = 10;

export type CleanupResult = { step: string; created: number; deleted: number; failed: Record<string, number> };

export async function cleanupCreated(plan: LoadPlan, created: Created[]): Promise<CleanupResult[]> {
  const byStep = new Map<number, Created[]>();
  for (const c of created) {
    const list = byStep.get(c.s) ?? [];
    list.push(c);
    byStep.set(c.s, list);
  }
  const out: CleanupResult[] = [];
  for (const [s, list] of byStep) {
    const step = plan.steps[s];
    if (!step?.cleanup) continue;
    const result: CleanupResult = { step: step.key, created: list.length, deleted: 0, failed: {} };
    const queue = [...list];
    // A few at a time: cleanup must not become a second load test.
    await Promise.all(
      Array.from({ length: PARALLEL }, async () => {
        for (let c = queue.shift(); c; c = queue.shift()) {
          const vars = { ...plan.users[c.u % plan.users.length], [step.cleanup!.param.toLowerCase()]: c.id };
          const path = fillPath(step.cleanup!.path, vars).text;
          const headers: Record<string, string> = { accept: "application/json" };
          for (const [name, value] of Object.entries(plan.headers)) headers[name] = fillVars(value, vars).text;
          try {
            const res = await fetch(`${plan.baseUrl}${path.startsWith("/") ? "" : "/"}${path}`, { method: "DELETE", headers, signal: AbortSignal.timeout(10_000) });
            await res.arrayBuffer();
            // 404 means it is already gone, which is what cleanup wants.
            if (statusOk(res.status) || res.status === 404) result.deleted++;
            else result.failed[`HTTP ${res.status}`] = (result.failed[`HTTP ${res.status}`] ?? 0) + 1;
          } catch (err) {
            const kind = (err as { name?: string })?.name === "TimeoutError" ? "timeout" : "network error";
            result.failed[kind] = (result.failed[kind] ?? 0) + 1;
          }
        }
      }),
    );
    out.push(result);
  }
  return out;
}
