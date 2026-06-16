#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { STATUSES, TicketStore } from "./db.js";
import { generateMockFile, generateTypesFile, validateAgainstContract } from "./contract.js";

/**
 * Local MCP "ticket bridge" server.
 *
 * Two separate Claude Code sessions (e.g. one on a backend, one on a frontend)
 * connect to this server over stdio and share implementation tickets through a
 * single SQLite file. The backend writes tickets describing API contracts; the
 * frontend reads them, implements against them, and leaves notes back.
 */

const store = new TicketStore();

const server = new McpServer({
  name: "ticket-mcp",
  version: "1.0.0",
});

// --- shared input fragments -------------------------------------------------

const statusEnum = z.enum(STATUSES);

/**
 * The optional contract blob. Structured for the common API-contract case but
 * passthrough so the backend can attach extra fields without rejection.
 */
const contractSchema = z
  .object({
    path: z.string().describe("Endpoint path, e.g. /api/users/:id").optional(),
    method: z
      .enum(["GET", "POST", "PUT", "PATCH", "DELETE"])
      .describe("HTTP method")
      .optional(),
    request: z.unknown().describe("Request shape (body/query/params)").optional(),
    response: z.unknown().describe("Response shape").optional(),
    statusCodes: z
      .array(z.number().int())
      .describe("Expected HTTP status codes, e.g. [200, 404]")
      .optional(),
  })
  .passthrough();

/** Wrap a handler result object as MCP text content. */
function ok(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

/** Return a graceful, non-throwing error result with a clear message. */
function fail(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify({ error: message }, null, 2) }],
  };
}

// --- tools ------------------------------------------------------------------

server.registerTool(
  "create_ticket",
  {
    title: "Create ticket",
    description:
      "Create a new ticket describing an API contract or piece of work. Returns the new ticket including its auto-generated id (e.g. TICKET-001).",
    inputSchema: {
      title: z.string().min(1).describe("Short summary of the ticket"),
      description: z.string().min(1).describe("Free-text full spec"),
      contract: contractSchema
        .optional()
        .describe("Optional API contract: path, method, request/response shapes, status codes"),
      created_by: z
        .string()
        .min(1)
        .describe('Label for who created it, e.g. "backend"'),
    },
  },
  async (args) => {
    try {
      const ticket = store.create({
        title: args.title,
        description: args.description,
        contract: args.contract ?? null,
        created_by: args.created_by,
      });
      return ok(ticket);
    } catch (err) {
      return fail(`Failed to create ticket: ${(err as Error).message}`);
    }
  }
);

server.registerTool(
  "list_tickets",
  {
    title: "List tickets",
    description:
      "List ticket summaries (id, title, status, created_by, created_at), optionally filtered by status. Does not include descriptions or contracts — use get_ticket for full detail.",
    inputSchema: {
      status: statusEnum
        .optional()
        .describe("Optional filter: pending | in_progress | done | blocked"),
    },
  },
  async (args) => {
    try {
      const tickets = store.list(args.status);
      return ok({ count: tickets.length, tickets });
    } catch (err) {
      return fail(`Failed to list tickets: ${(err as Error).message}`);
    }
  }
);

server.registerTool(
  "get_ticket",
  {
    title: "Get ticket",
    description:
      "Get a single ticket in full, including the parsed contract and the notes log.",
    inputSchema: {
      id: z.string().min(1).describe("Ticket id, e.g. TICKET-001"),
    },
  },
  async (args) => {
    try {
      const ticket = store.get(args.id);
      if (!ticket) return fail(`Ticket ${args.id} not found`);
      return ok(ticket);
    } catch (err) {
      return fail(`Failed to get ticket: ${(err as Error).message}`);
    }
  }
);

server.registerTool(
  "update_ticket_status",
  {
    title: "Update ticket status",
    description:
      "Update a ticket's status (pending | in_progress | done | blocked) and bump its updated_at timestamp.",
    inputSchema: {
      id: z.string().min(1).describe("Ticket id, e.g. TICKET-001"),
      status: statusEnum.describe("New status"),
    },
  },
  async (args) => {
    try {
      const ticket = store.updateStatus(args.id, args.status);
      if (!ticket) return fail(`Ticket ${args.id} not found`);
      return ok(ticket);
    } catch (err) {
      return fail(`Failed to update status: ${(err as Error).message}`);
    }
  }
);

server.registerTool(
  "add_note",
  {
    title: "Add note",
    description:
      "Append a timestamped note to a ticket without overwriting existing notes. Use this to ask questions or flag issues back to the ticket's author.",
    inputSchema: {
      id: z.string().min(1).describe("Ticket id, e.g. TICKET-001"),
      note: z.string().min(1).describe("The note text to append"),
    },
  },
  async (args) => {
    try {
      const ticket = store.addNote(args.id, args.note);
      if (!ticket) return fail(`Ticket ${args.id} not found`);
      return ok(ticket);
    } catch (err) {
      return fail(`Failed to add note: ${(err as Error).message}`);
    }
  }
);

server.registerTool(
  "delete_ticket",
  {
    title: "Delete ticket",
    description: "Permanently delete a ticket by id.",
    inputSchema: {
      id: z.string().min(1).describe("Ticket id, e.g. TICKET-001"),
    },
  },
  async (args) => {
    try {
      const removed = store.delete(args.id);
      if (!removed) return fail(`Ticket ${args.id} not found`);
      return ok({ deleted: true, id: args.id });
    } catch (err) {
      return fail(`Failed to delete ticket: ${(err as Error).message}`);
    }
  }
);

