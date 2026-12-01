import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface Statement {
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}

interface Database {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}

interface SqliteModule {
  DatabaseSync: new (file: string) => Database;
}

function loadSqlite(): SqliteModule {
  try {
    return require("node:sqlite") as SqliteModule;
  } catch {
    throw new Error(
      "当前 VS Code 的扩展宿主不支持 node:sqlite，无法迁移 OpenCode 会话。请升级 VS Code。",
    );
  }
}

function dataDir() {
  const xdg = process.env.XDG_DATA_HOME?.trim();
  if (xdg) return path.join(xdg, "opencode");
  return path.join(os.homedir(), ".local", "share", "opencode");
}

export function resolveDbPath() {
  const configured = process.env.OPENCODE_DB?.trim();
  if (configured && configured !== ":memory:") {
    return path.isAbsolute(configured)
      ? configured
      : path.join(dataDir(), configured);
  }

  const candidates = [path.join(dataDir(), "opencode.db")];
  if (process.env.LOCALAPPDATA) {
    candidates.push(
      path.join(process.env.LOCALAPPDATA, "opencode", "opencode.db"),
    );
  }
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, "opencode", "opencode.db"));
  }

  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    throw new Error(
      `未找到 OpenCode 数据库，已检查：${candidates.join(", ")}`,
    );
  }
  return found;
}

export function migrateSessionsInDatabase(
  sessionIds: string[],
  targetProjectId: string,
  targetDirectory: string,
) {
  const unique = Array.from(
    new Set(sessionIds.filter((id) => typeof id === "string" && id)),
  );
  if (unique.length === 0) return 0;

  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(resolveDbPath());
  try {
    db.exec("PRAGMA busy_timeout=10000");
    db.exec("BEGIN IMMEDIATE");
    try {
      const project = db
        .prepare("SELECT EXISTS(SELECT 1 FROM project WHERE id = ?) AS ok")
        .get(targetProjectId) as { ok?: number } | undefined;
      if (!project?.ok) {
        throw new Error(
          "目标项目尚未在 OpenCode 中建立，请重新打开项目后重试",
        );
      }

      const update = db.prepare(`
        WITH RECURSIVE tree(id) AS (
          SELECT id FROM session WHERE id = ?
          UNION ALL
          SELECT s.id FROM session s JOIN tree t ON s.parent_id = t.id
        )
        UPDATE session
        SET project_id = ?, directory = ?, path = NULL, workspace_id = NULL
        WHERE id IN (SELECT id FROM tree)
      `);
      const directory = targetDirectory.replace(/\\/g, "/");
      for (const sessionId of unique) {
        update.run(sessionId, targetProjectId, directory);
      }
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failures
      }
      throw error;
    }
  } finally {
    db.close();
  }

  return unique.length;
}
