/**
 * Turns a ticket's `contract` blob into generated artifacts:
 *   - TypeScript types + matching Zod schemas (generate_types)
 *   - A runnable HTTP mock server (generate_mock)
 *
 * A contract's `request` / `response` may be expressed two ways, and both are
 * supported transparently:
 *   1. Shape-as-example (the convention used elsewhere):  { email: "string" }
 *      -> types are inferred from the runtime types of the example values.
 *   2. JSON Schema:  { type: "object", properties: {...}, required: [...] }
 *      -> types honor `required`/optional and enums.
 */

import type { Ticket } from "./db.js";

export interface Shape {
  /** TypeScript type expression, e.g. `{ email: string }` */
  tsType: string;
  /** Zod schema expression as source text, e.g. `z.object({ email: z.string() })` */
  zodExpr: string;
  /** A concrete example value used for mock responses. */
  example: unknown;
  /** Top-level keys (used for light request-body validation in the mock). */
  requiredKeys?: string[];
}

// --- naming helpers ---------------------------------------------------------

/** "TICKET-001" -> "Ticket001" */
function pascal(id: string): string {
  return id
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase())
    .join("");
}

/** "Ticket001" -> "ticket001" */
function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}

/** Quote an object key only when it isn't a valid identifier. */
function quoteKey(k: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
}

// --- shape analysis ---------------------------------------------------------

/** Heuristic: does this object look like a JSON Schema rather than an example? */
function isJsonSchema(v: any): boolean {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  if (v.properties || Array.isArray(v.required) || Array.isArray(v.enum)) return true;
  const known = ["object", "array", "string", "number", "integer", "boolean", "null"];
  return typeof v.type === "string" && known.includes(v.type);
}

/** Infer a Shape from an example value by looking at its runtime types. */
function inferFromExample(value: unknown): Shape {
  if (value === null) return { tsType: "null", zodExpr: "z.null()", example: null };
  if (Array.isArray(value)) {
    if (value.length === 0)
      return { tsType: "unknown[]", zodExpr: "z.array(z.unknown())", example: [] };
    const el = inferFromExample(value[0]);
    return { tsType: `${el.tsType}[]`, zodExpr: `z.array(${el.zodExpr})`, example: [el.example] };
  }
  switch (typeof value) {
    case "string":
      return { tsType: "string", zodExpr: "z.string()", example: value };
    case "number":
      return { tsType: "number", zodExpr: "z.number()", example: value };
    case "boolean":
      return { tsType: "boolean", zodExpr: "z.boolean()", example: value };
    case "object": {
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj);
      if (!keys.length)
        return { tsType: "Record<string, never>", zodExpr: "z.object({})", example: {}, requiredKeys: [] };
      const parts = keys.map((k) => ({ k, s: inferFromExample(obj[k]) }));
      const tsType = `{ ${parts.map((p) => `${quoteKey(p.k)}: ${p.s.tsType}`).join("; ")} }`;
      const zodExpr = `z.object({ ${parts.map((p) => `${quoteKey(p.k)}: ${p.s.zodExpr}`).join(", ")} })`;
      const example = Object.fromEntries(parts.map((p) => [p.k, p.s.example]));
      return { tsType, zodExpr, example, requiredKeys: keys };
    }
    default:
      return { tsType: "unknown", zodExpr: "z.unknown()", example: null };
  }
}

/** Build a Shape from a JSON Schema fragment (common subset). */
function schemaToShape(schema: any): Shape {
  const fallback = (alt: unknown): unknown => schema.example ?? schema.default ?? alt;

  if (Array.isArray(schema.enum)) {
    const ts = schema.enum.map((v: unknown) => JSON.stringify(v)).join(" | ") || "unknown";
    const allStrings = schema.enum.every((v: unknown) => typeof v === "string");
    const zodExpr = allStrings
      ? `z.enum([${schema.enum.map((v: string) => JSON.stringify(v)).join(", ")}])`
      : `z.union([${schema.enum.map((v: unknown) => `z.literal(${JSON.stringify(v)})`).join(", ")}])`;
    return { tsType: ts, zodExpr, example: fallback(schema.enum[0]) };
  }

  switch (schema.type) {
    case "string":
      return { tsType: "string", zodExpr: "z.string()", example: fallback("string") };
    case "integer":
    case "number":
      return { tsType: "number", zodExpr: "z.number()", example: fallback(0) };
    case "boolean":
      return { tsType: "boolean", zodExpr: "z.boolean()", example: fallback(false) };
    case "null":
      return { tsType: "null", zodExpr: "z.null()", example: null };
    case "array": {
      const item = schema.items
        ? schemaToShape(schema.items)
        : { tsType: "unknown", zodExpr: "z.unknown()", example: null };
      return {
        tsType: `${item.tsType}[]`,
        zodExpr: `z.array(${item.zodExpr})`,
        example: fallback([item.example]),
      };
    }
    case "object":
    default: {
      const props: Record<string, any> = schema.properties || {};
      const required: string[] = Array.isArray(schema.required) ? schema.required : [];
      const keys = Object.keys(props);
      if (!keys.length)
        return {
          tsType: "Record<string, unknown>",
          zodExpr: "z.record(z.unknown())",
          example: fallback({}),
          requiredKeys: [],
        };
      const parts = keys.map((k) => ({ k, req: required.includes(k), s: schemaToShape(props[k]) }));
      const tsType = `{ ${parts
        .map((p) => `${quoteKey(p.k)}${p.req ? "" : "?"}: ${p.s.tsType}`)
        .join("; ")} }`;
      const zodExpr = `z.object({ ${parts
        .map((p) => `${quoteKey(p.k)}: ${p.req ? p.s.zodExpr : `${p.s.zodExpr}.optional()`}`)
        .join(", ")} })`;
      const example = fallback(Object.fromEntries(parts.map((p) => [p.k, p.s.example])));
      return { tsType, zodExpr, example, requiredKeys: required.length ? required : keys };
    }
  }
}

/** Analyze one part (request or response) of a contract. Returns null if absent. */
export function analyzePart(part: unknown): Shape | null {
  if (part === undefined || part === null) return null;
  return isJsonSchema(part) ? schemaToShape(part) : inferFromExample(part);
}

// --- TypeScript generation --------------------------------------------------

export function generateTypesFile(tickets: Ticket[]): string {
  const out: string[] = [
    "// AUTO-GENERATED from ticket contracts by ticket-mcp. Do not edit by hand.",
    "// Regenerate with the `generate_types` MCP tool.",
    "",
    'import { z } from "zod";',
    "",
  ];

  for (const t of tickets) {
    const c: any = t.contract;
    if (!c) continue;
    const base = pascal(t.id);
    const varBase = lowerFirst(base);

    out.push(`// ${t.id} — ${t.title}`);
    if (c.method || c.path) out.push(`// ${[c.method, c.path].filter(Boolean).join(" ")}`);

    const req = analyzePart(c.request);
    const res = analyzePart(c.response);

    if (req) {
      out.push(`export type ${base}Request = ${req.tsType};`);
      out.push(`export const ${varBase}RequestSchema = ${req.zodExpr};`);
    }
    if (res) {
      out.push(`export type ${base}Response = ${res.tsType};`);
      out.push(`export const ${varBase}ResponseSchema = ${res.zodExpr};`);
    }
    if (!req && !res) out.push("// (no request/response shape defined)");
    out.push("");
  }

  return out.join("\n");
}
