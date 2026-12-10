import { XMLParser } from "fast-xml-parser";
import { finishStories, storiesFromMatrix, storiesFromSheet, storyFromNarrative, type ImportedStory } from "@/lib/stories-sheet";

type XmlValue = string | number | boolean | null | XmlValue[] | { [key: string]: XmlValue };

const SHEET_EXT = [".csv", ".xls", ".xlsx"];

const parser = new XMLParser({
  ignoreAttributes: false,
  ignoreDeclaration: true,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
  trimValues: true,
  parseTagValue: false,
  processEntities: false,
});

type Mammoth = { convertToHtml: (input: { buffer: Buffer }) => Promise<{ value: string }> };
type WordExtractor = new () => { extract: (source: Buffer) => Promise<{ getBody: () => string }> };

/** Word (.doc, .docx), CSV, Excel (.xls, .xlsx), or XML. */
export function storyFileKind(filename: string) {
  const lower = filename.toLowerCase();
  if (SHEET_EXT.some((ext) => lower.endsWith(ext))) return "sheet" as const;
  if (lower.endsWith(".docx")) return "docx" as const;
  if (lower.endsWith(".doc")) return "doc" as const;
  if (lower.endsWith(".xml")) return "xml" as const;
  return null;
}

export async function storiesFromFile(data: Buffer, filename: string): Promise<ImportedStory[]> {
  const kind = storyFileKind(filename);
  if (!kind) throw new Error(`${filename} needs to be a Word, CSV, Excel, or XML file.`);
  if (kind === "sheet") return storiesFromSheet(data, filename);
  if (kind === "xml") return storiesFromXml(data, filename);
  if (kind === "docx") return storiesFromDocx(data, filename);
  return storiesFromDoc(data, filename);
}

async function storiesFromDocx(data: Buffer, filename: string) {
  const kind = sniffWord(data);
  if (kind === "html") return storiesFromWordHtml(data.toString("utf8"), filename);
  try {
    const html = await mammothHtml(data);
    if (html.trim()) return storiesFromHtml(html, filename);
  } catch {
    // A .docx name is sometimes an older .doc or an HTML export.
  }
  if (kind === "ole") return storiesFromOle(data, filename);
  throw new Error(`${filename} could not be read as a Word file.`);
}

async function storiesFromDoc(data: Buffer, filename: string) {
  const kind = sniffWord(data);
  if (kind === "html") return storiesFromWordHtml(data.toString("utf8"), filename);
  if (kind === "docx") return storiesFromDocx(data, filename);
  return storiesFromOle(data, filename);
}

