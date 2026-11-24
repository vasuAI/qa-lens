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
};

type Json = Record<string, unknown>;

function asObj(v: unknown): Json {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};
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
      endpoints.push({
        method: method.toUpperCase(),
        path,
        summary: String(op.summary ?? op.description ?? ""),
        successCodes: responses.filter((c) => c >= 200 && c < 300),
        documentedCodes: responses,
        requestSchema: resolveRefs(json.schema, root) ?? null,
        examples,
      });
    }
  }
  return endpoints;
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
