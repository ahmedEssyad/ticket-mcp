// Drives the built server over real stdio JSON-RPC. Not part of the package —
// just a verification harness. Run: node smoke-test.mjs
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";

const DB = "./.smoke/tickets.db";
rmSync("./.smoke", { recursive: true, force: true });

const child = spawn("node", ["dist/index.js"], {
  env: { ...process.env, TICKETS_DB_PATH: DB },
  stdio: ["pipe", "pipe", "inherit"], // stderr inherited so we SEE the startup log separately
});

let buf = "";
const pending = new Map();
child.stdout.on("data", (chunk) => {
  buf += chunk.toString();
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    // Anything on stdout MUST be valid JSON-RPC — assert that.
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      console.error("❌ NON-JSON ON STDOUT:", JSON.stringify(line));
      process.exit(1);
    }
    if (msg.id != null && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});

let nextId = 1;
function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

function parseResult(resp) {
  const text = resp.result?.content?.[0]?.text;
  return { isError: !!resp.result?.isError, data: text ? JSON.parse(text) : undefined };
}

let failures = 0;
function check(label, cond, extra) {
  if (cond) {
    console.log(`✅ ${label}`);
  } else {
    failures++;
    console.log(`❌ ${label}`, extra ?? "");
  }
}

const init = await rpc("initialize", {
  protocolVersion: "2024-11-05",
  capabilities: {},
  clientInfo: { name: "smoke", version: "0" },
});
check("initialize", init.result?.serverInfo?.name === "ticket-mcp", init.result);
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

const tools = await rpc("tools/list", {});
const names = (tools.result?.tools ?? []).map((t) => t.name).sort();
check(
  "tools/list returns 9 expected tools",
  JSON.stringify(names) ===
    JSON.stringify(
      [
        "add_note",
        "create_ticket",
        "delete_ticket",
        "generate_mock",
        "generate_types",
        "get_ticket",
        "list_tickets",
        "update_ticket_status",
        "validate_response",
      ].sort()
    ),
  names
);

// create_ticket -> TICKET-001 with round-trippable contract
const created = parseResult(
  await rpc("tools/call", {
    name: "create_ticket",
    arguments: {
      title: "Create user endpoint",
      description: "POST endpoint to create a user.",
      created_by: "backend",
      contract: {
        path: "/api/users",
        method: "POST",
        request: { body: { email: "string", name: "string" } },
        response: { id: "string", email: "string" },
        statusCodes: [201, 400],
      },
    },
  })
);
check("create_ticket returns TICKET-001", created.data?.id === "TICKET-001", created.data);
check("create starts as pending", created.data?.status === "pending");

// second ticket -> TICKET-002 (incrementing)
const created2 = parseResult(
  await rpc("tools/call", {
    name: "create_ticket",
    arguments: { title: "List users", description: "GET list.", created_by: "backend" },
  })
);
check("second ticket increments to TICKET-002", created2.data?.id === "TICKET-002", created2.data);

// list_tickets (filter pending) -> summary shape only
const listed = parseResult(await rpc("tools/call", { name: "list_tickets", arguments: { status: "pending" } }));
check("list_tickets count = 2", listed.data?.count === 2, listed.data);
const summary = listed.data?.tickets?.[0] ?? {};
check(
  "list summary has only summary fields",
  JSON.stringify(Object.keys(summary).sort()) ===
    JSON.stringify(["created_at", "created_by", "id", "status", "title"]),
  Object.keys(summary)
);
check("list summary omits description/contract", summary.description === undefined && summary.contract === undefined);

// get_ticket -> contract round-trips as a parsed object
const got = parseResult(await rpc("tools/call", { name: "get_ticket", arguments: { id: "TICKET-001" } }));
check("get_ticket contract round-trips", got.data?.contract?.method === "POST" && got.data?.contract?.path === "/api/users", got.data?.contract);

// add_note -> timestamped append, no overwrite
await rpc("tools/call", { name: "add_note", arguments: { id: "TICKET-001", note: "Which auth header?" } });
const noted = parseResult(await rpc("tools/call", { name: "add_note", arguments: { id: "TICKET-001", note: "Is email unique?" } }));
const noteLines = (noted.data?.notes ?? "").split("\n").filter(Boolean);
check("add_note appends both notes", noteLines.length === 2, noteLines);
check("notes are timestamped", /^\[\d{4}-\d{2}-\d{2}T.*\] Which auth header\?$/.test(noteLines[0]), noteLines[0]);

// update_ticket_status -> in_progress then done, updated_at changes
const inprog = parseResult(await rpc("tools/call", { name: "update_ticket_status", arguments: { id: "TICKET-001", status: "in_progress" } }));
check("status -> in_progress", inprog.data?.status === "in_progress");
const done = parseResult(await rpc("tools/call", { name: "update_ticket_status", arguments: { id: "TICKET-001", status: "done" } }));
check("status -> done", done.data?.status === "done");
check("updated_at differs from created_at after edits", done.data?.updated_at !== done.data?.created_at);

// error path: unknown id -> graceful isError, not a thrown crash
const missing = parseResult(await rpc("tools/call", { name: "get_ticket", arguments: { id: "TICKET-999" } }));
check("get_ticket unknown id -> isError", missing.isError === true && /not found/.test(missing.data?.error ?? ""), missing.data);

// error path: invalid status enum -> rejected by zod validation (resp-level error)
const badStatus = await rpc("tools/call", { name: "update_ticket_status", arguments: { id: "TICKET-001", status: "nope" } });
const badRejected = badStatus.result?.isError === true || badStatus.error != null;
check("invalid status enum is rejected", badRejected, badStatus);

// delete_ticket -> removes; second delete -> isError
const del = parseResult(await rpc("tools/call", { name: "delete_ticket", arguments: { id: "TICKET-002" } }));
check("delete_ticket removes TICKET-002", del.data?.deleted === true);
const delAgain = parseResult(await rpc("tools/call", { name: "delete_ticket", arguments: { id: "TICKET-002" } }));
check("re-delete -> isError", delAgain.isError === true);

child.kill();
console.log(failures === 0 ? "\n🎉 ALL CHECKS PASSED" : `\n💥 ${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
