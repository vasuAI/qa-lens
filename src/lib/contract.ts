/**
 * Checks a JSON response against the response schema in the OpenAPI spec, without AI.
 * Covers the parts of OpenAPI 3.0 / 3.1 schemas that decide a response's shape: type (and type
 * lists), nullable, required, properties, additionalProperties: false, items, enum, allOf,
 * anyOf / oneOf. Formats, patterns and number ranges are not checked.
 */
import type { Endpoint } from "./openapi";

type Schema = Record<string, unknown>;
const asObj = (v: unknown): Schema => (v && typeof v === "object" && !Array.isArray(v) ? (v as Schema) : {});

function typeOf(v: unknown) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function fits(type: string, actual: string) {
  return type === actual || (type === "number" && actual === "integer");
}

export function validateSchema(schemaIn: unknown, value: unknown, at = "body", out: string[] = [], limit = 8): string[] {
  if (out.length >= limit) return out;
  const schema = asObj(schemaIn);
  if (!Object.keys(schema).length) return out;
  if (value === null && (schema.nullable === true || (Array.isArray(schema.type) && schema.type.includes("null")))) return out;

  if (Array.isArray(schema.allOf)) for (const part of schema.allOf) validateSchema(part, value, at, out, limit);
  const options = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : null;
  if (options?.length) {
    // oneOf is treated like anyOf: an API that matches two shapes is not what a QA report is about.
    if (!options.some((option) => validateSchema(option, value, at, [], 1).length === 0)) out.push(`${at}: matches none of the ${options.length} allowed shapes`);
    return out;
  }

  const actual = typeOf(value);
  const types = Array.isArray(schema.type) ? schema.type.map(String) : typeof schema.type === "string" ? [schema.type] : schema.properties ? ["object"] : schema.items ? ["array"] : [];
  if (types.length && !types.some((t) => fits(t, actual))) {
    out.push(`${at}: expected ${types.join(" or ")}, got ${actual === "null" ? "null" : `${actual} ${preview(value)}`}`);
    return out;
  }
  if (Array.isArray(schema.enum) && schema.enum.length && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    out.push(`${at}: ${preview(value)} is not one of ${schema.enum.slice(0, 6).map((e) => JSON.stringify(e)).join(", ")}`);
  }
  if (actual === "object") {
    const obj = value as Record<string, unknown>;
    const props = asObj(schema.properties);
    for (const key of Array.isArray(schema.required) ? schema.required.map(String) : []) {
      if (!(key in obj)) out.push(`${at}.${key}: required but missing`);
    }
    for (const [key, sub] of Object.entries(props)) {
      if (key in obj) validateSchema(sub, obj[key], `${at}.${key}`, out, limit);
    }
    if (schema.additionalProperties === false) {
      const extra = Object.keys(obj).filter((k) => !(k in props));
      if (extra.length) out.push(`${at}: fields not in the spec: ${extra.slice(0, 5).join(", ")}`);
    } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
      for (const [key, v] of Object.entries(obj)) if (!(key in props)) validateSchema(schema.additionalProperties, v, `${at}.${key}`, out, limit);
    }
  }
  if (actual === "array" && schema.items) {
    (value as unknown[]).slice(0, 50).forEach((item, i) => validateSchema(schema.items, item, `${at}[${i}]`, out, limit));
  }
  return out.slice(0, limit);
}

function preview(v: unknown) {
  const s = JSON.stringify(v) ?? String(v);
  return s.length > 40 ? `${s.slice(0, 37)}…` : s;
}

/** The spec endpoint a concrete request path belongs to: `/users/42?x=1` matches `/users/{id}`. */
export function endpointFor(endpoints: Endpoint[], method: string, path: string): Endpoint | undefined {
  const bare = path.split("?")[0].replace(/\/+$/, "") || "/";
  const exact = endpoints.find((e) => e.method === method && (e.path.replace(/\/+$/, "") || "/") === bare);
  if (exact) return exact;
  return endpoints.find((e) => {
    if (e.method !== method) return false;
    const re = new RegExp(
      `^${(e.path.replace(/\/+$/, "") || "/")
        .split(/(\{[^}]+\}|:[A-Za-z_][\w-]*)/)
        .map((part, i) => (i % 2 ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
        .join("")}$`,
    );
    return re.test(bare);
  });
}

/** The documented schema for a status: exact code, then 2XX, then default. */
export function responseSchemaFor(endpoint: Endpoint, status: number): unknown {
  const schemas = endpoint.responseSchemas ?? {};
  return schemas[String(status)] ?? schemas[`${String(status)[0]}XX`] ?? schemas[`${String(status)[0]}xx`] ?? schemas.default;
}

export type ContractProblem = { endpoint: Endpoint; status: number; problems: string[] };

/** Problems for one response, or null when the spec has no schema for it or it matches. */
export function checkContract(endpoint: Endpoint, status: number, body: string): ContractProblem | null {
  const schema = responseSchemaFor(endpoint, status);
  if (!schema) return null;
  let json: unknown;
  try {
    json = body.trim() ? JSON.parse(body) : undefined;
  } catch {
    return { endpoint, status, problems: ["body: not JSON, though the spec documents a JSON response"] };
  }
  if (json === undefined) return { endpoint, status, problems: ["body: empty, though the spec documents a JSON response"] };
  const problems = validateSchema(schema, json);
  return problems.length ? { endpoint, status, problems } : null;
}
