import YAML from "yaml";
import { exampleFromSchema } from "./openapi";

export type CollectedRequest = {
  section: string;
  name: string;
  method: string;
  path: string;
  body: string;
  summary: string;
  /** OpenAPI only: the operation's responses (refs resolved) and parameters, kept so contract checks and load tests can use them. */
  responses?: Record<string, unknown>;
  parameters?: unknown[];
};

export type ApiCollection = {
  baseUrl: string;
  requests: CollectedRequest[];
};

export type SectionApi = { method: string; path: string; summary: string };

type Json = Record<string, unknown>;

function asObj(v: unknown): Json {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};
}

const METHODS = ["get", "post", "put", "patch", "delete"];

/** A folder or tag belongs to a module when the names share their meaningful words, or the story key is in the section name. */
export function sectionMatches(section: string, moduleName: string, storyKey?: string | null) {
  const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const words = (value: string) => norm(value).split(" ").filter((word) => word.length > 2 && !/^\d+$/.test(word));
  const sectionWords = words(section);
  const nameWords = words(moduleName);
  if (!sectionWords.length || !nameWords.length) return false;
  if (sectionWords.join(" ") === nameWords.join(" ")) return true;
  const key = (storyKey ?? "").trim().toLowerCase();
  if (key && section.toLowerCase().includes(key)) return true;
  if (sectionWords.every((word) => nameWords.includes(word))) return true;
  if (nameWords.every((word) => sectionWords.includes(word))) return true;
  return false;
}

function applyVars(value: string, variables: Record<string, string>) {
  return value.replace(/\{\{([^}]+)\}\}/g, (_, key: string) => variables[key.trim()] ?? "");
}

function postmanPath(url: unknown, variables: Record<string, string>) {
  if (typeof url === "string") return pathFromRaw(applyVars(url, variables));
  const obj = asObj(url);
  if (Array.isArray(obj.path)) {
    const path = `/${obj.path.map((part) => applyVars(String(part), variables)).filter(Boolean).join("/")}`;
    const query = (Array.isArray(obj.query) ? obj.query : [])
      .map((item) => asObj(item))
      .filter((item) => item.key)
      .map((item) => `${applyVars(String(item.key), variables)}=${applyVars(String(item.value ?? ""), variables)}`)
      .join("&");
    return query ? `${path}?${query}` : path;
  }
  return pathFromRaw(applyVars(String(obj.raw ?? ""), variables));
}

function pathFromRaw(raw: string) {
  try {
    const url = new URL(raw);
    return `${url.pathname}${url.search}`;
  } catch {
    const trimmed = raw.trim();
    if (!trimmed) return "/";
    return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  }
}

function walkPostman(items: unknown[], section: string, variables: Record<string, string>, out: CollectedRequest[]) {
  for (const item of items) {
    const node = asObj(item);
    if (Array.isArray(node.item)) {
      walkPostman(node.item, section || String(node.name ?? ""), variables, out);
      continue;
    }
    const request = asObj(node.request);
    if (!Object.keys(request).length) continue;
    const body = asObj(request.body);
    out.push({
      section,
      name: String(node.name ?? "Request"),
      method: String(request.method ?? "GET").toUpperCase(),
      path: postmanPath(request.url, variables),
      body: body.mode === "raw" ? String(body.raw ?? "") : "",
      summary: String(node.name ?? ""),
    });
  }
}

function fromPostman(root: Json): ApiCollection {
  const variables: Record<string, string> = {};
  for (const item of Array.isArray(root.variable) ? root.variable : []) {
    const variable = asObj(item);
    if (variable.key) variables[String(variable.key)] = String(variable.value ?? "");
  }
  const requests: CollectedRequest[] = [];
  walkPostman(Array.isArray(root.item) ? root.item : [], "", variables, requests);
  const baseUrl = variables.baseUrl || variables.base_url || variables.url || variables.host || "";
  return { baseUrl, requests };
}

/** Resolves local "#/components/..." refs so OpenAPI request schemas become real field lists. */
function resolveRefs(node: unknown, root: Json, depth = 0): unknown {
  if (depth > 6 || node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map((n) => resolveRefs(n, root, depth + 1));
  const obj = node as Json;
  if (typeof obj.$ref === "string" && obj.$ref.startsWith("#/")) {
    const target = obj.$ref
      .slice(2)
      .split("/")
      .reduce<unknown>((acc, key) => asObj(acc)[key], root);
    return resolveRefs(target, root, depth + 1);
  }
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, resolveRefs(v, root, depth + 1)]));
}