/** Jira's Word export is an HTML page with a .doc name. The description is the story. */
function storiesFromWordHtml(html: string, filename: string): ImportedStory[] {
  const description = html.match(/id=["']descriptionArea["'][^>]*>([\s\S]*?)<\/td>/i)?.[1];
  if (!description) return storiesFromHtml(html, filename);
  const summary = html.match(/<h3[^>]*>[\s\S]*?<a[^>]*>\s*([\s\S]*?)<\/a>/i)?.[1] ?? "";
  const key = html.match(/\[#?([A-Z][A-Z0-9]+-\d+)\]/)?.[1] ?? "";
  const body = readable(description);
  const titled = summary && !body.toLowerCase().includes(readable(summary).toLowerCase()) ? `${readable(summary)}\n\n${body}` : body;
  const narrative = key && !titled.includes(key) ? `[${key}]\n${titled}` : titled;
  return storyFromNarrative(narrative, filename);
}

function sniffWord(data: Buffer) {
  if (data.length >= 2 && data[0] === 0x50 && data[1] === 0x4b) return "docx" as const;
  if (data.length >= 4 && data[0] === 0xd0 && data[1] === 0xcf && data[2] === 0x11 && data[3] === 0xe0) return "ole" as const;
  const start = data.subarray(0, 300).toString("utf8").trim().toLowerCase();
  if (start.startsWith("<!doctype") || start.startsWith("<html") || start.startsWith("<head") || start.startsWith("<?xml")) return "html" as const;
  return "other" as const;
}

async function storiesFromOle(data: Buffer, filename: string) {
  try {
    // word-extractor has no type declarations.
    // @ts-expect-error TS7016
    const loaded = (await import("word-extractor")) as { default?: WordExtractor } & WordExtractor;
    const Ctor = loaded.default ?? (loaded as unknown as WordExtractor);
    const doc = await new Ctor().extract(data);
    return storyFromNarrative(readable(doc.getBody()), filename);
  } catch {
    throw new Error(`${filename} could not be read as a Word file.`);
  }
}

async function mammothHtml(data: Buffer) {
  const mod = (await import("mammoth")) as { default?: Mammoth } & Partial<Mammoth>;
  const convert = mod.convertToHtml ?? mod.default?.convertToHtml;
  if (!convert) throw new Error("Could not read the Word file.");
  const result = await convert({ buffer: data });
  return result.value;
}

/** A Word file is either a table of stories or one story written with headings. */
export function storiesFromHtml(html: string, filename: string): ImportedStory[] {
  const tables = [...html.matchAll(/<table[\s\S]*?<\/table>/gi)].map((match) => htmlTable(match[0]));
  const stories: ImportedStory[] = [];
  let usedTable = false;
  for (const table of tables) {
    const found = storiesFromMatrix(table);
    if (found?.length) {
      stories.push(...found);
      usedTable = true;
    }
  }
  const prose = readable(usedTable ? html.replace(/<table[\s\S]*?<\/table>/gi, "\n") : html);
  if (!stories.length) {
    if (prose.trim()) return storyFromNarrative(prose, filename);
    throw new Error(`${filename} has no story text.`);
  }
  if (prose.replace(/\s+/g, " ").trim().length > 80) stories.push(...storyFromNarrative(prose, filename));
  return finishStories(stories, filename);
}

function htmlTable(table: string) {
  const rows: string[][] = [];
  for (const row of table.match(/<tr[\s\S]*?<\/tr>/gi) ?? []) {
    const cells = [...row.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((match) => readable(match[1]));
    if (cells.some(Boolean)) rows.push(cells);
  }
  return rows;
}

function storiesFromXml(data: Buffer, filename: string): ImportedStory[] {
  const xml = data.toString("utf8").replace(/^\uFEFF/, "").trim();
  if (!xml.startsWith("<")) throw new Error(`${filename} is not an XML file.`);
  let doc: XmlValue;
  try {
    doc = parser.parse(xml) as XmlValue;
  } catch {
    throw new Error(`${filename} could not be read as XML.`);
  }
  const stories: ImportedStory[] = [];
  const items = collectItems(doc);
  if (items.length) {
    const found = storiesFromMatrix([
      ["Story key", "Summary", "Description", "Acceptance criteria", "Test data"],
      ...items.map((item) => [item.key, item.name, item.story, item.acceptanceCriteria, item.testData]),
    ]);
    if (found?.length) stories.push(...found);
  }
  if (!stories.length) {
    for (const table of collectTables(doc)) {
      const found = storiesFromMatrix(table);
      if (found?.length) stories.push(...found);
    }
  }
  if (!stories.length) {
    const lines = collectParagraphs(doc);
    const text = readable(lines.length ? lines.join("\n") : allText(doc));
    if (text.trim()) return storyFromNarrative(text, filename);
  }
  if (!stories.length) throw new Error(`${filename} has no story to import.`);
  return finishStories(stories, filename);
}

type Draft = { key: string; name: string; story: string; acceptanceCriteria: string; testData: string };

const ITEM_TAGS = new Set(["item", "issue", "story", "userstory"]);
const BUCKETS = {
  key: ["key", "storykey", "issuekey", "ticket"],
  name: ["summary", "title", "name", "modulename"],
  story: ["description", "userstory", "story", "details"],
  ac: ["acceptancecriteria", "acceptancecriterion", "criteria"],
  test: ["testdata", "testdetails"],
};

function collectItems(node: XmlValue) {
  const out: Draft[] = [];
  const walk = (value: XmlValue) => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!isObj(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (key.startsWith("@_")) continue;
      if (!ITEM_TAGS.has(local(key))) {
        walk(child);
        continue;
      }
      for (const item of asList(child)) {
        const draft: Draft = { key: "", name: "", story: "", acceptanceCriteria: "", testData: "" };
        fillItem(item, draft);
        if (!draft.key) draft.key = storyKeyFrom(`${draft.name}\n${draft.story}`);
        if (draft.story || draft.acceptanceCriteria || draft.name) out.push(draft);
      }
    }
  };
  walk(node);
  return out;
}

function fillItem(node: XmlValue, draft: Draft) {
  if (!isObj(node)) return;
  const custom = node.customfield ?? node.customfields;
  if (custom) readCustom(custom, draft);
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith("@_") || key === "customfield" || key === "customfields") {
      const bucket = bucketOf(local(key));
      if (bucket === "key") assign(draft, "key", scalar(value));
      continue;
    }
    const bucket = bucketOf(local(key));
    if (bucket) assign(draft, bucket, fieldText(value));
  }
}

function readCustom(node: XmlValue, draft: Draft) {
  const fields = isObj(node) && (node.customfield || node.customfields) ? asList(node.customfield ?? node.customfields) : asList(node);
  for (const field of fields) {
    if (!isObj(field)) continue;
    const name = scalar(field.customfieldname ?? field.name ?? "");
    const bucket = bucketOf(name);
    if (!bucket) continue;
    assign(draft, bucket, fieldText(field.customfieldvalues ?? field.customfieldvalue ?? field.value ?? ""));
  }
}

function assign(draft: Draft, bucket: keyof typeof BUCKETS, text: string) {
  const value = readable(text);
  if (!value) return;
  if (bucket === "key") draft.key = draft.key || value;
  else if (bucket === "name") draft.name = draft.name || value;
  else if (bucket === "story") draft.story = draft.story ? `${draft.story}\n\n${value}` : value;
  else if (bucket === "ac") draft.acceptanceCriteria = draft.acceptanceCriteria ? `${draft.acceptanceCriteria}\n${value}` : value;
  else draft.testData = draft.testData ? `${draft.testData}\n${value}` : value;
}

function collectTables(node: XmlValue) {
  const tables: string[][][] = [];
  const walk = (value: XmlValue) => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!isObj(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (key.startsWith("@_")) continue;
      const name = local(key);
      if (name === "table" || name === "tbl" || name === "worksheet") {
        for (const table of asList(child)) {
          const rows = collectRows(table);
          if (rows.length >= 2) tables.push(rows);
          else walk(table);
        }
      } else if (name !== "row" && name !== "tr") {
        walk(child);
      }
    }
  };
  walk(node);
  return tables;
}

function collectRows(node: XmlValue) {
  const rows: string[][] = [];
  const walk = (value: XmlValue) => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!isObj(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (key.startsWith("@_")) continue;
      if (local(key) === "row" || local(key) === "tr") {
        for (const row of asList(child)) {
          const cells = cellsOf(row);
          if (cells.some(Boolean)) rows.push(cells);
        }
      } else {
        walk(child);
      }
    }
  };
  walk(node);
  return rows;
}

