// LOCAL test（不上游）：方案 A+ Core 止血与 CLI 守护进程接口契约。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { runCli } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';
import { refreshHandoffEdges } from '../packages/core/src/index-finalize.ts';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');

function tempHome(prefix) {
  const home = makeTempDir(prefix);
  mkdirSync(join(home, '.claude', 'projects'), { recursive: true });
  return home;
}

function claudeLine(uuid, text, ts = '2026-12-01T10:00:00Z') {
  return JSON.stringify({
    uuid,
    type: 'user',
    timestamp: ts,
    cwd: '/tmp/proj',
    message: { role: 'user', content: text },
  });
}

test('schema.sql adds idx_tc_handoff_md idempotently on existing DBs and refreshHandoffEdges hits it', () => {
  const home = tempHome('obelisk-handoff-idx-');
  const obeliskDir = join(home, '.obelisk');
  const dbPath = join(obeliskDir, 'obelisk.sqlite');
  mkdirSync(obeliskDir, { recursive: true });

  // Simulate an existing DB created before idx_tc_handoff_md existed.
  const legacySchema = SCHEMA.replace(
    /CREATE INDEX IF NOT EXISTS idx_tc_handoff_md[\s\S]*?;\n?/,
    '',
  );
  assert.notEqual(legacySchema, SCHEMA, 'schema.sql must contain idx_tc_handoff_md');
  const db = new DatabaseSync(dbPath);
  db.exec(legacySchema);
  const hasIndexBefore = db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_tc_handoff_md'").get();
  assert.equal(hasIndexBefore, undefined);
  db.close();

  // Trigger an incremental --build on the existing DB (should migrate index idempotently).
  const built = runCli(['--build'], { home });
  assert.equal(built.status, 0, built.stderr || built.stdout);

  const check = new DatabaseSync(dbPath);
  try {
    const hasIndexAfter = check.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_tc_handoff_md'").get();
    assert.ok(hasIndexAfter, 'idx_tc_handoff_md must be auto-created on existing DB');

    // Seed handoff tool calls + unrelated rows and verify EXPLAIN QUERY PLAN uses idx_tc_handoff_md.
    const msg = check.prepare(
      "INSERT INTO messages (uuid, session_id, type, timestamp, role, source) VALUES (?, ?, 'assistant', ?, 'assistant', 'claude')",
    );
    const tc = check.prepare(
      "INSERT INTO tool_calls (id, message_uuid, session_id, name, input_json, file_path) VALUES (?, ?, ?, ?, '{}', ?)",
    );
    msg.run('m1', 's1', '2026-12-01T00:00:00Z');
    tc.run('t1', 'm1', 's1', 'Write', '/repo/handoffs/h1.md');
    msg.run('m2', 's2', '2026-12-01T00:05:00Z');
    tc.run('t2', 'm2', 's2', 'Read', '/repo/handoffs/h1.md');
    for (let i = 0; i < 50; i++) {
      msg.run(`mx${i}`, `sx${i}`, '2026-12-01T00:10:00Z');
      tc.run(`tx${i}`, `mx${i}`, `sx${i}`, 'Bash', '/repo/src/index.ts');
    }

    const planRows = check.prepare(`EXPLAIN QUERY PLAN
      WITH ho AS (
        SELECT tc.session_id AS session_id, tc.name AS name, tc.file_path AS file_path, m.timestamp AS ts
        FROM tool_calls tc JOIN messages m ON m.uuid = tc.message_uuid
        WHERE tc.name IN ('Write', 'Edit', 'Read')
          AND tc.file_path LIKE '%handoff%' AND tc.file_path LIKE '%.md'
          AND tc.file_path NOT LIKE '%research/2026-08-18-handoff-ctx/%'
      ),
      prod AS (
        SELECT file_path,
               COALESCE(
                 (SELECT h2.session_id FROM ho h2
                  WHERE h2.file_path = ho.file_path AND h2.name = 'Write'
                  ORDER BY h2.ts LIMIT 1),
                 (SELECT h3.session_id FROM ho h3
                  WHERE h3.file_path = ho.file_path AND h3.name = 'Edit'
                  ORDER BY h3.ts LIMIT 1)
               ) AS producer
        FROM ho GROUP BY file_path
      )
      SELECT p.producer, r.session_id, 'handoff_file', MIN(r.file_path), MIN(r.ts)
      FROM prod p JOIN ho r ON r.file_path = p.file_path
      WHERE r.name = 'Read' AND p.producer IS NOT NULL AND r.session_id != p.producer
      GROUP BY p.producer, r.session_id`).all();
    const planText = planRows.map(r => String(r.detail)).join('\n');
    assert.match(planText, /idx_tc_handoff_md/, `expected partial index hit, got:\n${planText}`);
    assert.doesNotMatch(planText, /idx_tc_file|SCAN tc\b(?! USING COVERING INDEX idx_tc_handoff_md)/);

    refreshHandoffEdges(check);
    const edges = check.prepare("SELECT src_session_id, dst_session_id FROM session_edges WHERE kind='handoff_file'").all();
    assert.deepEqual(edges.map(r => ({ ...r })), [{ src_session_id: 's1', dst_session_id: 's2' }]);
  } finally {
    check.close();
  }
});

