/** Turns a Jira-style description into a story, a description, preconditions, acceptance criteria and test data. */

export type StoryFields = {
  storyKey: string;
  name: string;
  story: string;
  acceptanceCriteria: string;
  testData: string;
};

export type StoryCard = { label: string; text: string };

export type PresentedStory = {
  title: string;
  storyKey: string;
  cards: StoryCard[];
};

type Line = { text: string; bullet: boolean; depth: number };
type Bucket = "lead" | "story" | "description" | "preconditions" | "acceptance" | "test";

const HEADING: Record<string, Bucket> = {
  "user story": "story",
  story: "story",
  description: "description",
  precondition: "preconditions",
  preconditions: "preconditions",
  "acceptance criteria": "acceptance",
  "test data": "test",
};

/** Jira history rows ("Updated the Link: None -> …") are not stories. */
export function isChangelog(name: string, story: string) {
  const head = (name || story).trim();
  if (/^created the work item$/i.test(head)) return true;
  return /^(updated|changed|deleted) the [^:\n]+:/i.test(head) && head.includes("->");
}

function headingOf(text: string): Bucket | null {
  const key = text.toLowerCase().replace(/:$/, "").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (HEADING[key]) return HEADING[key];
  const compact = key.replace(/\s+/g, "");
  if (compact === "precondition" || compact === "preconditions") return "preconditions";
  if (compact === "acceptancecriteria") return "acceptance";
  if (compact === "testdata") return "test";
  return null;
}

function tidy(raw: string): { heading: Bucket | null; line: Line | null } {
  const indent = raw.match(/^[ \t]*/)?.[0].replace(/\t/g, "  ").length ?? 0;
  let text = raw.trim().replace(/^h[1-6]\.\s*/i, "");
  if (!text) return { heading: null, line: null };
  // Jira writes lists as #, ##, ###. A single # is the top level.
  let depth = 0;
  const hashes = text.match(/^(#+)\s*/);
  if (hashes) {
    depth = hashes[1].length;
    text = text.slice(hashes[0].length);
  }
  let bullet = depth > 0;
  if (/^(?:\*\s+|-\s+|•\s+)/.test(text)) {
    bullet = true;
    if (!depth) depth = 1;
    text = text.replace(/^(?:\*\s+|-\s+|•\s+)/, "");
  }
  text = text.replace(/\*([^*\n]+)\*/g, "$1").replace(/_([^_\n]+)_/g, "$1").replace(/\s+/g, " ").trim();
  if (!text) return { heading: null, line: null };
  if (!bullet) {
    const heading = headingOf(text);
    if (heading) return { heading, line: null };
    // "Acceptance Criteria: On the dashboard…" is a heading plus the first line of that section.
    const split = text.match(/^([^:]{3,80}?):\s+(\S.*)$/);
    if (split) {
      const named = headingOf(split[1]);
      if (named) return { heading: named, line: { text: split[2].trim(), bullet: false, depth: 0 } };
    }
  } else {
    const nested = Math.floor(indent / 2);
    if (nested && depth <= 1) depth += nested;
  }
  return { heading: null, line: { text, bullet, depth } };
}

function consume(text: string): Record<Bucket, Line[]> {
  const buckets: Record<Bucket, Line[]> = {
    lead: [],
    story: [],
    description: [],
    preconditions: [],
    acceptance: [],
    test: [],
  };
  let current: Bucket = "lead";
  let blank = false;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) {
      blank = true;
      continue;
    }
    const parsed = tidy(raw);
    if (parsed.heading) {
      current = parsed.heading;
      blank = false;
      if (!parsed.line) continue;
    }
    if (!parsed.line) continue;
    const list = buckets[current];
    if (blank && list.length) list.push({ text: "", bullet: false, depth: 0 });
    blank = false;
    list.push(parsed.line);
  }
  return buckets;
}