function cellsOf(row: XmlValue) {
  if (!isObj(row)) return [];
  const cells: string[] = [];
  for (const [key, value] of Object.entries(row)) {
    const name = local(key);
    if (name !== "cell" && name !== "td" && name !== "th" && name !== "tc" && name !== "data") continue;
    for (const cell of asList(value)) cells.push(readable(cellText(cell)));
  }
  return cells;
}

function cellText(cell: XmlValue) {
  const direct = scalar(cell);
  if (direct) return direct;
  const lines = collectParagraphs(cell);
  if (lines.length) return lines.join("\n");
  return allText(cell);
}

function collectParagraphs(node: XmlValue) {
  const lines: string[] = [];
  const walk = (value: XmlValue) => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!isObj(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (key.startsWith("@_")) continue;
      if (local(key) !== "p") {
        walk(child);
        continue;
      }
      for (const paragraph of asList(child)) {
        if (isWordParagraph(paragraph)) {
          const line = readable(paragraphLine(paragraph));
          if (line) lines.push(line);
        } else {
          walk(paragraph);
        }
      }
    }
  };
  walk(node);
  return lines;
}

function isWordParagraph(value: XmlValue) {
  return isObj(value) && ("r" in value || "t" in value || "pPr" in value || "#text" in value);
}