test('incremental --build skips heavy finalize scans when committedCount === 0 and runs them when committedCount > 0', () => {
  const home = tempHome('obelisk-skip-finalize-');
  const proj = join(home, '.claude', 'projects', '-tmp-proj');
  mkdirSync(proj, { recursive: true });
  const jsonl = join(proj, 'sess.jsonl');
  writeFileSync(jsonl, claudeLine('u1', 'initial hello') + '\n');

  const first = JSON.parse(runCli(['--build'], { home }).stdout);
  assert.equal(first.ok, true);
  assert.equal(first.committedCount, 1);

  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  let db = new DatabaseSync(dbPath);
  // Seed a sentinel handoff edge and an untitled session directly in SQLite.
  // If refreshHandoffEdges / backfillSessionTitles ran, both would be modified.
  db.prepare("INSERT INTO session_edges (src_session_id, dst_session_id, kind, evidence, observed_at) VALUES ('a', 'b', 'handoff_file', '/h.md', '2026-12-01T00:00:00Z')").run();
  db.prepare("INSERT INTO sessions (id, title, source) VALUES ('untitled-sentinel', NULL, 'claude')").run();
  db.prepare("INSERT INTO messages (uuid, session_id, type, timestamp, role, text, content_type, source) VALUES ('m-sent', 'untitled-sentinel', 'user', '2026-12-01T00:00:00Z', 'user', 'derived sentinel title', 'text', 'claude')").run();
  db.close();

  const second = JSON.parse(runCli(['--build'], { home }).stdout);
  assert.equal(second.ok, true);
  assert.equal(second.committedCount, 0);

  db = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM session_edges WHERE kind='handoff_file'").get().c, 1, 'refreshHandoffEdges skipped on 0 commits');
  assert.equal(db.prepare("SELECT title FROM sessions WHERE id='untitled-sentinel'").get().title, null, 'backfillSessionTitles skipped on 0 commits');
  db.close();

  // Now append to the transcript so committedCount > 0: finalize must run.
  appendFileSync(jsonl, claudeLine('u2', 'second turn', '2026-12-01T10:01:00Z') + '\n');
  const nextSec = statSync(jsonl).mtimeMs / 1000 + 10;
  utimesSync(jsonl, nextSec, nextSec);

  const third = JSON.parse(runCli(['--build'], { home }).stdout);
  assert.equal(third.ok, true);
  assert.equal(third.committedCount, 1);

  db = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM session_edges WHERE kind='handoff_file'").get().c, 0, 'refreshHandoffEdges reconciled when committedCount > 0');
  assert.equal(db.prepare("SELECT title FROM sessions WHERE id='untitled-sentinel'").get().title, 'derived sentinel title', 'backfillSessionTitles ran when committedCount > 0');
  db.close();
});