server.registerTool(
  "generate_types",
  {
    title: "Generate TypeScript types",
    description:
      "Generate shared TypeScript types + matching Zod schemas from ticket contracts and write them to a file. Both sessions import the same file, so a contract change breaks compilation on whichever side is now wrong instead of failing silently at runtime. Pass an id for one ticket, or omit it for all tickets that have a contract.",
    inputSchema: {
      id: z.string().min(1).optional().describe("Optional: generate for a single ticket id"),
      outFile: z
        .string()
        .min(1)
        .optional()
        .describe("Output path (default ./contracts.generated.ts)"),
    },
  },
  async (args) => {
    try {
      let tickets;
      if (args.id) {
        const t = store.get(args.id);
        if (!t) return fail(`Ticket ${args.id} not found`);
        if (t.contract == null)
          return fail(`Ticket ${args.id} has no contract to generate types from`);
        tickets = [t];
      } else {
        tickets = store.allFull().filter((t) => t.contract != null);
        if (tickets.length === 0) return fail("No tickets with contracts found");
      }
      const code = generateTypesFile(tickets);
      const outFile = resolve(args.outFile ?? "./contracts.generated.ts");
      mkdirSync(dirname(outFile), { recursive: true });
      writeFileSync(outFile, code, "utf8");
      return ok({
        file: outFile,
        tickets: tickets.map((t) => t.id),
        bytes: Buffer.byteLength(code),
        preview: code.split("\n").slice(0, 30).join("\n"),
      });
    } catch (err) {
      return fail(`Failed to generate types: ${(err as Error).message}`);
    }
  }
);

server.registerTool(
  "generate_mock",
  {
    title: "Generate mock server",
    description:
      "Generate a runnable, dependency-free HTTP mock server (a .mjs file) from all ticket contracts that define a path. The frontend session can run it (`node mock-server.mjs`) and develop against live, correctly-shaped endpoints before the backend exists. Routes return example responses; POST/PUT/PATCH routes reject bodies missing required fields with a 400.",
    inputSchema: {
      outFile: z
        .string()
        .min(1)
        .optional()
        .describe("Output path (default ./mock-server.mjs)"),
    },
  },
  async (args) => {
    try {
      const tickets = store.allFull().filter((t) => t.contract != null);
      const { code, routes } = generateMockFile(tickets);
      if (routes.length === 0)
        return fail("No tickets with a contract path found — nothing to mock");
      const outFile = resolve(args.outFile ?? "./mock-server.mjs");
      mkdirSync(dirname(outFile), { recursive: true });
      writeFileSync(outFile, code, "utf8");
      return ok({
        file: outFile,
        run: `node ${args.outFile ?? "mock-server.mjs"}  (override port with PORT=4000)`,
        routes,
      });
    } catch (err) {
      return fail(`Failed to generate mock: ${(err as Error).message}`);
    }
  }
);

server.registerTool(
  "validate_response",
  {
    title: "Validate against contract",
    description:
      "Check a real payload against a ticket's contract so 'done' can mean 'verified against the spec', not just self-reported. Validates the given payload against the contract's response (default) or request shape, and optionally checks an HTTP status code against the contract's statusCodes. Returns { valid, errors } — valid:false with a list of mismatches is a normal result, not a tool error.",
    inputSchema: {
      id: z.string().min(1).describe("Ticket id, e.g. TICKET-001"),
      response: z
        .unknown()
        .describe("The actual payload to validate (the response body, or request body if part=request)"),
      part: z
        .enum(["request", "response"])
        .optional()
        .describe("Which contract shape to validate against (default: response)"),
      status: z
        .number()
        .int()
        .optional()
        .describe("Optional HTTP status code to check against the contract's statusCodes"),
    },
  },
  async (args) => {
    try {
      const ticket = store.get(args.id);
      if (!ticket) return fail(`Ticket ${args.id} not found`);
      const contract = ticket.contract as Record<string, unknown> | null;
      if (contract == null) return fail(`Ticket ${args.id} has no contract to validate against`);

      const part = args.part ?? "response";
      const shape = contract[part];
      const errors: string[] = [];

      if (shape == null && args.status == null) {
        return fail(`Ticket ${args.id} contract has no ${part} shape to validate against`);
      }
      if (shape != null) {
        const result = validateAgainstContract(shape, args.response);
        errors.push(...result.errors);
      }
      if (args.status != null) {
        const codes = contract.statusCodes;
        if (Array.isArray(codes) && !codes.includes(args.status)) {
          errors.push(
            `status: ${args.status} is not one of the contract's statusCodes ${JSON.stringify(codes)}`
          );
        }
      }

      return ok({ ticket: args.id, part, valid: errors.length === 0, errors });
    } catch (err) {
      return fail(`Failed to validate: ${(err as Error).message}`);
    }
  }
);

// --- startup ----------------------------------------------------------------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // IMPORTANT: log only to stderr. stdout is the MCP JSON-RPC channel.
  console.error(`[ticket-mcp] ready — db: ${store.dbPath}`);
}

main().catch((err) => {
  console.error("[ticket-mcp] fatal:", err);
  process.exit(1);
});
