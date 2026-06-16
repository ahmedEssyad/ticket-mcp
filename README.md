# ticket-mcp

A local [MCP](https://modelcontextprotocol.io) server that lets **two separate Claude Code
sessions** share implementation tickets through one SQLite file.

The intended workflow: a **backend** session creates tickets describing API contracts; a
**frontend** session lists/reads them, implements against them, and leaves notes or questions
back. Both sessions run this same server as a local stdio subprocess and point it at the **same
database file**, so state is shared and survives restarts.

## Tools

| Tool | Input | Returns |
|---|---|---|
| `create_ticket` | `title`, `description`, `created_by`, optional `contract` | the new ticket incl. its id (`TICKET-001`, ...) |
| `list_tickets` | optional `status` filter | summaries only: `id, title, status, created_by, created_at` |
| `get_ticket` | `id` | the full ticket incl. parsed `contract` and `notes` |
| `update_ticket_status` | `id`, `status` | the updated ticket |
| `add_note` | `id`, `note` | the ticket with the note appended (timestamped, never overwrites) |
| `delete_ticket` | `id` | confirmation |

`status` is one of `pending`, `in_progress`, `done`, `blocked`. The optional `contract` is a JSON
object — `path`, `method`, `request`, `response`, `statusCodes` — plus any extra fields you want.

## Build

```bash
npm install
npm run build      # compiles src/ -> dist/
```

This produces `dist/index.js`, the executable server entry point.

## Database location

The server persists to SQLite. The path is chosen as:

1. `TICKETS_DB_PATH` environment variable, if set (resolved to an absolute path); otherwise
2. `./.claude-tickets/tickets.db`, relative to the process working directory.

The schema is created automatically on first run. The connection uses WAL mode so one session can
read while the other writes.

> **For two sessions in two different repos, you must set an absolute `TICKETS_DB_PATH` that is
> identical in both configs.** The default relative path only points at the same file if both
> sessions happen to launch from the same directory.

## Register in Claude Code (both sessions)

Pick one shared, absolute database path — for example `/Users/admin/dev/shared/.claude-tickets/tickets.db`
(the directory is created automatically). Register the **same** server with the **same**
`TICKETS_DB_PATH` in both repos.

### Option A — CLI

Run once inside the **backend** repo and once inside the **frontend** repo:

```bash
claude mcp add tickets \
  --env TICKETS_DB_PATH=/Users/admin/dev/shared/.claude-tickets/tickets.db \
  -- node /Users/admin/dev/ticket/dist/index.js
```

### Option B — JSON config

Add this to each repo's `.mcp.json` (project scope) or to `~/.claude.json` (user scope). The
`tickets` block must be **byte-for-byte identical** in both — same command, same `TICKETS_DB_PATH`:

```json
{
  "mcpServers": {
    "tickets": {
      "command": "node",
      "args": ["/Users/admin/dev/ticket/dist/index.js"],
      "env": {
        "TICKETS_DB_PATH": "/Users/admin/dev/shared/.claude-tickets/tickets.db"
      }
    }
  }
}
```

After registering, the tools appear as `mcp__tickets__create_ticket`, `mcp__tickets__list_tickets`,
etc. Run `claude mcp list` to confirm the server is connected.

## Example walkthrough

**1. Backend creates a ticket** (in the backend session):

```
create_ticket
  title:       "Create user endpoint"
  description: "POST endpoint to create a user. Email must be unique."
  created_by:  "backend"
  contract:    {
                 "path": "/api/users",
                 "method": "POST",
                 "request":  { "body": { "email": "string", "name": "string" } },
                 "response": { "id": "string", "email": "string", "name": "string" },
                 "statusCodes": [201, 400, 409]
               }
```

Returns:

```json
{
  "id": "TICKET-001",
  "title": "Create user endpoint",
  "status": "pending",
  "created_by": "backend",
  "contract": { "path": "/api/users", "method": "POST", "...": "..." },
  "created_at": "2026-06-16T12:00:00.000Z",
  "updated_at": "2026-06-16T12:00:00.000Z",
  "notes": ""
}
```

**2. Frontend lists and reads it** (in the frontend session):

```
list_tickets  status: "pending"
```
```json
{ "count": 1, "tickets": [
  { "id": "TICKET-001", "title": "Create user endpoint", "status": "pending",
    "created_by": "backend", "created_at": "2026-06-16T12:00:00.000Z" } ] }
```
```
get_ticket  id: "TICKET-001"
```
Returns the full ticket including the `contract` object and `notes`.

**3. Frontend asks a question back to the backend:**

```
add_note  id: "TICKET-001"  note: "Which header carries the auth token — Authorization: Bearer?"
```

The note is appended as a timestamped line; the backend sees it on its next `get_ticket`.

**4. Frontend marks progress, then completion:**

```
update_ticket_status  id: "TICKET-001"  status: "in_progress"
... implements ...
update_ticket_status  id: "TICKET-001"  status: "done"
```

## Notes on design

- **IDs** are human-readable and incrementing (`TICKET-001`, `TICKET-002`, ...) so they're easy to
  reference verbally across sessions. They're assigned in a transaction to stay race-safe.
- **Errors are graceful**: a missing ticket or invalid id returns a clear `isError` message
  (e.g. `"Ticket TICKET-999 not found"`) rather than crashing the connection. Invalid status
  values are rejected by input validation before the handler runs.
- **stdout is sacred**: it carries only MCP JSON-RPC traffic. The single startup line
  (`[ticket-mcp] ready — db: <path>`) and all diagnostics go to **stderr**.
- A single SQLite connection with prepared statements is reused for the life of the process.
