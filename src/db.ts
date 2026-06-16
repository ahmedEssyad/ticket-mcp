import Database from "better-sqlite3";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

/**
 * The four valid ticket statuses. Kept here so both the DB CHECK constraint
 * and the Zod input schemas in index.ts share one source of truth.
 */
export const STATUSES = ["pending", "in_progress", "done", "blocked"] as const;
export type Status = (typeof STATUSES)[number];

/** Shape of a row exactly as stored in SQLite (contract is a JSON string or null). */
interface TicketRow {
  id: string;
  seq: number;
  title: string;
  description: string;
  contract: string | null;
  status: Status;
  created_by: string;
  created_at: string;
  updated_at: string;
  notes: string;
}

/** A fully-hydrated ticket returned to callers (contract parsed back to an object). */
export interface Ticket {
  id: string;
  title: string;
  description: string;
  contract: unknown | null;
  status: Status;
  created_by: string;
  created_at: string;
  updated_at: string;
  notes: string;
}

/** Summary projection used by list_tickets — no description/contract/notes. */
export interface TicketSummary {
  id: string;
  title: string;
  status: Status;
  created_by: string;
  created_at: string;
}

/**
 * Resolve the database path. Defaults to ./.claude-tickets/tickets.db relative
 * to the current working directory, overridable via TICKETS_DB_PATH.
 */
export function resolveDbPath(): string {
  const fromEnv = process.env.TICKETS_DB_PATH?.trim();
  return fromEnv && fromEnv.length > 0
    ? resolve(fromEnv)
    : resolve("./.claude-tickets/tickets.db");
}

/** Convert a raw DB row into a hydrated Ticket (parsing the JSON contract). */
function rowToTicket(row: TicketRow): Ticket {
  let contract: unknown | null = null;
  if (row.contract != null) {
    try {
      contract = JSON.parse(row.contract);
    } catch {
      // Should never happen since we always store valid JSON, but be defensive
      // rather than throw and crash a tool call.
      contract = row.contract;
    }
  }
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    contract,
    status: row.status,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    notes: row.notes,
  };
}

/**
 * The data-access layer. Opens a single connection, initialises the schema on
 * first run, and exposes prepared statements wrapped in small typed methods.
 * better-sqlite3 is synchronous, so transactions are straightforward.
 */
export class TicketStore {
  readonly dbPath: string;
  private readonly db: Database.Database;

  private readonly stmtInsert: Database.Statement;
  private readonly stmtSetId: Database.Statement;
  private readonly stmtGetById: Database.Statement;
  private readonly stmtListAll: Database.Statement;
  private readonly stmtListByStatus: Database.Statement;
  private readonly stmtListAllFull: Database.Statement;
  private readonly stmtUpdateStatus: Database.Statement;
  private readonly stmtAppendNote: Database.Statement;
  private readonly stmtDelete: Database.Statement;

  constructor(dbPath: string = resolveDbPath()) {
    this.dbPath = dbPath;

    // Ensure the parent directory exists before opening the file.
    const dir = dirname(dbPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }

    this.db = new Database(dbPath);
    // WAL allows the other Claude Code session to read concurrently while one writes.
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");

    this.initSchema();

    this.stmtInsert = this.db.prepare(
      `INSERT INTO tickets
         (title, description, contract, status, created_by, created_at, updated_at, notes)
       VALUES
         (@title, @description, @contract, @status, @created_by, @created_at, @updated_at, @notes)`
    );
    this.stmtSetId = this.db.prepare(`UPDATE tickets SET id = @id WHERE seq = @seq`);
    this.stmtGetById = this.db.prepare(`SELECT * FROM tickets WHERE id = ?`);
    this.stmtListAll = this.db.prepare(
      `SELECT id, title, status, created_by, created_at FROM tickets ORDER BY seq ASC`
    );
    this.stmtListByStatus = this.db.prepare(
      `SELECT id, title, status, created_by, created_at FROM tickets WHERE status = ? ORDER BY seq ASC`
    );
    this.stmtListAllFull = this.db.prepare(`SELECT * FROM tickets ORDER BY seq ASC`);
    this.stmtUpdateStatus = this.db.prepare(
      `UPDATE tickets SET status = @status, updated_at = @updated_at WHERE id = @id`
    );
    this.stmtAppendNote = this.db.prepare(
      `UPDATE tickets SET notes = @notes, updated_at = @updated_at WHERE id = @id`
    );
    this.stmtDelete = this.db.prepare(`DELETE FROM tickets WHERE id = ?`);
  }

