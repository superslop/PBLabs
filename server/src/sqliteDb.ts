// SQLite backend for local/offline hosting (PB_DB=sqlite).
//
// The rest of the server speaks the small subset of the node-postgres API used
// by db.ts: pool.query(sql, params), pool.connect() for one explicit
// transaction, pool.end(), and pool.on("error"). This adapter keeps that
// interface and translates the PostgreSQL dialect used by the existing query
// sites to SQLite, so PostgreSQL remains the default multi-process backend
// while a single local process can run from one pb.sqlite file.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export interface DbQueryResult {
  // The existing call sites treat rows as untyped records, exactly as they do
  // with node-postgres' default QueryResult<any>.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  rows: any[];
  rowCount: number;
}

export interface DbClient {
  query(sql: string, params?: unknown[]): Promise<DbQueryResult>;
  release(): void;
}

export interface DbPool {
  query(sql: string, params?: unknown[]): Promise<DbQueryResult>;
  connect(): Promise<DbClient>;
  end(): Promise<void>;
  on(event: "error", listener: (error: Error) => void): DbPool;
}

export interface SqlitePoolOptions {
  schemaPath?: string;
  seedPath?: string;
}

const BOOLEAN_COLUMNS = new Set([
  "active", "battlepass_premium", "coupon_visible", "enabled",
  "enabled_for_free", "enabled_for_premium", "evento1", "evento2", "evento3",
  "ic", "is_both", "is_featured", "is_mobile", "is_special", "item_visible",
  "latam", "ligacuchillera", "macro_notify", "online", "period", "premium",
  "priority", "removed", "repairable", "torneo", "visible",
  // "state" is deliberately absent: system_servers.state is boolean, but
  // player_friends.state and player_messages.state are integers. Callers of
  // the server row already coerce it with !!.
]);

const DATE_COLUMNS = new Set([
  "access_time", "acquired_at", "added_at", "ban_date", "banned_at",
  "claimed_at", "created_at", "detected_at", "end_date", "expire_date",
  "expires_at", "news_date", "quickslide_date", "start_date", "token_expires",
  "updated_at",
]);

const JSON_COLUMNS = new Set(["extra", "last_errors"]);
const DATE_TEXT = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)?$/;

function defaultSqliteFile(name: string): string {
  return fileURLToPath(new URL(`../../db/sqlite/${name}`, import.meta.url));
}

function formatDate(value: Date): string {
  return value.toISOString().replace("T", " ").replace("Z", "");
}

function parseDate(value: string): Date {
  const normalized = value.includes("T") ? value : value.replace(" ", "T");
  return new Date(normalized.endsWith("Z") ? normalized : `${normalized}Z`);
}

function bindValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return formatDate(value);
  if (value instanceof Uint8Array && !Buffer.isBuffer(value)) return Buffer.from(value);
  if (typeof value === "bigint") {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value;
  }
  if (value !== null && typeof value === "object" && !Buffer.isBuffer(value) && !Array.isArray(value)) {
    return JSON.stringify(value);
  }
  return value;
}

function translateSql(sql: string, params: unknown[]): { sql: string; params: unknown[] } {
  let translated = sql;

  translated = translated.replace(
    /make_interval\s*\(\s*days\s*=>\s*\$(\d+)\s*\)/gi,
    "datetime('now', '-' || $$$1 || ' days')",
  );
  translated = translated.replace(
    /now\(\)\s*-\s*interval\s+'(\d+)\s+(second|minute|hour|day|week|month|year)s?'/gi,
    (_match, amount: string, unit: string) => `datetime('now', '-${amount} ${unit}s')`,
  );
  translated = translated.replace(
    /string_agg\s*\(\s*DISTINCT\s+([A-Za-z_][A-Za-z0-9_.]*)\s*,\s*'[^']*'\s+ORDER\s+BY\s+[A-Za-z_][A-Za-z0-9_.]*\s*\)/gi,
    "group_concat(DISTINCT $1)",
  );
  translated = translated.replace(/\bnow\(\)/gi, "CURRENT_TIMESTAMP");
  translated = translated.replace(
    /::(?:double\s+precision|timestamp\s+(?:with|without)\s+time\s+zone|bit\s+varying|[A-Za-z]+)(?:\[\])?/gi,
    "",
  );
  translated = translated.replace(/=\s*'True'/g, "= 1").replace(/=\s*'False'/g, "= 0");
  translated = translated.replace(/\btimestamptz\b/gi, "TEXT");
  translated = translated.replace(/\bvarchar\s*\(\d+\)/gi, "TEXT");

  const bound: unknown[] = [];
  translated = translated.replace(
    /=\s*ANY\(\$(\d+)\)|\$(\d+)/gi,
    (_match, anyIndex: string | undefined, index: string | undefined) => {
      if (anyIndex !== undefined) {
        const value = params[Number(anyIndex) - 1];
        const values = Array.isArray(value) ? value : [value];
        if (values.length === 0) return "IN (NULL)";
        for (const item of values) bound.push(bindValue(item));
        return `IN (${values.map(() => "?").join(", ")})`;
      }
      bound.push(bindValue(params[Number(index) - 1]));
      return "?";
    },
  );

  return { sql: translated, params: bound };
}