function fromOpenApi(root: Json): ApiCollection {
  const server = asObj((Array.isArray(root.servers) ? root.servers : [])[0]);
  const requests: CollectedRequest[] = [];
  for (const [path, item] of Object.entries(asObj(root.paths))) {
    for (const method of METHODS) {
      const op = asObj(asObj(item)[method]);
      if (!Object.keys(op).length) continue;
      const tags = Array.isArray(op.tags) ? op.tags.map(String).filter(Boolean) : [];
      const params = [
        ...(Array.isArray(asObj(item).parameters) ? (asObj(item).parameters as unknown[]) : []),
        ...(Array.isArray(op.parameters) ? op.parameters : []),
      ].map((param) => resolveRefs(param, root));
      const json = asObj(asObj(asObj(op.requestBody).content)["application/json"]);
      let body = "";
      if (json.example !== undefined) body = JSON.stringify(json.example);
      else {
        const schema = resolveRefs(json.schema, root);
        if (schema) {
          const sample = exampleFromSchema(schema);
          if (sample !== undefined) body = JSON.stringify(sample);
        }
      }
      requests.push({
        section: tags[0] ?? "",
        name: String(op.summary ?? op.operationId ?? `${method.toUpperCase()} ${path}`),
        method: method.toUpperCase(),
        path,
        body,
        summary: String(op.summary ?? ""),
        ...(Object.keys(asObj(op.responses)).length ? { responses: asObj(resolveRefs(op.responses, root)) } : {}),
        ...(params.length ? { parameters: params } : {}),
      });
    }
  }
  return { baseUrl: typeof server.url === "string" ? server.url : "", requests };
}

const STOP_WORDS = new Set(["user", "admin", "the", "and", "for", "app", "api"]);

function meaningfulWords(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((word) => word.length > 2 && !/^\d+$/.test(word) && !STOP_WORDS.has(word));
}

/** Swagger UI hides the download button and serves an HTML page. The spec is a separate JSON document. */
export function looksLikeSwaggerPage(text: string) {
  return /<!doctype html/i.test(text) || /<html[\s>]/i.test(text) || /swagger-ui-init\.js/i.test(text);
}

