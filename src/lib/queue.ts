import { PgBoss } from "pg-boss";

export const QUEUES = {
  generateCases: "generate-cases",
  runApiAgent: "run-api-agent",
  runMobileAgent: "run-mobile-agent",
  runDesignCompare: "run-design-compare",
  runWebAgent: "run-web-agent",
  runWebDesign: "run-web-design",
  runIosAgent: "run-ios-agent",
  runApiLoad: "run-api-load",
} as const;

export type GenerateCasesJob = { jobId: string; moduleId: string };
export type RunApiAgentJob = { runId: string; moduleId: string; /** Contract and security checks after the functional checks. Default on. */ security?: boolean };
export type RunApiLoadJob = { runId: string; moduleId: string; preset?: "smoke" | "load" | "stress" | "spike" | "soak" };
export type RunMobileAgentJob = {
  runId: string;
  moduleId: string;
  useTestAccount?: boolean;
  compareFigma?: boolean;
  /** When true, wipe app data / login before the run. Run UI defaults this on; untick to keep login. */
  freshInstall?: boolean;
  /** When true, run form validation / login / password checks after explore or path. Default on in the UI. */
  runFunctionalTests?: boolean;
};
export type RunDesignCompareJob = { runId: string; moduleId: string; source?: "Mobile" | "iOS"; attach?: boolean };
export type RunWebAgentJob = { runId: string; moduleId: string; useTestAccount?: boolean; compareFigma?: boolean };

const globalForBoss = globalThis as unknown as { boss?: Promise<PgBoss> };

/** One pg-boss instance per process; queues live in Postgres, so no Redis is needed. */
export function getBoss(): Promise<PgBoss> {
  if (!globalForBoss.boss) {
    globalForBoss.boss = (async () => {
      const url = process.env.DATABASE_URL;
      if (!url) throw new Error("DATABASE_URL is not set");
      const boss = new PgBoss(url);
      boss.on("error", (err) => console.error("[queue]", err));
      await boss.start();
      for (const name of Object.values(QUEUES)) await boss.createQueue(name);
      return boss;
    })();
  }
  return globalForBoss.boss;
}

export async function enqueue(name: string, data: object, options?: { expireInSeconds?: number; retryLimit?: number }) {
  const boss = await getBoss();
  await boss.send(name, data, options ?? {});
}