test('OBELISK_IGNORE_DAEMON_OWNERSHIP=1 and --as-daemon bypass daemon ownership and report committedCount', () => {
  const home = tempHome('obelisk-daemon-own-');
  const proj = join(home, '.claude', 'projects', '-tmp-proj');
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, 's1.jsonl'), claudeLine('u1', 'first session') + '\n');

  const warm = JSON.parse(runCli(['--build'], { home }).stdout);
  assert.equal(warm.ok, true);
  assert.equal(warm.committedCount, 1);

  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  const db = new DatabaseSync(dbPath);
  db.prepare("INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed) VALUES ('__app_heartbeat__', ?, 0)").run(Date.now());
  db.close();

  writeFileSync(join(proj, 's2.jsonl'), claudeLine('u2', 'second session') + '\n');

  // Default CLI --build skips under fresh __app_heartbeat__.
  const held = JSON.parse(runCli(['--build'], { home }).stdout);
  assert.equal(held.ok, true);
  assert.equal(held.skipped, 'daemon_active');
  assert.equal(held.committedCount, 0);

  // OBELISK_IGNORE_DAEMON_OWNERSHIP=1 indexes s2.
  const viaEnv = JSON.parse(runCli(['--build'], {
    home,
    env: { OBELISK_IGNORE_DAEMON_OWNERSHIP: '1' },
  }).stdout);
  assert.equal(viaEnv.ok, true);
  assert.equal(viaEnv.skipped, undefined);
  assert.equal(viaEnv.committedCount, 1);

  // --as-daemon indexes s3.
  writeFileSync(join(proj, 's3.jsonl'), claudeLine('u3', 'third session') + '\n');
  const viaFlag = JSON.parse(runCli(['--build', '--as-daemon'], { home }).stdout);
  assert.equal(viaFlag.ok, true);
  assert.equal(viaFlag.skipped, undefined);
  assert.equal(viaFlag.committedCount, 1);

  // Re-running with no changes yields committedCount: 0.
  const idle = JSON.parse(runCli(['--build', '--as-daemon'], { home }).stdout);
  assert.equal(idle.ok, true);
  assert.equal(idle.committedCount, 0);

  // --rebuild also respects OBELISK_IGNORE_DAEMON_OWNERSHIP=1.
  const rebuilt = JSON.parse(runCli(['--rebuild'], {
    home,
    env: { OBELISK_IGNORE_DAEMON_OWNERSHIP: '1' },
  }).stdout);
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.skipped, undefined);
  assert.equal(rebuilt.committedCount, 3);
});

test('--watch-targets returns read-only trees/files JSON respecting configured roots without creating DB', () => {
  const home = tempHome('obelisk-watch-targets-');
  const customClaude = join(home, 'custom-claude');
  mkdirSync(join(customClaude, 'projects'), { recursive: true });
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  writeFileSync(join(home, '.obelisk', 'settings.json'), JSON.stringify({
    providerRoots: { claude: customClaude },
  }));

  const res = runCli(['--watch-targets'], { home });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(existsSync(join(home, '.obelisk', 'obelisk.sqlite')), false, '--watch-targets must not create SQLite DB');

  const report = JSON.parse(res.stdout);
  assert.equal(report.version, 1);
  assert.equal(report.platform, process.platform);
  assert.equal(report.dbPath, join(home, '.obelisk', 'obelisk.sqlite'));
  assert.equal(report.writerLockPath, join(home, '.obelisk', 'writer.lock.sqlite'));
  assert.ok(Array.isArray(report.trees) && report.trees.length > 0);
  assert.ok(Array.isArray(report.files) && report.files.length > 0);

  const claudeTree = report.trees.find(t => t.path === join(customClaude, 'projects'));
  assert.ok(claudeTree, 'custom claude projects tree must be reflected');
  assert.deepEqual(claudeTree.providers, ['claude']);

  const claudeFile = report.files.find(f => f.path === join(customClaude, 'history.jsonl'));
  assert.ok(claudeFile, 'custom claude history.jsonl file must be reflected');
  assert.deepEqual(claudeFile.providers, ['claude']);

  // Corrupt settings must fail closed.
  writeFileSync(join(home, '.obelisk', 'settings.json'), '{broken');
  const broken = runCli(['--watch-targets'], { home });
  assert.equal(broken.status, 1);
  assert.equal(typeof JSON.parse(broken.stdout).error, 'string');
});