function render(lines: Line[]) {
  const out: string[] = [];
  for (const line of lines) {
    if (!line.text) {
      if (out.length && out[out.length - 1] !== "") out.push("");
      continue;
    }
    const indent = line.bullet ? "  ".repeat(Math.max(0, line.depth - 1)) : "";
    out.push(line.bullet ? `${indent}• ${line.text}` : line.text);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Joins an "As a / I want / so that" block into one sentence and leaves later paragraphs alone. */
function storyParagraph(lines: Line[]) {
  const blocks = render(lines).split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  if (!blocks.length) return "";
  const first = blocks[0].split("\n").map((line) => line.trim()).filter(Boolean);
  if (first.length >= 2 && first.some((line) => /^as an?\b/i.test(line)) && first.some((line) => /^i want\b/i.test(line))) {
    blocks[0] = first.join(" ");
  }
  return blocks.join("\n\n");
}

function cleanTitle(text: string) {
  return text.replace(/^user story\s*\|\|\s*/i, "").replace(/\s+/g, " ").trim();
}

function takeTitle(lead: Line[]) {
  const content = lead.filter((line) => line.text);
  if (content.length >= 2) {
    const first = content[0].text;
    if (!/^as an?\b/i.test(first) && first.length <= 180 && /^as an?\b/i.test(content[1].text)) {
      return { title: cleanTitle(first), rest: content.slice(1) };
    }
  }
  const groups: Line[][] = [[]];
  for (const line of lead) {
    if (!line.text) {
      if (groups[groups.length - 1].length) groups.push([]);
      continue;
    }
    groups[groups.length - 1].push(line);
  }
  const paras = groups.filter((group) => group.length);
  if (paras.length >= 2) {
    const first = render(paras[0]);
    if (first && !/^as an?\b/i.test(first) && !first.includes("\n") && first.length <= 180) {
      return { title: cleanTitle(first), rest: paras.slice(1).flat() };
    }
  }
  return { title: "", rest: lead };
}

function meaningful(text: string) {
  const trimmed = text.trim();
  if (/^(acceptance criteria|test data|description|pre[\s-]?conditions?|user story|story)$/i.test(trimmed)) return "";
  return trimmed;
}

function longer(a: string, b: string) {
  return a.trim().length >= b.trim().length ? a.trim() : b.trim();
}

function formatCriteria(text: string) {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (/^(?:•\s*)?AC\d+\b/i.test(line.trim()) && out.length && out[out.length - 1] !== "") out.push("");
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export type StoryParts = {
  title: string;
  story: string;
  description: string;
  preconditions: string;
  acceptanceCriteria: string;
  testData: string;
};

/** Reads headings inside a description, including Jira wiki (`h3. Acceptance Criteria`, `*bold*`). */
export function readStoryParts(input: { name?: string; story: string; acceptanceCriteria: string; testData: string }): StoryParts {
  const fromStory = consume(input.story);
  const fromCriteria = consume(input.acceptanceCriteria);
  const fromTest = consume(input.testData);
  const { title, rest } = takeTitle(fromStory.lead);
  const story = [storyParagraph(rest), storyParagraph(fromStory.story)].filter(Boolean).join("\n\n");
  const criteriaField = meaningful(render(fromCriteria.lead)) || render(fromCriteria.acceptance);
  const testField = meaningful(render(fromTest.lead)) || render(fromTest.test);
  return {
    title: title || (/^user story\b/i.test(input.name ?? "") || (input.name ?? "").includes("||") ? cleanTitle(input.name ?? "") : ""),
    story,
    description: render(fromStory.description),
    preconditions: longer(render(fromStory.preconditions), render(fromCriteria.preconditions)),
    acceptanceCriteria: formatCriteria(longer(render(fromStory.acceptance), criteriaField)),
    testData: longer(testField, longer(render(fromStory.test), render(fromCriteria.test))),
  };
}

function chooseName(original: string, title: string) {
  const cleaned = cleanTitle(original);
  if (!cleaned) return (title || "Imported story").slice(0, 120);
  if (/^user story\b/i.test(original) || original.includes("||")) return (title || cleaned).slice(0, 120);
  return cleaned.slice(0, 120);
}

/** Story text kept for the agents and the manual tab. Sections stay labelled so they can be shown apart. */
export function arrangeStory(input: StoryFields): StoryFields {
  const parts = readStoryParts(input);
  const story = [parts.title, parts.story, parts.description ? `Description\n${parts.description}` : ""].filter(Boolean).join("\n\n");
  const acceptanceCriteria = [
    parts.preconditions ? `Preconditions\n${parts.preconditions}` : "",
    parts.acceptanceCriteria ? `Acceptance criteria\n${parts.acceptanceCriteria}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  return {
    storyKey: input.storyKey.trim(),
    name: chooseName(input.name, parts.title),
    story,
    acceptanceCriteria,
    testData: parts.testData,
  };
}

/** Cards for the upload tab: one block per category, with the title pulled out as the heading. */
export function presentStory(input: { storyKey: string; story: string; acceptanceCriteria: string; testData: string }): PresentedStory {
  const parts = readStoryParts(input);
  const cards: StoryCard[] = [];
  if (parts.story) cards.push({ label: "Story", text: parts.story });
  if (parts.description) cards.push({ label: "Description", text: parts.description });
  if (parts.preconditions) cards.push({ label: "Preconditions", text: parts.preconditions });
  if (parts.acceptanceCriteria) cards.push({ label: "Acceptance criteria", text: parts.acceptanceCriteria });
  if (parts.testData) cards.push({ label: "Test data", text: parts.testData });
  if (!cards.length && input.story.trim()) cards.push({ label: "Story", text: input.story.trim() });
  return { title: parts.title, storyKey: input.storyKey.trim(), cards };
}