function paragraphLine(paragraph: XmlValue) {
  const bits: string[] = [];
  const texts = (value: XmlValue) => {
    if (Array.isArray(value)) {
      value.forEach(texts);
      return;
    }
    if (!isObj(value)) {
      if (typeof value === "string" || typeof value === "number") bits.push(String(value));
      return;
    }
    if ("t" in value) bits.push(scalar(value.t));
    for (const [key, child] of Object.entries(value)) {
      if (key === "t" || key.startsWith("@_") || key === "rPr" || key === "pPr") continue;
      texts(child);
    }
  };
  texts(paragraph);
  return bits.join("");
}

function allText(node: XmlValue): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(allText).filter(Boolean).join("\n");
  if (!isObj(node)) return "";
  return Object.entries(node)
    .filter(([key]) => !key.startsWith("@_"))
    .map(([, value]) => allText(value))
    .filter(Boolean)
    .join("\n");
}

function bucketOf(name: string): keyof typeof BUCKETS | null {
  const key = name.toLowerCase().replace(/[^a-z0-9]+/g, "");
  for (const [bucket, names] of Object.entries(BUCKETS) as [keyof typeof BUCKETS, string[]][]) {
    if (names.includes(key)) return bucket;
  }
  return null;
}

function storyKeyFrom(text: string) {
  const head = text.split("\n").slice(0, 5).join("\n");
  return head.match(/\[([A-Z][A-Z0-9]+-\d+)\]/)?.[1] ?? head.match(/^\s*([A-Z][A-Z0-9]+-\d+)\b/m)?.[1] ?? "";
}

function fieldText(value: XmlValue) {
  return scalar(value) || allText(value);
}

function scalar(value: XmlValue): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value).trim();
  if (Array.isArray(value)) return value.map(scalar).filter(Boolean).join("\n").trim();
  if (!isObj(value)) return "";
  if (typeof value["#text"] === "string" || typeof value["#text"] === "number") return String(value["#text"]).trim();
  const data = value.Data ?? value.data ?? value.t;
  if (data != null) return scalar(data);
  return "";
}

function readable(text: string) {
  if (!/<[a-z!/]/i.test(text)) return decodeEntities(text).replace(/\u00a0/g, " ").trim();
  const source = text.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<script[\s\S]*?<\/script>/gi, "");
  let listDepth = 0;
  let out = "";
  for (const match of source.matchAll(/<\/?(ol|ul|li|p|div|h[1-6]|br|tr|td|th)\b[^>]*\/?>|<[^>]+>|[^<]+/gi)) {
    const part = match[0];
    const tag = part.match(/^<(\/?)(ol|ul|li|p|div|h[1-6]|br|tr|td|th)\b/i);
    if (tag) {
      const closing = tag[1] === "/";
      const name = tag[2].toLowerCase();
      if (name === "ol" || name === "ul") {
        listDepth = Math.max(0, listDepth + (closing ? -1 : 1));
        continue;
      }
      if (name === "li" && !closing) {
        out += `\n${"  ".repeat(Math.max(0, listDepth - 1))}• `;
        continue;
      }
      if (name === "br" || closing) out += "\n";
      continue;
    }
    if (part.startsWith("<")) continue;
    out += decodeEntities(part).replace(/\u00a0/g, " ");
  }
  return out
    .split("\n")
    .map((line) => {
      const indent = line.match(/^ */)?.[0] ?? "";
      const rest = line.slice(indent.length).replace(/[ \t]+/g, " ").trim();
      if (!rest) return "";
      return rest.startsWith("•") ? `${indent}${rest}` : rest;
    })
    .join("\n")
    .replace(/\n{2,}(?= *•)/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeEntities(text: string) {
  return text
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, hex: string) => safeChar(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]{1,7});/g, (_, num: string) => safeChar(Number(num)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function safeChar(code: number) {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return "";
  return String.fromCodePoint(code);
}

function local(key: string) {
  return key.replace(/^@_/, "").toLowerCase();
}

function asList(value: XmlValue) {
  return Array.isArray(value) ? value : [value];
}

function isObj(value: XmlValue): value is { [key: string]: XmlValue } {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