/** Pulls an OpenAPI document out of raw JSON, YAML, or the script Swagger UI embeds. */
export function extractOpenApiText(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || looksLikeSwaggerPage(trimmed)) return null;
  if (trimmed.startsWith("{") || trimmed.startsWith("[") || /^(openapi|swagger)\s*:/i.test(trimmed)) return trimmed;
  const marker = trimmed.search(/["']?swaggerDoc["']?\s*[:=]/);
  if (marker < 0) return null;
  const start = trimmed.indexOf("{", marker);
  if (start < 0) return null;
  return sliceJsonObject(trimmed, start);
}

function sliceJsonObject(text: string, start: number) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** Links to try for a Swagger page. The page itself is HTML; `/swagger-json` is the spec. */
export function swaggerSpecCandidates(input: string) {
  const url = new URL(input.trim());
  url.hash = "";
  const direct = url.toString();
  const page = direct.endsWith("/") ? direct : `${direct}/`;
  return [...new Set([`${url.origin}/swagger-json`, direct, new URL("swagger-ui-init.js", page).toString()])];
}

export function requestKey(method: string, path: string) {
  const bare = path.split("?")[0];
  return `${method.toUpperCase()} ${bare.startsWith("/") ? bare : `/${bare}`}`;
}

export type CatalogRequest = { key: string; section: string; method: string; path: string; summary: string };

export function catalogOf(requests: CollectedRequest[]): CatalogRequest[] {
  const seen = new Set<string>();
  const out: CatalogRequest[] = [];
  for (const request of requests) {
    const key = requestKey(request.method, request.path);
    if (seen.has(key)) continue;
    seen.add(key);
    const path = request.path.split("?")[0];
    out.push({
      key,
      section: request.section || "Other",
      method: request.method,
      path: path.startsWith("/") ? path : `/${path}`,
      summary: request.summary || request.name,
    });
  }
  return out;
}

export function requestsForKeys(requests: CollectedRequest[], keys: string[]) {
  const wanted = new Set(keys);
  const seen = new Set<string>();
  return requests.filter((request) => {
    const key = requestKey(request.method, request.path);
    if (!wanted.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function collectionSections(requests: CollectedRequest[]) {
  const counts = new Map<string, number>();
  for (const request of requests) {
    const name = request.section || "Other";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.entries()].map(([name, count]) => ({ name, count }));
}

/** Picks the tag or folder that fits this module. A Login module matches a request named Login even when the tag is "User: Onboarding". */
export function suggestSection(requests: CollectedRequest[], moduleName: string, storyKey?: string | null) {
  const sections = collectionSections(requests).map((section) => section.name);
  const direct = sections.find((section) => sectionMatches(section, moduleName, storyKey));
  if (direct) return direct;
  const words = meaningfulWords(`${moduleName} ${storyKey ?? ""}`);
  if (!words.length) return "";
  let best = "";
  let bestScore = 0;
  for (const section of sections) {
    let score = 0;
    const sectionWords = meaningfulWords(section);
    for (const word of words) {
      if (sectionWords.includes(word)) score += 5;
    }
    for (const request of requests) {
      if ((request.section || "Other") !== section) continue;
      const hay = `${request.name} ${request.summary} ${request.path}`.toLowerCase();
      for (const word of words) {
        if (hay.includes(word)) score += 1;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      best = section;
    }
  }
  return bestScore > 0 ? best : "";
}

/** Which saved section produced the spec currently stored on the module. */
export function sectionForSpec(requests: CollectedRequest[], specText: string) {
  if (!specText.trim()) return "";
  let paths: string[] = [];
  try {
    const root = JSON.parse(specText) as { paths?: Record<string, unknown> };
    paths = Object.keys(root.paths ?? {});
  } catch {
    return "";
  }
  const known = new Set(paths);
  const scores = new Map<string, number>();
  for (const request of requests) {
    const path = request.path.split("?")[0];
    const normalized = path.startsWith("/") ? path : `/${path}`;
    if (!known.has(path) && !known.has(normalized)) continue;
    const name = request.section || "Other";
    scores.set(name, (scores.get(name) ?? 0) + 1);
  }
  let best = "";
  let count = 0;
  for (const [name, score] of scores) {
    if (score > count) {
      count = score;
      best = name;
    }
  }
  return best;
}

export function tryParseApiCollection(text: string) {
  try {
    if (!text.trim()) return null;
    return parseApiCollection(text);
  } catch {
    return null;
  }
}

/** Reads a Postman collection (v2) or an OpenAPI / Swagger document. Folders and tags become sections. */
export function parseApiCollection(text: string): ApiCollection {
  const extracted = extractOpenApiText(text);
  if (!extracted && looksLikeSwaggerPage(text)) {
    throw new Error("That file is the Swagger page, not the API spec. Paste the page link instead. The download button on that page is hidden.");
  }
  const trimmed = extracted ?? text.trim();
  if (!trimmed) throw new Error("The collection file is empty.");
  let raw: unknown;
  try {
    raw = trimmed.startsWith("{") || trimmed.startsWith("[") ? JSON.parse(trimmed) : YAML.parse(trimmed);
  } catch (err) {
    throw new Error(`The collection could not be read as JSON or YAML: ${(err as Error).message}`);
  }
  const root = asObj(raw);
  const info = asObj(root.info);
  const schema = String(info.schema ?? "");
  const postman = schema.includes("postman") || Array.isArray(root.item);
  const openapi = root.openapi || root.swagger || root.paths;
  if (postman && !openapi) return fromPostman(root);
  if (openapi) return fromOpenApi(root);
  throw new Error("Choose a Postman collection or an OpenAPI / Swagger file.");
}

/** A small OpenAPI document the API agent already knows how to read. */
export function collectionToSpec(requests: CollectedRequest[]) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const request of requests) {
    const path = request.path.startsWith("/") ? request.path.split("?")[0] : `/${request.path.split("?")[0]}`;
    const method = request.method.toLowerCase();
    const operation: Record<string, unknown> = {
      summary: request.summary || request.name,
      tags: request.section ? [request.section] : [],
      responses: request.responses && Object.keys(request.responses).length ? request.responses : { "200": { description: "Success" } },
      ...(request.parameters?.length ? { parameters: request.parameters } : {}),
    };
    if (request.body.trim()) {
      let example: unknown = request.body;
      try {
        example = JSON.parse(request.body);
      } catch {
        example = request.body;
      }
      operation.requestBody = { content: { "application/json": { example } } };
    }
    paths[path] = { ...(paths[path] ?? {}), [method]: operation };
  }
  return JSON.stringify({ openapi: "3.0.3", info: { title: "Imported collection", version: "1.0.0" }, paths }, null, 2);
}
