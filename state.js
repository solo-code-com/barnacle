/**
 * Read-only view of a Solo-Code shared-state SQLite database.
 *
 * The harness CLI opens the database read-write (it sets WAL and creates the
 * schema), which fails in a read-only checkout and can contend with another
 * engine. This bridge opens the same file with `mode=ro` and returns JSON, so a
 * status call cannot mutate state or require write access.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseJsonOutput, runPython } from './harness.js'

export const STATE_READ_CODE = [
  'import json, os, sqlite3, sys',
  'from datetime import datetime, timezone',
  'from pathlib import Path',
  'path = sys.argv[1]',
  'view = sys.argv[2]',
  'limit = int(sys.argv[3]) if len(sys.argv) > 3 else 10',
  'if not os.path.isfile(path):',
  '    print(json.dumps({"ok": False, "error": "shared-state.db not found", "db": path}, ensure_ascii=False))',
  '    sys.exit(0)',
  'conn = None',
  'try:',
  '    uri = Path(path).resolve().as_uri()',
  '    last_error = None',
  '    for suffix in ("?mode=ro", "?mode=ro&immutable=1"):',
  '        candidate = None',
  '        try:',
  '            candidate = sqlite3.connect(uri + suffix, uri=True, timeout=5)',
  '            candidate.execute("SELECT 1").fetchone()',
  '            conn = candidate',
  '            break',
  '        except sqlite3.Error as exc:',
  '            last_error = exc',
  '            if candidate is not None:',
  '                candidate.close()',
  '    if conn is None:',
  '        raise last_error',
  '    conn.row_factory = sqlite3.Row',
  '    now = datetime.now(timezone.utc).isoformat()',
  '    if view == "show":',
  '        sessions = conn.execute("SELECT COUNT(*) FROM session_log").fetchone()[0]',
  '        locks = conn.execute("SELECT COUNT(*) FROM active_locks WHERE expires_at > ?", (now,)).fetchone()[0]',
  '        result = {"ok": True, "view": "show", "sessions": sessions, "active_locks": locks, "db": path}',
  '    elif view == "sessions":',
  '        rows = conn.execute("SELECT timestamp, engine, model, session_id, summary FROM session_log ORDER BY id DESC LIMIT ?", (limit,)).fetchall()',
  '        result = {"ok": True, "view": "sessions", "db": path, "sessions": [dict(row) for row in rows]}',
  '    elif view == "locks":',
  '        rows = conn.execute("SELECT path, engine, model, session_id, locked_at, expires_at, reason FROM active_locks WHERE expires_at > ? ORDER BY path", (now,)).fetchall()',
  '        result = {"ok": True, "view": "locks", "db": path, "locks": [dict(row) for row in rows]}',
  '    elif view == "validate":',
  '        errors = [row[0] for row in conn.execute("PRAGMA integrity_check").fetchall()]',
  '        result = {"ok": errors == ["ok"], "view": "validate", "db": path, "integrity": [] if errors == ["ok"] else errors}',
  '    else:',
  '        result = {"ok": False, "error": f"unsupported view: {view}", "db": path}',
  'except sqlite3.Error as exc:',
  '    result = {"ok": False, "error": str(exc), "db": path}',
  'finally:',
  '    if conn is not None:',
  '        conn.close()',
  'print(json.dumps(result, ensure_ascii=False))',
].join('\n')

/** Prefer the workspace database, falling back to the tools checkout. */
export function resolveStateDb(workspace, toolsRoot) {
  const candidates = []
  if (typeof workspace === 'string' && workspace.length > 0) {
    candidates.push(join(workspace, '.solocode', 'shared-state.db'))
  }
  if (typeof toolsRoot === 'string' && toolsRoot.length > 0) {
    candidates.push(join(toolsRoot, '.solocode', 'shared-state.db'))
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]
}

/** Run the read-only state view and return its parsed JSON payload. */
export async function readSharedState({ dbPath, view, limit = 10, cwd, harnessRoot, config, signal }) {
  const result = await runPython({
    code: STATE_READ_CODE,
    args: [dbPath, view, String(limit)],
    cwd,
    harnessRoot,
    config,
    timeoutMs: 30_000,
    signal,
  })
  const payload = parseJsonOutput(result)
  if (payload !== undefined) return payload
  return {
    ok: false,
    view,
    db: dbPath,
    error: result.error || result.stderr || 'state reader returned no JSON',
  }
}
