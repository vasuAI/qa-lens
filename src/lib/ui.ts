import type { Severity } from "@prisma/client";

export const SEVERITIES: Severity[] = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "TRIVIAL"];

export const SEV_LABEL: Record<Severity, string> = {
  BLOCKER: "Blocker",
  CRITICAL: "Critical",
  MAJOR: "Major",
  MINOR: "Minor",
  TRIVIAL: "Trivial",
};

/** CSS variable for each severity, used for text, stripes and borders. */
export const SEV_VAR: Record<Severity, string> = {
  BLOCKER: "var(--blocker)",
  CRITICAL: "var(--critical)",
  MAJOR: "var(--major)",
  MINOR: "var(--minor)",
  TRIVIAL: "var(--trivial)",
};

export const REVIEW_THRESHOLD = 75;
