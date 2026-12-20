// Generate db/sqlite/schema.sql and db/sqlite/seed.sql from a seeded PostgreSQL database.
//
// Usage (from the repository root):
//   PB_DB_HOST=127.0.0.1 PB_DB_PORT=5433 PB_DB_NAME=pb_seed \
//   PB_DB_USER=postgres PB_DB_PASS=postgres node server/scripts/pg-to-sqlite.mjs
//
// The source should be a fresh database imported from db/init/*.sql, not a live
// player database: every row in the source becomes part of the SQLite seed.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const serverDir = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const repoDir = path.resolve(serverDir, "..");
const outDir = path.join(repoDir, "db", "sqlite");

const pool = new pg.Pool({
  host: process.env.PB_DB_HOST || "127.0.0.1",
  port: Number(process.env.PB_DB_PORT || 5432),
  database: process.env.PB_DB_NAME || "pb",
  user: process.env.PB_DB_USER || "postgres",
  password: process.env.PB_DB_PASS || "postgres",
});

function quoteIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

function quoteString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function sqliteType(dataType) {
  if (["smallint", "integer", "bigint", "boolean"].includes(dataType)) return "INTEGER";
  if (["real", "double precision", "numeric"].includes(dataType)) return "REAL";
  if (dataType === "bytea") return "BLOB";
  return "TEXT";
}

function sqliteDefault(column) {
  const raw = column.column_default;
  if (raw == null) return "";
  if (raw.startsWith("nextval(")) return "";
  if (raw === "false") return " DEFAULT 0";
  if (raw === "true") return " DEFAULT 1";
  if (raw === "CURRENT_TIMESTAMP" || raw === "now()") return " DEFAULT CURRENT_TIMESTAMP";
  if (raw === "decode(repeat('00'::text, 40), 'hex'::text)") return " DEFAULT (zeroblob(40))";
  if (raw === "'\\x'::bytea") return " DEFAULT (X'')";

  const quoted = /^'((?:''|[^'])*)'::[a-z ]+$/.exec(raw);
  if (quoted) {
    const value = quoted[1].replaceAll("''", "'");
    const numericColumn = ["smallint", "integer", "bigint", "real", "double precision", "numeric"].includes(column.data_type);
    if (numericColumn && /^-?\d+(?:\.\d+)?$/.test(value)) return ` DEFAULT ${value}`;
    return ` DEFAULT ${quoteString(value)}`;
  }
  if (/^NULL::/.test(raw)) return " DEFAULT NULL";
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) {
    return sqliteType(column.data_type) === "TEXT" ? ` DEFAULT ${quoteString(raw)}` : ` DEFAULT ${raw}`;
  }
  throw new Error(`Unsupported PostgreSQL default for ${column.table_name}.${column.column_name}: ${raw}`);
}

function sqliteCheck(definition) {
  if (definition.includes("ANY (ARRAY[")) {
    return "CHECK (ban_type IN ('cheat', 'macro'))";
  }
  return definition.replace(/::[a-z ]+/g, "");
}

function sqliteIndex(definition) {
  return definition
    .replace(/^CREATE (UNIQUE )?INDEX /, "CREATE $1INDEX IF NOT EXISTS ")
    .replace(" ON public.", " ON ")
    .replace(" USING btree ", " ")
    .replace(/\(\((\w+)\)::text <> ''::text\)/, "($1 <> '')");
}

function formatDate(value) {
  return value.toISOString().replace("T", " ").replace("Z", "");
}

function sqlLiteral(value, column) {
  if (value == null) return "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  if (value instanceof Date) return quoteString(formatDate(value));
  if (Buffer.isBuffer(value)) return `X'${value.toString("hex")}'`;
  if (typeof value === "number") return String(value);
  if (typeof value === "bigint") return String(value);
  if (typeof value === "object") return quoteString(JSON.stringify(value));
  if (["smallint", "integer", "bigint", "real", "double precision", "numeric"].includes(column.data_type)
      && /^-?\d+(?:\.\d+)?$/.test(value)) {
    return value;
  }
  return quoteString(value);
}

