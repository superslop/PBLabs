import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSqlitePool } from "../src/sqliteDb.ts";

test("SQLite seed and PostgreSQL dialect translation", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pblabs-sqlite-"));
  const pool = createSqlitePool(path.join(directory, "pb.sqlite"));
  try {
    const accounts = await pool.query(
      "SELECT username, online, created_at FROM accounts ORDER BY player_id",
    );
    assert.equal(accounts.rowCount, 2);
    assert.equal(typeof accounts.rows[0].online, "boolean");
    assert.ok(accounts.rows[0].created_at instanceof Date);

    const servers = await pool.query("SELECT count(*)::int AS n FROM system_servers WHERE state = TRUE");
    assert.ok(Number(servers.rows[0].n) > 0);

    const modes = await pool.query(
      "SELECT map_id, string_agg(DISTINCT mode_name, ',' ORDER BY mode_name) AS modes FROM system_map_matches GROUP BY map_id LIMIT 1",
    );
    assert.equal(typeof modes.rows[0].modes, "string");

    await pool.query("ALTER TABLE system_servers ADD COLUMN IF NOT EXISTS gateway text NOT NULL DEFAULT ''");

    const inserted = await pool.query(
      `INSERT INTO player_messages(owner_id, sender_id, sender_name, clan_id, clan_note, text, type, state, expire_date)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING object_id`,
      ["1", "1", "SQLite", 0, 0, "dialect", 0, 0, 9912312359],
    );
    const objectId = inserted.rows[0].object_id;
    assert.ok(Number(objectId) > 0);

    const updated = await pool.query(
      "UPDATE player_messages SET state=1 WHERE object_id = ANY($1) AND owner_id=$2",
      [[objectId], "1"],
    );
    assert.equal(updated.rowCount, 1);

    const debit = await pool.query(
      `UPDATE accounts SET gold = gold + $1::int, cash = cash + $2::int, tags = tags + $3::int
        WHERE player_id = $4 AND ($1::int >= 0 OR gold >= -$1::int)
          AND ($2::int >= 0 OR cash >= -$2::int) AND ($3::int >= 0 OR tags >= -$3::int)
        RETURNING gold, cash, tags`,
      [0, -76, 0, "1"],
    );
    assert.equal(debit.rowCount, 1);
    assert.equal(debit.rows[0].cash, 86037);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM player_messages WHERE object_id=$1", [objectId]);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    const afterRollback = await pool.query(
      "SELECT state FROM player_messages WHERE object_id=$1",
      [objectId],
    );
    assert.equal(afterRollback.rows[0].state, 1);
  } finally {
    await pool.end();
    rmSync(directory, { recursive: true, force: true });
  }
});