function convertRow(row: Record<string, unknown>): Record<string, unknown> {
  const converted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Uint8Array && !Buffer.isBuffer(value)) {
      converted[key] = Buffer.from(value);
    } else if (BOOLEAN_COLUMNS.has(key) && (value === 0 || value === 1)) {
      converted[key] = value === 1;
    } else if (DATE_COLUMNS.has(key) && typeof value === "string" && DATE_TEXT.test(value)) {
      converted[key] = parseDate(value);
    } else if (JSON_COLUMNS.has(key) && typeof value === "string" && /^[[{]/.test(value)) {
      try {
        converted[key] = JSON.parse(value) as unknown;
      } catch {
        converted[key] = value;
      }
    } else {
      converted[key] = value;
    }
  }
  return converted;
}

function mapError(error: unknown): unknown {
  if (error instanceof Error) {
    const code = (error as Error & { code?: string }).code;
    const errcode = (error as Error & { errcode?: number }).errcode;
    // node-postgres callers that distinguish constraint failures expect the
    // PostgreSQL SQLSTATE for unique violations.
    if (code === "ERR_SQLITE_ERROR" && (errcode === 2067 || /UNIQUE constraint failed/i.test(error.message))) {
      (error as Error & { code?: string }).code = "23505";
    }
  }
  return error;
}

class SqlitePool implements DbPool {
  private readonly db: DatabaseSync;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(databasePath: string, options: SqlitePoolOptions = {}) {
    if (databasePath !== ":memory:") {
      mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
    }
    this.db = new DatabaseSync(databasePath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.initialize(options);
  }

  private initialize(options: SqlitePoolOptions): void {
    const existing = this.db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'accounts'",
    ).get();
    if (existing) return;

    const schemaPath = options.schemaPath || defaultSqliteFile("schema.sql");
    const seedPath = options.seedPath || defaultSqliteFile("seed.sql");
    if (!existsSync(schemaPath) || !existsSync(seedPath)) {
      throw new Error(`SQLite seed files not found: ${schemaPath}, ${seedPath}`);
    }

    this.db.exec("PRAGMA foreign_keys = OFF");
    try {
      this.db.exec("BEGIN IMMEDIATE");
      this.db.exec(readFileSync(schemaPath, "utf8"));
      this.db.exec(readFileSync(seedPath, "utf8"));
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Preserve the initialization error.
      }
      throw error;
    } finally {
      this.db.exec("PRAGMA foreign_keys = ON");
    }

    const violations = this.db.prepare("PRAGMA foreign_key_check").all();
    if (violations.length > 0) {
      throw new Error(`SQLite seed failed foreign_key_check with ${violations.length} violation(s)`);
    }
  }

  private acquire(): Promise<() => void> {
    let release!: () => void;
    const acquired = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.queue;
    this.queue = previous.then(() => acquired);
    return previous.then(() => release);
  }

  private execute(sql: string, params: unknown[] = []): DbQueryResult {
    if (this.closed) throw new Error("SQLite database is closed");

    const alter = /^\s*ALTER\s+TABLE\s+([A-Za-z_][A-Za-z0-9_]*)\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)\b/i.exec(sql);
    if (alter) {
      const columns = this.db.prepare(`PRAGMA table_info(${alter[1]})`).all() as { name: string }[];
      if (columns.some((column) => column.name === alter[2])) {
        return { rows: [], rowCount: 0 };
      }
      sql = sql.replace(/\bIF\s+NOT\s+EXISTS\b/i, "");
    }

    const translated = translateSql(sql, params);
    try {
      const statement = this.db.prepare(translated.sql);
      const returnsRows = /^\s*(SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(translated.sql)
        || /\bRETURNING\b/i.test(translated.sql);
      if (returnsRows) {
        const rows = (statement.all(...(translated.params as never[])) as Record<string, unknown>[])
          .map(convertRow);
        return { rows, rowCount: rows.length };
      }
      const result = statement.run(...(translated.params as never[]));
      return { rows: [], rowCount: Number(result.changes) };
    } catch (error) {
      throw mapError(error);
    }
  }

  async query(sql: string, params: unknown[] = []): Promise<DbQueryResult> {
    const release = await this.acquire();
    try {
      return this.execute(sql, params);
    } finally {
      release();
    }
  }

  async connect(): Promise<DbClient> {
    const release = await this.acquire();
    let released = false;
    return {
      query: async (sql: string, params: unknown[] = []) => this.execute(sql, params),
      release: () => {
        if (released) return;
        released = true;
        release();
      },
    };
  }

  async end(): Promise<void> {
    if (this.closed) return;
    const release = await this.acquire();
    try {
      this.closed = true;
      this.db.close();
    } finally {
      release();
    }
  }

  on(_event: "error", _listener: (error: Error) => void): DbPool {
    return this;
  }
}

export function createSqlitePool(databasePath: string, options: SqlitePoolOptions = {}): DbPool {
  return new SqlitePool(databasePath, options);
}
