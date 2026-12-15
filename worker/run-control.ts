/**
 * Cooperative pause / stop for agent runs.
 * UI sets PAUSED or CANCELLED; workers poll between steps and honour it.
 */
import { db } from "../src/lib/db";
import { sleep } from "../src/lib/android";

export class RunStoppedError extends Error {
  constructor() {
    super("Stopped by you");
    this.name = "RunStoppedError";
  }
}

export async function getRunControl(runId: string): Promise<"run" | "pause" | "stop"> {
  const r = await db.run.findUnique({ where: { id: runId }, select: { status: true } });
  if (!r || r.status === "CANCELLED") return "stop";
  if (r.status === "PAUSED") return "pause";
  return "run";
}

/** Block while PAUSED; throw if CANCELLED. Call between major steps. */
export async function honourRunControl(runId: string): Promise<void> {
  for (;;) {
    const c = await getRunControl(runId);
    if (c === "stop") throw new RunStoppedError();
    if (c === "run") return;
    await sleep(500);
  }
}

/** Interruptible sleep — Stop/Pause checked ~every 500ms. */
export async function sleepHonouring(runId: string, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await honourRunControl(runId);
    await sleep(Math.min(500, Math.max(0, end - Date.now())));
  }
  await honourRunControl(runId);
}

export function isRunStoppedError(err: unknown): err is RunStoppedError {
  return err instanceof RunStoppedError || (err instanceof Error && err.name === "RunStoppedError");
}