  private initSchema(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS tickets (
         seq         INTEGER PRIMARY KEY AUTOINCREMENT,
         id          TEXT UNIQUE,
         title       TEXT NOT NULL,
         description TEXT NOT NULL,
         contract    TEXT,
         status      TEXT NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'in_progress', 'done', 'blocked')),
         created_by  TEXT NOT NULL,
         created_at  TEXT NOT NULL,
         updated_at  TEXT NOT NULL,
         notes       TEXT NOT NULL DEFAULT ''
       );`
    );
  }

  /**
   * Insert a new ticket and assign it a human-readable incrementing id
   * (TICKET-001, TICKET-002, ...). Runs in a transaction so the seq we read
   * back is the one we just inserted, with no race against a concurrent writer.
   */
  create(input: {
    title: string;
    description: string;
    contract: unknown | null;
    created_by: string;
  }): Ticket {
    const now = new Date().toISOString();
    const contractJson = input.contract == null ? null : JSON.stringify(input.contract);

    const tx = this.db.transaction(() => {
      const info = this.stmtInsert.run({
        title: input.title,
        description: input.description,
        contract: contractJson,
        status: "pending",
        created_by: input.created_by,
        created_at: now,
        updated_at: now,
        notes: "",
      });
      const seq = Number(info.lastInsertRowid);
      const id = `TICKET-${String(seq).padStart(3, "0")}`;
      this.stmtSetId.run({ id, seq });
      return id;
    });

    const id = tx();
    // Guaranteed to exist — we just created it.
    return this.get(id)!;
  }

  /** Fetch a full ticket by id, or null if it does not exist. */
  get(id: string): Ticket | null {
    const row = this.stmtGetById.get(id) as TicketRow | undefined;
    return row ? rowToTicket(row) : null;
  }

  /** List summaries, optionally filtered by status. */
  list(status?: Status): TicketSummary[] {
    const rows = status
      ? (this.stmtListByStatus.all(status) as TicketSummary[])
      : (this.stmtListAll.all() as TicketSummary[]);
    return rows;
  }

  /** Fetch all tickets in full (used by the code generators). */
  allFull(): Ticket[] {
    const rows = this.stmtListAllFull.all() as TicketRow[];
    return rows.map(rowToTicket);
  }

  /** Update status + updated_at. Returns the updated ticket, or null if not found. */
  updateStatus(id: string, status: Status): Ticket | null {
    const now = new Date().toISOString();
    const info = this.stmtUpdateStatus.run({ id, status, updated_at: now });
    if (info.changes === 0) return null;
    return this.get(id);
  }

  /**
   * Append a timestamped line to the ticket's notes log. Returns the updated
   * ticket, or null if not found.
   */
  addNote(id: string, note: string): Ticket | null {
    const existing = this.get(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const line = `[${now}] ${note}`;
    const nextNotes = existing.notes.length > 0 ? `${existing.notes}\n${line}` : line;
    this.stmtAppendNote.run({ id, notes: nextNotes, updated_at: now });
    return this.get(id);
  }

  /** Delete a ticket. Returns true if a row was removed. */
  delete(id: string): boolean {
    const info = this.stmtDelete.run(id);
    return info.changes > 0;
  }

  close(): void {
    this.db.close();
  }
}
