import * as XLSX from "xlsx";
import { arrangeStory, isChangelog, type StoryFields } from "@/lib/story-text";

export type ImportedStory = StoryFields;

const COLUMNS = {
  key: ["storykey", "issuekey", "key", "ticket"],
  name: ["modulename", "name", "title", "summary"],
  story: ["userstory", "story", "description", "details"],
  ac: ["acceptancecriteria", "acceptancecriterion", "criteria", "ac"],
  test: ["testdata", "testdetails"],
};

const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "");
const cell = (value: unknown) => String(value ?? "").trim();

function findColumn(headers: string[], names: string[]) {
  const ranked = headers.map((header) => ({ header, key: norm(header) }));
  for (const name of names) {
    const exact = ranked.find((row) => row.key === name);
    if (exact) return exact.header;
  }
  for (const name of names) {
    if (name.length < 4) continue;
    const loose = ranked.find((row) => row.key.endsWith(name) || row.key.includes(name));
    if (loose) return loose.header;
  }
  return undefined;
}

/** Maps a header row plus data rows. Returns null when the headers are not story columns. */
export function storiesFromMatrix(matrix: string[][]): ImportedStory[] | null {
  if (matrix.length < 2) return null;
  const [header, ...body] = matrix;
  const records = body
    .map((row) => {
      const record: Record<string, string> = {};
      header.forEach((name, index) => {
        const key = name.trim();
        if (key) record[key] = (row[index] ?? "").trim();
      });
      return record;
    })
    .filter((record) => Object.values(record).some(Boolean));
  if (!records.length) return null;
  return recordsToStories(records);
}

function recordsToStories(rows: Record<string, unknown>[]): ImportedStory[] | null {
  if (!rows.length) return null;
  const headers = Object.keys(rows[0]);
  const keyCol = findColumn(headers, COLUMNS.key);
  const nameCol = findColumn(headers, COLUMNS.name);
  const storyCol = findColumn(headers, COLUMNS.story);
  const acCol = findColumn(headers, COLUMNS.ac);
  const testCol = findColumn(headers, COLUMNS.test);
  if (!storyCol && !acCol && !nameCol) return null;
  const typeHeader = headers.find((header) => norm(header) === "type");
  const stories: ImportedStory[] = [];
  for (const row of rows) {
    if (typeHeader && /^history$/i.test(cell(row[typeHeader]))) continue;
    const storyKey = keyCol ? cell(row[keyCol]) : "";
    const name = nameCol ? cell(row[nameCol]) : "";
    const body = storyCol ? cell(row[storyCol]) : "";
    const story = name && body && !body.toLowerCase().includes(name.toLowerCase()) ? `${name}\n\n${body}` : body || name;
    const acceptanceCriteria = acCol ? cell(row[acCol]) : "";
    const testData = testCol ? cell(row[testCol]) : "";
    if (!story && !acceptanceCriteria && !testData) continue;
    if (isChangelog(name, story)) continue;
    stories.push(
      arrangeStory({
        storyKey,
        name: name || storyKey || story.split("\n")[0].slice(0, 80),
        story,
        acceptanceCriteria,
        testData,
      }),
    );
  }
  return stories;
}

/** Reads every sheet of a .csv, .xls, or .xlsx file. Each row is one story. */
export function storiesFromSheet(data: Buffer, filename: string): ImportedStory[] {
  const book = XLSX.read(data, { type: "buffer", raw: false });
  const stories: ImportedStory[] = [];
  let matchedSheet = false;
  for (const sheetName of book.SheetNames) {
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(book.Sheets[sheetName], { defval: "", raw: false });
    const found = recordsToStories(rows);
    if (!found) continue;
    matchedSheet = true;
    stories.push(...found);
  }
  if (!matchedSheet) {
    throw new Error(`${filename} needs a header row with columns like Story key, Story, Acceptance criteria, and Test data.`);
  }
  return finishStories(stories, filename);
}

/** One story written as paragraphs, with headings such as Acceptance criteria kept on their own line. */
export function storyFromNarrative(text: string, filename: string): ImportedStory[] {
  let body = text.replace(/\u0000/g, "").trim();
  if (body.length < 8) throw new Error(`${filename} has no story text.`);
  const storyKey = narrativeKey(body);
  if (storyKey) {
    body = body
      .split("\n")
      .map((line, index) => (index <= 5 ? line.replace(`[${storyKey}]`, "").trim() : line))
      .filter((line, index) => index > 5 || line !== storyKey)
      .join("\n")
      .trim();
  }
  const name = filename.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim() || "Imported story";
  return [arrangeStory({ storyKey, name, story: body, acceptanceCriteria: "", testData: "" })];
}

function narrativeKey(text: string) {
  for (const line of text.split("\n").slice(0, 6)) {
    const bracket = line.match(/\[([A-Z][A-Z0-9]+-\d+)\]/);
    if (bracket) return bracket[1];
    if (/^[A-Z][A-Z0-9]+-\d+$/.test(line.trim())) return line.trim();
  }
  return "";
}

export function finishStories(stories: ImportedStory[], filename: string) {
  const usable = dedupeStories(stories);
  if (!usable.length) {
    throw new Error(`${filename} has no story to import. Rows such as "Updated the Link" are history, so they are skipped.`);
  }
  return usable;
}

function dedupeStories(stories: ImportedStory[]) {
  const byKey = new Map<string, ImportedStory>();
  const unkeyed: ImportedStory[] = [];
  for (const story of stories) {
    const key = story.storyKey.toLowerCase();
    if (!key) {
      unkeyed.push(story);
      continue;
    }
    const previous = byKey.get(key);
    byKey.set(key, previous ? mergeStories(previous, story) : story);
  }
  return [...byKey.values(), ...unkeyed];
}

function mergeStories(a: ImportedStory, b: ImportedStory): ImportedStory {
  const pick = (left: string, right: string) => (left.length >= right.length ? left : right);
  return {
    storyKey: a.storyKey || b.storyKey,
    name: pick(a.name, b.name),
    story: pick(a.story, b.story),
    acceptanceCriteria: pick(a.acceptanceCriteria, b.acceptanceCriteria),
    testData: a.testData || b.testData,
  };
}

export function importedModuleName(story: ImportedStory) {
  if (story.storyKey && story.name && story.name.toLowerCase() !== story.storyKey.toLowerCase()) {
    return `${story.storyKey} ${story.name}`.slice(0, 120);
  }
  return (story.name || story.storyKey || "Imported story").slice(0, 120);
}
