import { Database } from "bun:sqlite";
import type { Move, Stroke } from "@pastebin/protocol";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Unlike YAWBG — where SQLite holds decks and finished-game records while live
 * state stays in RAM and a restart dropping a game is accepted — this database
 * *is* the state. Every mutation writes through here before it broadcasts, so
 * the text you pasted survives a server restart, a crash, or a PC reboot. The
 * in-memory `Room` objects are a socket registry and a cache, nothing more.
 */
export function openDb(path: string): Database {
  // SQLite creates the file but not its directory. Skip the bare-filename case:
  // dirname() gives "." there, and mkdir(".") throws EEXIST on Windows even
  // with recursive (the same trap YAWBG's db.ts documents).
  if (path !== ":memory:") {
    const dir = dirname(path);
    if (dir && dir !== "." && dir !== path) mkdirSync(dir, { recursive: true });
  }
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS rooms (
      id         TEXT PRIMARY KEY,
      code       TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      -- Last time anyone joined or wrote. The TTL sweeper reads only this.
      touched_at INTEGER NOT NULL
    );

    -- Membership is persistent: it is what still makes a block yours tomorrow.
    -- Presence (connected/not) is live socket state and is deliberately absent.
    CREATE TABLE IF NOT EXISTS members (
      id        TEXT PRIMARY KEY,
      room_id   TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      name      TEXT NOT NULL,
      color     TEXT NOT NULL,
      -- Bearer secret. Never leaves the server except to its own owner, once.
      token     TEXT NOT NULL,
      joined_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS members_room ON members (room_id, joined_at);

    CREATE TABLE IF NOT EXISTS papers (
      id         TEXT PRIMARY KEY,
      room_id    TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      title      TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      -- Bumped on every block mutation; clients use the gap to detect a missed
      -- delta and ask for a fresh snapshot.
      rev        INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS papers_room ON papers (room_id, created_at);

    -- author_name/author_color are snapshots, and author_id has no FK on
    -- purpose: a block must render correctly long after its author renamed
    -- themselves or stopped coming back.
    CREATE TABLE IF NOT EXISTS blocks (
      id           TEXT PRIMARY KEY,
      paper_id     TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
      author_id    TEXT NOT NULL,
      author_name  TEXT NOT NULL,
      author_color TEXT NOT NULL,
      text         TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      edited_at    INTEGER
    );
    CREATE INDEX IF NOT EXISTS blocks_paper ON blocks (paper_id, created_at);

    -- What each member did on a whiteboard, oldest first — the undo history. A
    -- row with a block_id added that block; a row without one is a "Clear mine".
    -- AUTOINCREMENT because blocks.hidden_by holds these ids, and a reused one
    -- would bring back somebody's long-gone strokes.
    CREATE TABLE IF NOT EXISTS board_actions (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      paper_id  TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
      author_id TEXT NOT NULL,
      block_id  TEXT REFERENCES blocks(id) ON DELETE CASCADE,
      undone    INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS board_actions_author ON board_actions (paper_id, author_id, id);
    CREATE INDEX IF NOT EXISTS board_actions_block ON board_actions (block_id);

    -- Link previews, cached by URL and shared across every room: what a public
    -- page says about itself is not room-specific. A row with a non-null
    -- error column is a cached *failure*, so a dead link isn't re-fetched on
    -- every click. No FK to blocks — the same URL can appear in many pastes, and the
    -- cache should outlive any one of them.
    CREATE TABLE IF NOT EXISTS link_previews (
      url         TEXT PRIMARY KEY,
      title       TEXT,
      description TEXT,
      site_name   TEXT,
      image_url   TEXT,
      error       TEXT,
      fetched_at  INTEGER NOT NULL
    );

    -- Uploaded images, bytes and all. A BLOB rather than a file on disk so the
    -- whole app stays one .sqlite you can copy, back up or delete — which is
    -- the same reason the rest of the state lives here. Scoped to a room so
    -- sweeping a room reclaims its pictures.
    CREATE TABLE IF NOT EXISTS media (
      id         TEXT PRIMARY KEY,
      room_id    TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      mime       TEXT NOT NULL,
      byte_size  INTEGER NOT NULL,
      width      INTEGER,
      height     INTEGER,
      name       TEXT,
      data       BLOB NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS media_room ON media (room_id);
  `);

  // Image support arrived after rooms already existed on disk, and SQLite has
  // no ADD COLUMN IF NOT EXISTS. Adding them conditionally means an existing
  // pastebin.sqlite keeps its rooms instead of needing to be thrown away.
  addColumnIfMissing(db, "blocks", "kind", "TEXT NOT NULL DEFAULT 'text'");
  addColumnIfMissing(db, "blocks", "media_id", "TEXT");
  // The name of the file a block was dropped from; NULL for anything typed.
  addColumnIfMissing(db, "blocks", "filename", "TEXT");
  // When the last socket left. NULL means someone is in there right now.
  addColumnIfMissing(db, "rooms", "emptied_at", "INTEGER");
  // 'text' or 'draw'. Existing papers are text papers, which the default says.
  addColumnIfMissing(db, "papers", "kind", "TEXT NOT NULL DEFAULT 'text'");

  // Which board action is hiding this block; NULL means it is on the board. An
  // undone or cleared stroke is hidden rather than deleted, so that bringing it
  // back puts it in its old place in the order.
  addColumnIfMissing(db, "blocks", "hidden_by", "INTEGER");

  rescaleBoards(db);
  return db;
}

/**
 * The board grid became four times finer so that zooming in has something to
 * zoom into. Everything already drawn is in the old, coarser units and would
 * otherwise reappear at quarter size in the top left corner.
 *
 * `user_version` is SQLite's own slot for exactly this — it starts at 0 — and is
 * set in the same transaction, so a crash half way leaves the old drawings to be
 * converted next time rather than some of them converted twice. Hidden blocks
 * are included: an undone stroke can still be redone.
 */
function rescaleBoards(db: Database): void {
  const { user_version: version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
  if (version >= 1) return;

  const FINER = 4;
  const scale = (values: number[]) => values.map((v) => v * FINER);
  db.transaction(() => {
    const update = db.query("UPDATE blocks SET text = ? WHERE id = ?");
    const rows = db
      .query<{ id: string; kind: string; text: string }, []>(
        "SELECT id, kind, text FROM blocks WHERE kind IN ('stroke', 'move')",
      )
      .all();
    for (const row of rows) {
      if (row.kind === "stroke") {
        const stroke = JSON.parse(row.text) as Stroke;
        update.run(JSON.stringify({ ...stroke, w: stroke.w * FINER, p: scale(stroke.p) }), row.id);
      } else {
        const move = JSON.parse(row.text) as Move;
        update.run(JSON.stringify({ ...move, r: scale(move.r), to: move.to && scale(move.to) }), row.id);
      }
    }
    db.exec("PRAGMA user_version = 1");
  })();
}

function addColumnIfMissing(db: Database, table: string, column: string, ddl: string): void {
  const columns = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
  if (columns.some((c) => c.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}
