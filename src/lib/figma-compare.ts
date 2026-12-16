/** Compare ran on this app/web run, then stopped. The run itself stays Done. */
export const FIGMA_COMPARE_INCOMPLETE = "Figma compare could not finish";

export type FigmaCompareOutcome =
  | { kind: "incomplete"; reason: string }
  | { kind: "done" }
  | { kind: "running" }
  | { kind: "none" };

/** Last Figma outcome in the log, so a new compare is not judged by an older incomplete line. */
export function figmaCompareOutcome(log: string): FigmaCompareOutcome {
  const lines = log.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const text = lines[i].replace(/^\S+\s+/, "");
    const incomplete = text.match(/^Figma compare (?:could not finish|skipped): (.+)$/);
    if (incomplete) return { kind: "incomplete", reason: incomplete[1] };
    if (text.startsWith("Figma compare done:")) return { kind: "done" };
    if (text === "Figma compare started") return { kind: "running" };
  }
  return { kind: "none" };
}

export function hasAttachedFigmaCompare(log: string) {
  return figmaCompareOutcome(log).kind !== "none" || /↔ Figma/.test(log);
}

/** Log of the latest compare only, so a re-run does not keep earlier pair lines. */
export function latestFigmaCompareLog(log: string) {
  const idx = log.lastIndexOf("Figma compare started");
  return idx >= 0 ? log.slice(idx) : log;
}

export function figmaCompareIncompleteLine(reason: string) {
  return `${FIGMA_COMPARE_INCOMPLETE}: ${reason}`;
}

export function figmaCompareIncompleteTitle(reason: string) {
  return `${FIGMA_COMPARE_INCOMPLETE}: ${reason}`;
}

/** First sentence of the real compare error, for the summary card. */
export function figmaCompareShortReason(reason: string) {
  const first = reason.trim().split(/(?<=[.!?])\s+/)[0] ?? reason.trim();
  return first.replace(/[.!?]$/, "") || reason.trim();
}

/** Reason from an attached compare log, or from a legacy separate design run that failed. */
export function compareCouldNotFinish(compare: { log: string; status: string; error?: string | null } | null) {
  if (!compare) return undefined;
  const outcome = figmaCompareOutcome(compare.log);
  if (outcome.kind === "incomplete") return outcome.reason;
  if (outcome.kind === "running") return undefined;
  if (compare.status === "FAILED") return compare.error || compare.log.match(/Failed: (.+)$/m)?.[1];
  return undefined;
}
