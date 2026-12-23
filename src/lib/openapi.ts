import YAML from "yaml";

export type SpecExample = { name: string; value: unknown };

export type Endpoint = {
  method: string;
  path: string;
  summary: string;
  successCodes: number[];
  documentedCodes: number[];
  requestSchema: unknown;
  examples: SpecExample[];
  /** JSON response schema per status code ("200", "201", "default"), when the spec documents one. */
  responseSchemas?: Record<string, unknown>;
  /** Path and query parameters the spec documents, with an example value when it has one. */
  parameters?: SpecParameter[];
};

export type SpecParameter = { name: string; in: "path" | "query"; required: boolean; example?: string };

type Json = Record<string, unknown>;

function asObj(v: unknown): Json {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};
}

function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** Resolves local "#/components/..." refs a few levels deep so the AI sees real field names. */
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

export function parseSpec(text: string): Endpoint[] {
  if (!text.trim()) return [];
  let raw: unknown;
  try {
    raw = text.trim().startsWith("{") ? JSON.parse(text) : YAML.parse(text);
  } catch (err) {
    throw new Error(`API spec could not be read as JSON or YAML: ${(err as Error).message}`);
  }
  const root = asObj(raw);
  const paths = asObj(root.paths);
  const endpoints: Endpoint[] = [];
  const methods = ["get", "post", "put", "patch", "delete"];

  for (const [path, item] of Object.entries(paths)) {
    for (const method of methods) {
      const op = asObj(asObj(item)[method]);
      if (!Object.keys(op).length) continue;
      const responses = Object.keys(asObj(op.responses))
        .map(Number)
        .filter((n) => !Number.isNaN(n));
      const json = asObj(asObj(asObj(op.requestBody).content)["application/json"]);
      const examples: SpecExample[] = [];
      if (json.example !== undefined) examples.push({ name: "default", value: json.example });
      for (const [name, ex] of Object.entries(asObj(json.examples))) {
        examples.push({ name, value: resolveRefs(asObj(ex).value, root) });
      }
      const responseSchemas: Record<string, unknown> = {};
      for (const [code, res] of Object.entries(asObj(op.responses))) {
        const resolved = asObj(resolveRefs(res, root));
        const schema = asObj(asObj(resolved.content)["application/json"]).schema;
        if (schema && typeof schema === "object") responseSchemas[code] = schema;
      }
      const parameters: SpecParameter[] = [];
      for (const raw of [...arr(asObj(item).parameters), ...arr(op.parameters)]) {
        const param = asObj(resolveRefs(raw, root));
        if ((param.in !== "path" && param.in !== "query") || typeof param.name !== "string") continue;
        const schema = asObj(param.schema);
        const example = param.example ?? schema.example ?? (Array.isArray(schema.enum) ? schema.enum[0] : undefined) ?? schema.default;
        const entry: SpecParameter = { name: param.name, in: param.in, required: param.in === "path" || param.required === true };
        if (example !== undefined && example !== null && typeof example !== "object") entry.example = String(example);
        const at = parameters.findIndex((p) => p.name === entry.name && p.in === entry.in);
        if (at >= 0) parameters[at] = entry;
        else parameters.push(entry);
      }
      endpoints.push({
        method: method.toUpperCase(),
        path,
        summary: String(op.summary ?? op.description ?? ""),
        successCodes: responses.filter((c) => c >= 200 && c < 300),
        documentedCodes: responses,
        requestSchema: resolveRefs(json.schema, root) ?? null,
        examples,
        ...(Object.keys(responseSchemas).length ? { responseSchemas } : {}),
        ...(parameters.length ? { parameters } : {}),
      });
    }
  }
  return endpoints;
}

/** `email: …` / `password: …` / `otp: …` lines from Story test data (keys lowercased for lookup). */
export function testDataFields(testData: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of testData.split(/\r?\n/)) {
    const m = line.match(/^\s*([a-zA-Z0-9_]+)\s*[:=]\s*(.+?)\s*$/);
    if (m) out[m[1].toLowerCase()] = m[2];
  }
  return out;
}

/** Extra API params with original key casing preserved (`logDate`, not `logdate`). */
export function parseParamLines(text: string): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([a-zA-Z0-9_]+)\s*[:=]\s*(.+?)\s*$/);
    if (m) out.push({ key: m[1], value: m[2] });
  }
  return out;
}

