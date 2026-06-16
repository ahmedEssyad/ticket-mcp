// Verifies generate_types and generate_mock end-to-end:
//  - drives the MCP server over stdio to create a contract + generate both files
//  - compiles the generated TS with the project's tsc (proves it's valid TS)
//  - runs the generated mock server and hits it over real HTTP
// Run: node smoke-codegen.mjs
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";

const OUT = "./.smoke-cg";
const DB = `${OUT}/tickets.db`;
const TYPES = `${OUT}/contracts.generated.ts`;
const MOCK = `${OUT}/mock-server.mjs`;
rmSync(OUT, { recursive: true, force: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(label, cond, extra) {
  if (cond) console.log(`✅ ${label}`);
  else { failures++; console.log(`❌ ${label}`, extra ?? ""); }
}

// --- 1. drive MCP server over stdio ---------------------------------------
const mcp = spawn("node", ["dist/index.js"], {
  env: { ...process.env, TICKETS_DB_PATH: DB },
  stdio: ["pipe", "pipe", "inherit"],
});
let buf = "";
const pending = new Map();
mcp.stdout.on("data", (chunk) => {
  buf += chunk.toString();
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id != null && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  }
});
let nid = 1;
const rpc = (method, params) =>
  new Promise((resolve) => {
    const id = nid++;
    pending.set(id, resolve);
    mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
const call = async (name, args) => {
  const r = await rpc("tools/call", { name, arguments: args });
  const text = r.result?.content?.[0]?.text;
  return { isError: !!r.result?.isError, data: text ? JSON.parse(text) : undefined };
};

await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "cg", version: "0" } });
mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

// shape-as-example contract
await call("create_ticket", {
  title: "Create user", description: "POST create user", created_by: "backend",
  contract: {
    path: "/api/users", method: "POST",
    request: { body: { email: "user@example.com", name: "Ada" } },
    response: { id: "u_1", email: "user@example.com", active: true },
    statusCodes: [201, 400],
  },
});
// JSON-Schema contract with required/optional + enum
await call("create_ticket", {
  title: "Get user", description: "GET one user", created_by: "backend",
  contract: {
    path: "/api/users/:id", method: "GET",
    response: {
      type: "object",
      required: ["id", "role"],
      properties: {
        id: { type: "string" },
        role: { type: "string", enum: ["admin", "member"] },
        nickname: { type: "string" },
      },
    },
    statusCodes: [200, 404],
  },
});

const gt = await call("generate_types", { outFile: TYPES });
check("generate_types ran", !gt.isError && gt.data?.tickets?.length === 2, gt.data);
const gm = await call("generate_mock", { outFile: MOCK });
check("generate_mock ran", !gm.isError && gm.data?.routes?.length === 2, gm.data);

// --- validate_response against both contract styles ------------------------
// TICKET-001 is the example-shape contract: response { id, email, active }
const vGood = await call("validate_response", {
  id: "TICKET-001", response: { id: "u_9", email: "x@y.com", active: false }, status: 201,
});
check("validate: matching response + valid status -> valid", vGood.data?.valid === true, vGood.data);

const vMissing = await call("validate_response", {
  id: "TICKET-001", response: { id: "u_9", email: "x@y.com" },
});
check("validate: missing required field -> invalid", vMissing.data?.valid === false, vMissing.data);
check("validate: error names the missing field", (vMissing.data?.errors ?? []).some((e) => e.includes("active")), vMissing.data?.errors);

const vBadType = await call("validate_response", {
  id: "TICKET-001", response: { id: 9, email: "x@y.com", active: true },
});
check("validate: wrong field type -> invalid", vBadType.data?.valid === false && vBadType.data.errors.some((e) => /expected string/.test(e)), vBadType.data?.errors);

const vBadStatus = await call("validate_response", {
  id: "TICKET-001", response: { id: "u_9", email: "x@y.com", active: true }, status: 500,
});
check("validate: status not in statusCodes -> invalid", vBadStatus.data?.valid === false && vBadStatus.data.errors.some((e) => /status/.test(e)), vBadStatus.data?.errors);

// TICKET-002 is the JSON-Schema contract: required id, role enum [admin, member], optional nickname
const vEnumOk = await call("validate_response", { id: "TICKET-002", response: { id: "u_1", role: "admin" } });
check("validate (schema): required + valid enum -> valid", vEnumOk.data?.valid === true, vEnumOk.data);

const vEnumBad = await call("validate_response", { id: "TICKET-002", response: { id: "u_1", role: "ghost" } });
check("validate (schema): bad enum value -> invalid", vEnumBad.data?.valid === false && vEnumBad.data.errors.some((e) => /one of/.test(e)), vEnumBad.data?.errors);

const vOptional = await call("validate_response", { id: "TICKET-002", response: { id: "u_1", role: "member", nickname: "ace" } });
check("validate (schema): optional field present is fine", vOptional.data?.valid === true, vOptional.data);

mcp.kill();

// --- 2. compile generated TS with tsc -------------------------------------
const tsc = spawn(
  "npx",
  ["tsc", "--noEmit", "--strict", "--module", "nodenext", "--moduleResolution", "nodenext", "--skipLibCheck", TYPES],
  { stdio: ["ignore", "pipe", "pipe"] }
);
let tscOut = "";
tsc.stdout.on("data", (d) => (tscOut += d));
tsc.stderr.on("data", (d) => (tscOut += d));
const tscCode = await new Promise((r) => tsc.on("close", r));
check("generated TypeScript compiles with tsc", tscCode === 0, tscOut.trim());

// --- 3. run the generated mock server and hit it over HTTP ----------------
const PORT = 3987;
const mock = spawn("node", [MOCK], { env: { ...process.env, PORT: String(PORT) }, stdio: ["ignore", "ignore", "inherit"] });
const base = `http://localhost:${PORT}`;
// wait for listen
let up = false;
for (let i = 0; i < 40 && !up; i++) {
  try { await fetch(base + "/__ping"); up = true; } catch { await sleep(50); }
}
check("mock server is listening", up);

if (up) {
  // valid POST -> 201 with response shape
  const okRes = await fetch(base + "/api/users", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "a@b.com", name: "Ada" }),
  });
  const okBody = await okRes.json();
  check("POST /api/users valid -> 201", okRes.status === 201, okRes.status);
  check("POST response has contract shape", "id" in okBody && "email" in okBody && "active" in okBody, okBody);

  // invalid POST (missing required) -> 400
  const badRes = await fetch(base + "/api/users", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}),
  });
  const badBody = await badRes.json();
  check("POST /api/users missing fields -> 400", badRes.status === 400, badRes.status);
  check("400 lists missing fields", Array.isArray(badBody.fields) && badBody.fields.includes("email"), badBody);

  // param route GET -> 200, enum value present
  const getRes = await fetch(base + "/api/users/u_42");
  const getBody = await getRes.json();
  check("GET /api/users/:id matches param route -> 200", getRes.status === 200, getRes.status);
  check("param route returns enum-typed field", ["admin", "member"].includes(getBody.role), getBody);

  // unknown route -> 404
  const nf = await fetch(base + "/nope");
  check("unknown route -> 404", nf.status === 404, nf.status);
}
mock.kill();

rmSync(OUT, { recursive: true, force: true });
console.log(failures === 0 ? "\n🎉 CODEGEN CHECKS PASSED" : `\n💥 ${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