async function main() {
  const tables = (await pool.query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `)).rows.map((row) => row.table_name);

  const columns = (await pool.query(`
    SELECT table_name, column_name, data_type, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = 'public'
    ORDER BY table_name, ordinal_position
  `)).rows;

  const constraints = (await pool.query(`
    SELECT table_class.relname AS table_name,
           constraint_row.conname AS name,
           constraint_row.contype AS type,
           pg_get_constraintdef(constraint_row.oid) AS definition
    FROM pg_constraint constraint_row
    JOIN pg_class table_class ON table_class.oid = constraint_row.conrelid
    JOIN pg_namespace namespace_row ON namespace_row.oid = table_class.relnamespace
    WHERE namespace_row.nspname = 'public'
    ORDER BY table_class.relname, constraint_row.contype, constraint_row.conname
  `)).rows;

  const indexes = (await pool.query(`
    SELECT indexdef
    FROM pg_indexes index_row
    WHERE schemaname = 'public'
      AND NOT EXISTS (
        SELECT 1
        FROM pg_constraint constraint_row
        JOIN pg_class index_class ON index_class.oid = constraint_row.conindid
        WHERE index_class.relname = index_row.indexname
      )
    ORDER BY indexname
  `)).rows;

  const columnsByTable = new Map();
  for (const column of columns) {
    const list = columnsByTable.get(column.table_name) || [];
    list.push(column);
    columnsByTable.set(column.table_name, list);
  }

  const constraintsByTable = new Map();
  for (const constraint of constraints) {
    const list = constraintsByTable.get(constraint.table_name) || [];
    list.push(constraint);
    constraintsByTable.set(constraint.table_name, list);
  }

  const schema = [
    "-- Generated by server/scripts/pg-to-sqlite.mjs from the PostgreSQL seed schema.",
    "-- Do not edit by hand; regenerate after changing db/init/*.sql.",
    "",
  ];

  for (const table of tables) {
    const tableColumns = columnsByTable.get(table) || [];
    const tableConstraints = constraintsByTable.get(table) || [];
    const primaryKey = tableConstraints.find((constraint) => constraint.type === "p");
    const primaryKeyColumns = primaryKey
      ? /\(([^)]+)\)/.exec(primaryKey.definition)[1].split(",").map((name) => name.trim().replaceAll('"', ""))
      : [];
    const sequenceColumns = new Set(
      tableColumns
        .filter((column) => column.column_default?.startsWith("nextval("))
        .map((column) => column.column_name),
    );

    const definitions = [];
    let inlinePrimaryKey = "";
    for (const column of tableColumns) {
      const isSequence = sequenceColumns.has(column.column_name);
      const isOnlyPrimaryKey = primaryKeyColumns.length === 1 && primaryKeyColumns[0] === column.column_name;
      if (isSequence && (isOnlyPrimaryKey || primaryKeyColumns.length === 0)) {
        definitions.push(`  ${quoteIdent(column.column_name)} INTEGER PRIMARY KEY AUTOINCREMENT`);
        inlinePrimaryKey = column.column_name;
        continue;
      }
      const notNull = column.is_nullable === "NO" ? " NOT NULL" : "";
      definitions.push(
        `  ${quoteIdent(column.column_name)} ${sqliteType(column.data_type)}${sqliteDefault(column)}${notNull}`,
      );
    }

    for (const constraint of tableConstraints) {
      if (constraint.type === "p" && inlinePrimaryKey) continue;
      if (constraint.type === "c") {
        definitions.push(`  CONSTRAINT ${quoteIdent(constraint.name)} ${sqliteCheck(constraint.definition)}`);
      } else {
        definitions.push(`  CONSTRAINT ${quoteIdent(constraint.name)} ${constraint.definition}`);
      }
    }

    schema.push(`CREATE TABLE IF NOT EXISTS ${quoteIdent(table)} (`);
    schema.push(definitions.join(",\n"));
    schema.push(");", "");
  }

  for (const index of indexes) {
    schema.push(`${sqliteIndex(index.indexdef)};`);
  }
  schema.push("");

  const seed = [
    "-- Generated by server/scripts/pg-to-sqlite.mjs from a fresh PostgreSQL seed database.",
    "-- Do not edit by hand; regenerate after changing db/init/*.sql.",
    "",
  ];
  let rowCount = 0;

  for (const table of tables) {
    const tableColumns = columnsByTable.get(table) || [];
    const columnNames = tableColumns.map((column) => column.column_name);
    const rows = (await pool.query(
      `SELECT ${columnNames.map(quoteIdent).join(", ")} FROM ${quoteIdent(table)}`,
    )).rows;
    if (rows.length === 0) continue;

    seed.push(`-- ${table}: ${rows.length} row(s)`);
    const insertPrefix = `INSERT INTO ${quoteIdent(table)} (${columnNames.map(quoteIdent).join(", ")}) VALUES`;
    const batchSize = 100;
    for (let start = 0; start < rows.length; start += batchSize) {
      const values = rows.slice(start, start + batchSize).map((row) => {
        const literals = tableColumns.map((column) => sqlLiteral(row[column.column_name], column));
        return `  (${literals.join(", ")})`;
      });
      seed.push(`${insertPrefix}\n${values.join(",\n")};`);
    }
    seed.push("");
    rowCount += rows.length;
  }

  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, "schema.sql"), `${schema.join("\n")}\n`);
  await writeFile(path.join(outDir, "seed.sql"), `${seed.join("\n")}\n`);
  console.log(`Wrote ${tables.length} tables and ${rowCount} seed rows to ${outDir}`);
}

try {
  await main();
} finally {
  await pool.end();
}