/** Builds a JSON sample from an OpenAPI schema, preferring test-data overrides and schema examples. */
export function exampleFromSchema(schema: unknown, overrides: Record<string, string> = {}): unknown {
  const s = asObj(schema);
  if (s.type === "array") {
    const item = exampleFromSchema(s.items, overrides);
    return item === undefined ? [] : [item];
  }
  if (s.type === "object" || s.properties) {
    const out: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(asObj(s.properties))) {
      const prop = asObj(raw);
      const override = overrides[key.toLowerCase()];
      if (override !== undefined) {
        out[key] = prop.type === "number" || prop.type === "integer" ? Number(override) : override;
        continue;
      }
      if (prop.example !== undefined) {
        out[key] = prop.example;
        continue;
      }
      if (Array.isArray(prop.enum) && prop.enum.length) {
        out[key] = prop.enum[0];
        continue;
      }
      if (prop.default !== undefined) {
        out[key] = prop.default;
        continue;
      }
      if (prop.type === "string") out[key] = "";
      else if (prop.type === "number" || prop.type === "integer") out[key] = 0;
      else if (prop.type === "boolean") out[key] = false;
      else if (prop.type === "object" || prop.properties || prop.type === "array") out[key] = exampleFromSchema(prop, overrides);
    }
    return out;
  }
  if (s.example !== undefined) return s.example;
  if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];
  return undefined;
}

/** Overlay Setup params onto a JSON body — fills empty/missing keys (e.g. logDate). */
export function applyParamFields(value: unknown, params: string): unknown {
  const entries = parseParamLines(params);
  if (!entries.length) return value;
  if (value === undefined || value === null || typeof value !== "object" || Array.isArray(value)) {
    const out: Record<string, unknown> = {};
    for (const { key, value: raw } of entries) {
      out[key] = /^\d+$/.test(raw) ? Number(raw) : raw;
    }
    return out;
  }
  const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  const lowerKeys = new Map(Object.keys(out).map((key) => [key.toLowerCase(), key]));
  for (const { key, value: raw } of entries) {
    const existing = lowerKeys.get(key.toLowerCase());
    const coerced = /^\d+$/.test(raw) ? Number(raw) : raw;
    if (!existing) {
      out[key] = coerced;
      lowerKeys.set(key.toLowerCase(), key);
      continue;
    }
    // Extra params always win — including overriding a non-empty example (e.g. logType / logDate).
    out[existing] = coerced;
  }
  return out;
}

/** Append Setup params as query string for GET/DELETE (and any call with no body). */
export function applyQueryParams(path: string, params: string): string {
  const entries = parseParamLines(params);
  if (!entries.length) return path;
  const [base, qs = ""] = path.split("?");
  const existing = new Set(
    qs
      .split("&")
      .filter(Boolean)
      .map((part) => decodeURIComponent(part.split("=")[0] || "").toLowerCase()),
  );
  const extra: string[] = [];
  for (const { key, value } of entries) {
    if (existing.has(key.toLowerCase())) continue;
    extra.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
    existing.add(key.toLowerCase());
  }
  if (!extra.length) return path;
  return qs ? `${base}?${qs}&${extra.join("&")}` : `${base}?${extra.join("&")}`;
}

/**
 * JSON body for a planned request. Prefers a spec example, then the request schema, then Extra params.
 * Extra params from Setup overlay/override example fields. No product-specific path heuristics.
 */
export function requestBodyForEndpoint(endpoint: Endpoint, testData: string, apiParams = ""): string {
  if (!["POST", "PUT", "PATCH"].includes(endpoint.method)) return "";
  const fields = { ...testDataFields(testData), ...testDataFields(apiParams) };
  const fromExample = endpoint.examples.find((ex) => ex.value !== undefined);
  if (fromExample) return JSON.stringify(applyParamFields(fromExample.value, apiParams));
  if (endpoint.requestSchema) return JSON.stringify(exampleFromSchema(endpoint.requestSchema, fields));
  if (parseParamLines(apiParams).length) return JSON.stringify(applyParamFields({}, apiParams));
  return "";
}

/** Compact text the model reads; keeps it short so prompts stay cheap. */
export function describeEndpoints(endpoints: Endpoint[]): string {
  return endpoints
    .map((e) =>
      [
        `${e.method} ${e.path} — ${e.summary}`,
        `  documented responses: ${e.documentedCodes.join(", ") || "none"}`,
        e.requestSchema ? `  request schema: ${JSON.stringify(e.requestSchema)}` : "",
        e.examples.length
          ? `  examples: ${e.examples.map((x) => `${x.name}=${JSON.stringify(x.value)}`).join("; ")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n\n");
}
