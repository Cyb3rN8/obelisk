// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Obelisk Core package (see docs/adr/0003-core-typescript-esm-precompiled.md).
//
// The single shared implementation behind every transport. The CLI and later
// the MCP server are thin shells over the exported entry points (buildIndex,
// searchText, searchSessionsText, indexStatus, executeQuery, executeAttune);
// none of them re-implement retrieval or own the DB lifecycle.
//
// Authored in TypeScript with erasable-only syntax so Node can run it directly
// via type stripping in development, while the CLI package ships readable,
// non-bundled tsc output. Core source lives in the @obelisk/core workspace.

import { existsSync } from 'node:fs';
import { createContext, runInNewContext } from 'node:vm';

import { DB_PATH, openAttuneDb, openReadDb, probeAttuneMemoryLayer } from './db.ts';
import { buildIndex, ensureReadableSchema } from './indexer.ts';
import { coreSchemaNeedsMigration, currentTokenizer, resolveFtsTokenizer } from './schema-migrations.ts';
import { readIndexGeneration } from './index-generation.ts';
import {
  createConfiguredBuiltinProviderRuntime,
  readPersistedProviderSettings,
} from './provider-settings.ts';
import type { ProviderRegistry } from './providers/registry.ts';
import { openCopilotChronicleWithNodeSqlite } from './providers/copilot-node.ts';
import { createQueryApi, createAttuneApi } from './query.ts';
import type { SqliteDb } from './sqlite-types.ts';
import { nodeSqliteTransactionAdapter } from './tx.ts';
import { runRetryableWriteTransaction } from './write-coordinator.ts';
import { openHermesStoreWithNodeSqlite } from './providers/hermes-node.ts';
import { openOpencodeDatabaseWithNodeSqlite } from './providers/opencode-node.ts';
import { writerLockPathFor } from './writer-lease.ts';

export { buildIndex, DB_PATH };

type SandboxApi = Record<string, unknown>;

interface InvocationOptions {
  // One nonce, or candidates tried in order (first match wins). The CLI passes
  // the as-typed --query path first and the script content second: transcripts
  // record the content verbatim (Write input, heredoc command text) even when
  // the path sits behind a shell variable and never reaches the transcript.
  // A strict candidate (used for script content, which is not unique by
  // construction — boilerplate queries recur across sessions) resolves only
  // when exactly one recent session matches and that session itself holds a
  // recent CLI invocation record; anything else is honest null.
  invocationNonce?: string | readonly (string | { value: string; strict?: boolean })[];
}

interface IndexIssue {
  provider?: unknown;
  path?: unknown;
  error?: unknown;
}

function reportIndexIssues(build: unknown): void {
  if (build === null || typeof build !== 'object') return;
  const result = build as { inventoryIssues?: unknown; skippedFiles?: unknown };
  for (const kind of ['inventoryIssues', 'skippedFiles'] as const) {
    const issues = result[kind];
    if (!Array.isArray(issues)) continue;
    for (const value of issues) {
      if (value === null || typeof value !== 'object') continue;
      const issue = value as IndexIssue;
      if (
        typeof issue.provider === 'string'
        && typeof issue.path === 'string'
        && typeof issue.error === 'string'
      ) {
        process.stderr.write(kind === 'inventoryIssues'
          ? `Warning: incomplete ${issue.provider} source inventory at ${issue.path}: ${issue.error}\n`
          : `Warning: skipped ${issue.provider} artifact ${issue.path}: ${issue.error}\n`);
      }
    }
  }
}

function refreshQueryIndex(): { providerRegistry: ProviderRegistry; invocationWaitOptions?: InvocationWaitOptions } {
  const settings = readPersistedProviderSettings();
  const providerRegistry = createConfiguredBuiltinProviderRuntime(settings.settings, {
    openCopilotChronicle: openCopilotChronicleWithNodeSqlite,
    openHermesStore: openHermesStoreWithNodeSqlite,
    openOpencodeDatabase: openOpencodeDatabaseWithNodeSqlite,
  }).registry;
  if (!settings.ok) {
    const schema = ensureReadableSchema();
    if (!schema.ready) {
      throw new Error(`Obelisk index schema upgrade is blocked by ${schema.reason ?? 'an unknown writer'}`);
    }
    process.stderr.write(`Warning: ${settings.error}; index refresh skipped\n`);
    return {
      providerRegistry,
      // The nonce recovery passes a registry directly to buildIndex, bypassing
      // its settings read. Unknown settings must disable that write path too.
      // Keep immediate read-only nonce resolution and existing indexed queries,
      // but do not build/poll for freshness we cannot safely provide.
      invocationWaitOptions: { build: () => undefined, pollCapMs: 0 },
    };
  }
  // The pre-query refresh is a full-inventory pass, and for a CLI-only user
  // it is their reconciliation: there is no watcher to reconcile against.
  // It therefore verifies prefixes (strict) instead of trusting cooperative
  // append checkpoints (RFC #172).
  reportIndexIssues(buildIndex({ providerRegistry, readMode: 'strict' }));
  return { providerRegistry };
}

function rethrowUnlessSchemaBlocked(error: unknown): never {
  const schema = ensureReadableSchema();
  if (!schema.ready) {
    throw new Error(`Obelisk index schema upgrade is blocked by ${schema.reason ?? 'an unknown writer'}`);
  }
  throw error;
}

// Run a user-supplied CodeAct script. The script body runs as an async IIFE
// with a 30s timeout; its `return` value is resolved. This uses node:vm for
// convenience scoping, not as a security boundary — see
// https://nodejs.org/api/vm.html#vm-executing-javascript
function runCodeActScript(api: SandboxApi, scriptContent: string): Promise<unknown> {
  const sandbox = {
    ...api, JSON, Math, Array, Object, Set, Map, Date, RegExp,
    parseInt, parseFloat, String, Number, Boolean, Error, Promise, console, setTimeout,
  };
  const ctx = createContext(sandbox);
  return runInNewContext(`(async()=>{${scriptContent}})()`, ctx, { timeout: 30000 });
}

// Recency bound for the tool_calls leg below: `input_json LIKE '%nonce%'` is
// otherwise a full table scan, but the nonce's tool-call record is by
// definition written at invocation time — always recent. Bounding the scan by
// the joined message timestamp keeps resolution fast on large indexes. A
// nonce older than the window resolves to honest null, which only affects
// stale/replayed nonces, never the live invoking session.
const INVOCATION_RECENCY_MS = 15 * 60 * 1000;

// Epsilon for genuine concurrent collisions: concurrent same-nonce invocations
// land within seconds of each other, while sequential nonce reuses (a replayed
// command line, a reused query-file path) are typically minutes or more apart.
const INVOCATION_COLLISION_MS = 10_000;

interface InvocationResolveOptions {
  nowMs?: number;
  recencyMs?: number;
  collisionMs?: number;
}

// Resolve the session that invoked this query via a unique nonce observed in
// the transcript (the --nonce token for --search; for --query the as-typed
// file path, falling back to the script content, which heredoc/Write tool-call
// records carry verbatim even when the path hides behind a shell variable).
// Every provider writes the tool-call record before the tool
// finishes, so once the nonce reaches the index it identifies the invoking
// session. Both legs are bounded to the last INVOCATION_RECENCY_MS (see
// above), which keeps weeks-old fixed-path reuse out of the candidate set and
// makes cross-leg timestamps comparable. Candidates are tried in order and the
// first one with any match resolves.
//
// The invoking record is always written "now", so matches far apart in time
// are unrelated history, not ambiguity: each session tracks its newest
// matching record and the overall newest wins. Two newest records within
// INVOCATION_COLLISION_MS of each other are a genuine concurrent collision
// and resolve to null (honest unknown), as does zero matches or an
// unparseable timestamp. Newest-wins also fixes a false-poisoning case: a
// session merely QUOTING an obelisk command in message text (not executing
// it) is older than the real execution and loses naturally. This is a
// single-shot lookup against one snapshot; freshness retries live in
// resolveInvokingSessionIdWithWait below.
export function resolveInvokingSessionId(
  db: SqliteDb,
  nonce: string | readonly (string | { value: string; strict?: boolean })[] | null | undefined,
  opts: InvocationResolveOptions = {},
): string | null {
  const raw = Array.isArray(nonce) ? nonce : [nonce];
  for (const entry of raw) {
    const candidate = typeof entry === 'string' ? { value: entry } : entry;
    if (!candidate?.value) continue;
    const hit = resolveSingleInvocationNonce(db, candidate.value, opts, candidate.strict === true);
    if (hit) return hit;
  }
  return null;
}

function resolveSingleInvocationNonce(
  db: SqliteDb,
  nonce: string,
  { nowMs = Date.now(), recencyMs = INVOCATION_RECENCY_MS, collisionMs = INVOCATION_COLLISION_MS }: InvocationResolveOptions,
  strict = false,
): string | null {
  // The query path is read-only and may face a partially built index (for
  // example only index_state exists while a writer lease is held). A missing
  // schema simply means the nonce cannot resolve: honest unknown.
  const indexedTables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE name IN ('messages_fts', 'messages', 'tool_calls')").all()
      .map(row => row.name),
  );
  const cutoff = new Date(nowMs - recencyMs).toISOString();
  // session_id → newest matching record timestamp (ISO-8601 text).
  const newestBySession = new Map<string, string>();
  const track = (sessionId: unknown, timestamp: unknown): void => {
    if (typeof sessionId !== 'string' || typeof timestamp !== 'string') return;
    const prev = newestBySession.get(sessionId);
    if (prev === undefined || timestamp > prev) newestBySession.set(sessionId, timestamp);
  };
  // FTS narrows to candidate messages; exact containment then filters out
  // tokenizer false positives (hyphenated nonces are split into tokens).
  const ftsQuery = (nonce.match(/[\p{Letter}\p{Number}]+/gu) || [])
    .slice(0, 12)
    .map(token => `"${token}"`)
    .join(' ');
  if (ftsQuery && indexedTables.has('messages_fts') && indexedTables.has('messages')) {
    const rows = db.prepare(`
      SELECT m.session_id AS session_id, m.text AS text, m.timestamp AS timestamp
      FROM messages_fts mf JOIN messages m ON m.uuid = mf.uuid
      WHERE mf.text MATCH ? AND m.timestamp >= ?
    `).all(ftsQuery, cutoff);
    for (const row of rows) {
      if (typeof row.text === 'string' && row.text.includes(nonce)) track(row.session_id, row.timestamp);
    }
  }
  // The obelisk command line lands in tool_calls.input_json for providers that
  // record tool input separately from message text. The LIKE scan is bounded
  // to recent rows via the joined message timestamp (ISO-8601 text, so a
  // lexicographic cutoff is valid). CROSS JOIN forces the planner to drive
  // from messages (idx_messages_time) and probe tool_calls by message_uuid;
  // a plain JOIN lets SQLite drive from a 150k-row tool_calls scan instead.
  if (indexedTables.has('tool_calls') && indexedTables.has('messages')) {
    // input_json is JSON-encoded, so a nonce containing JSON-escaped
    // characters (notably backslashes in Windows paths) is stored in escaped
    // form; match both the raw and the JSON-escaped spelling.
    const likePattern = (value: string): string => `%${value.replace(/[\\%_]/g, '\\$&')}%`;
    const jsonEscaped = JSON.stringify(nonce).slice(1, -1);
    const patterns = jsonEscaped === nonce ? [likePattern(nonce)] : [likePattern(nonce), likePattern(jsonEscaped)];
    const likeClause = patterns.map(() => "tc.input_json LIKE ? ESCAPE '\\'").join(' OR ');
    const toolRows = db.prepare(`
      SELECT tc.session_id AS session_id, m.timestamp AS timestamp
      FROM messages m CROSS JOIN tool_calls tc ON tc.message_uuid = m.uuid
      WHERE m.timestamp >= ? AND (${likeClause})
    `).all(cutoff, ...patterns);
    for (const row of toolRows) {
      track(row.session_id, row.timestamp);
    }
  }
  if (newestBySession.size === 0) return null;
  if (strict) {
    // Content-derived candidates are not unique by construction (boilerplate
    // queries recur across sessions), so newest-wins is not enough. Resolve
    // only when exactly one recent session matches AND that session itself
    // holds a recent CLI invocation record — the invoker's transcript always
    // contains both the file write and the `obelisk --query` call, while a
    // stranger who merely wrote or quoted the same content does not invoke.
    // Zero or multiple eligible sessions are honest null, never a guess.
    const invokers = recentCliInvokerSessions(db, cutoff, indexedTables);
    const eligible = [...newestBySession.keys()].filter(id => invokers.has(id));
    return eligible.length === 1 ? eligible[0] : null;
  }
  const ranked = [...newestBySession.entries()]
    .map(([sessionId, timestamp]) => ({ sessionId, ms: Date.parse(timestamp) }))
    .sort((a, b) => b.ms - a.ms);
  // An unparseable timestamp makes ordering unreliable: lean null.
  if (ranked.some(r => Number.isNaN(r.ms))) return null;
  if (ranked.length > 1 && ranked[0].ms - ranked[1].ms <= collisionMs) return null;
  return ranked[0].sessionId;
}

// `DISTINCT session_id` makes an index ordered by session_id look attractive,
// so the planner picks idx_messages_session and scans every row of `messages`
// — a cost proportional to total history rather than to the recency window
// (#220: ~37s per `--query` call on a 4.7GB index). Callers collect into a
// Set, so deduplicating in SQL buys nothing; without it the planner drives
// from idx_messages_time and the scan stays bounded by the window. The
// tool_calls leg avoids the same trap with CROSS JOIN.
export const RECENT_CLI_INVOKER_MESSAGES_SQL = `
      SELECT session_id FROM messages
      WHERE timestamp >= ? AND (text LIKE ? OR text LIKE ?)
    `;

// Sessions holding a recent record of an actual CLI invocation (`obelisk
// --query ...` / `obelisk --search ...` in a tool-call command line or message
// text). Bounded to the same recency window as the nonce legs.
function recentCliInvokerSessions(
  db: SqliteDb,
  cutoff: string,
  indexedTables: Set<string>,
): Set<string> {
  const invokers = new Set<string>();
  const patterns = ['%obelisk --%', '%obelisk.js --%'];
  if (indexedTables.has('tool_calls') && indexedTables.has('messages')) {
    const rows = db.prepare(`
      SELECT DISTINCT tc.session_id AS session_id
      FROM messages m CROSS JOIN tool_calls tc ON tc.message_uuid = m.uuid
      WHERE m.timestamp >= ? AND (tc.input_json LIKE ? OR tc.input_json LIKE ?)
    `).all(cutoff, ...patterns);
    for (const row of rows) {
      if (typeof row.session_id === 'string') invokers.add(row.session_id);
    }
  }
  if (indexedTables.has('messages')) {
    const rows = db.prepare(RECENT_CLI_INVOKER_MESSAGES_SQL).all(cutoff, ...patterns);
    for (const row of rows) {
      if (typeof row.session_id === 'string') invokers.add(row.session_id);
    }
  }
  return invokers;
}

// Poll bounds for the nonce freshness fallback. The poll runs only when the
// incremental recovery build loses the writer lease (writer_busy); the cap
// gives a concurrent build — the daemon's watcher-driven build (bounded
// batching: ~250 ms trailing debounce, 0.5 s stability, 1.5 s max wait) —
// time to publish the nonce. Cold-build cost on large corpora is a separate
// concern tracked in #105.
const INVOCATION_POLL_INTERVAL_MS = 300;
const INVOCATION_POLL_CAP_MS = 4000;

interface InvocationWaitOptions {
  openRead?: () => SqliteDb;
  build?: () => unknown;
  pollIntervalMs?: number;
  pollCapMs?: number;
  resolveOpts?: InvocationResolveOptions;
}

// Block the current thread; the sync searchText path cannot await.
function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // If synchronous sleeping is unavailable, the deadline below still bounds
    // the poll loop.
  }
}

// Resolve the invoking session, closing the index-freshness gap first: the
// pre-query refresh skips when a recent build or the app daemon owns writes,
// so the current invocation's tool-call record may not be indexed yet. On a
// first miss, run one incremental recovery build that bypasses both the
// recent-build debounce and — as a narrow carve-out (ADR 0006 amendment) —
// daemon policy ownership. The carve-out is incremental-only: it runs against
// an already-initialized index and never performs schema setup, which stays
// read-only under a fresh daemon heartbeat. The writer lease remains the sole
// arbitrator: if another writer holds it, the build skips with writer_busy and
// the poll loop below waits for that writer (the daemon or a concurrent
// agent's build) to publish the nonce. Still unresolved after the cap is
// honest null. Queries without a nonce or with an immediate hit pay zero
// added latency.
export function resolveInvokingSessionIdWithWait(
  nonce: string | readonly (string | { value: string; strict?: boolean })[] | null | undefined,
  providerRegistry: ProviderRegistry,
  {
    openRead = openReadDb,
    // LOCAL（不上游）：OBELISK_NONCE_RECOVERY=poll 时 recovery build 仍受 daemon
    // 所有权约束——心跳新鲜则快速 skip（daemon_active），只留下方有界 poll，不再
    // 在查询进程内跑全量增量 build（本机 corpus 一次 ~50s）。env 未设或心跳过期
    // 时维持上游 ADR 0006 carve-out 原行为。默认值由 CLI wrapper 注入。
    build = () => buildIndex({
      ignoreRecentBuild: true,
      ignoreDaemonOwnership: process.env.OBELISK_NONCE_RECOVERY !== 'poll',
      providerRegistry,
      // This freshness build is also a full-inventory pass and the CLI-only
      // user's reconciliation; verify prefixes rather than trusting
      // cooperative checkpoints (RFC #172).
      readMode: 'strict',
    }),
    pollIntervalMs = INVOCATION_POLL_INTERVAL_MS,
    pollCapMs = INVOCATION_POLL_CAP_MS,
    resolveOpts,
  }: InvocationWaitOptions = {},
): string | null {
  const candidates = (Array.isArray(nonce) ? nonce : [nonce])
    .filter(c => Boolean(typeof c === 'string' ? c : c?.value));
  if (candidates.length === 0) return null;
  // Open a fresh read snapshot per attempt: another writer (the daemon or a
  // concurrent agent's build) may publish a newer index between ticks.
  const tryResolve = (): string | null => {
    const db = openRead();
    try {
      return resolveInvokingSessionId(db, candidates, resolveOpts);
    } finally {
      db.close();
    }
  };
  const schemaReady = (): boolean => {
    const db = openRead();
    try {
      const tablesReady = db.prepare(
        "SELECT COUNT(*) AS c FROM sqlite_master WHERE name IN ('messages_fts', 'messages', 'tool_calls')",
      ).get()?.c === 3;
      if (!tablesReady) return false;
      // The carve-out build must not perform a schema upgrade: migrating a
      // legacy schema under a fresh daemon heartbeat remains daemon-owned
      // (ADR 0006). Unreadable migration state also fails closed.
      try {
        return !coreSchemaNeedsMigration(db);
      } catch {
        return false;
      }
    } finally {
      db.close();
    }
  };
  const immediate = tryResolve();
  if (immediate) return immediate;
  if (schemaReady()) {
    reportIndexIssues(build());
    const afterBuild = tryResolve();
    if (afterBuild) return afterBuild;
  }
  const deadline = Date.now() + pollCapMs;
  while (Date.now() < deadline) {
    sleepSync(pollIntervalMs);
    const hit = tryResolve();
    if (hit) return hit;
  }
  // LOCAL（不上游）：poll 模式下耗尽 cap 意味着"我们把索引让给了 daemon，而它在
  // 预算内没追上"。此前这件事对调用方完全不可见——只看到这次查询慢了四秒，既不知道
  // 那四秒在等什么，也不知道等失败了，于是分不清"历史里没有"与"还没索引到"。
  // 只在 poll 门控下说：未设该 env 时走的是上游自建路径，耗尽 cap 的含义不同，
  // 保持上游的静默行为。
  if (process.env.OBELISK_NONCE_RECOVERY === 'poll') reportInvocationWaitExhausted(pollCapMs);
  return null;
}

// stdout carries the query result, so the notice goes to stderr.
function reportInvocationWaitExhausted(capMs: number): void {
  process.stderr.write(
    `obelisk: index did not catch up within ${capMs}ms; the newest turns of this session may be missing from these results — re-run the query to pick them up\n`,
  );
}

interface SearchRefreshOptions {
  // false = `--no-refresh`: skip the pre-query index refresh and read the
  // committed index as-is. Interactive hosts would rather see a slightly stale
  // index than pay a build per keystroke (ADR 0019).
  refresh?: boolean;
}

// Open the committed index read-only without creating or migrating it.
function openCommittedIndex(): ReturnType<typeof openReadDb> {
  if (!existsSync(DB_PATH)) {
    throw new Error(
      `Obelisk index not found at ${DB_PATH}; --no-refresh reads the committed index without building it. Run \`obelisk --build\` first.`,
    );
  }
  return openReadDb();
}

// A read-only open cannot migrate, so an old-schema index must say what to do
// instead of surfacing a raw "no such column".
function rethrowForCommittedIndex(db: SqliteDb, error: unknown): never {
  if (coreSchemaNeedsMigration(db)) {
    throw new Error(`Obelisk index at ${DB_PATH} needs a schema upgrade before it can be searched without refresh; run \`obelisk --build\` first.`);
  }
  throw error;
}

// FTS search over indexed message text. Refreshes the index, then queries.
export function searchText(
  text: string,
  opts?: Record<string, unknown>,
  invocation?: InvocationOptions,
  { refresh = true }: SearchRefreshOptions = {},
): unknown {
  if (!refresh) {
    const db = openCommittedIndex();
    try {
      try {
        return createQueryApi(db).search(text, opts);
      } catch (error) {
        return rethrowForCommittedIndex(db, error);
      }
    } finally {
      db.close();
    }
  }
  const { providerRegistry, invocationWaitOptions } = refreshQueryIndex();
  const invokingSessionId = resolveInvokingSessionIdWithWait(invocation?.invocationNonce, providerRegistry, invocationWaitOptions);
  // Query against a freshly opened snapshot so results reflect the latest
  // published index.
  const db = openReadDb();
  try {
    try {
      return createQueryApi(db, { providerRegistry, invokingSessionId }).search(text, opts);
    } catch (error) {
      return rethrowUnlessSchemaBlocked(error);
    }
  } finally {
    db.close();
  }
}

// Session-level FTS search for host integrations (`--search-sessions`). Same
// refresh / read-only open / schema-blocked handling as searchText, but no
// invoking-session nonce: a host search is not an agent looking at its own history.
export function searchSessionsText(
  text: string,
  opts?: Record<string, unknown>,
  { refresh = true }: SearchRefreshOptions = {},
): unknown {
  if (!refresh) {
    const db = openCommittedIndex();
    try {
      try {
        return createQueryApi(db).searchSessions(text, opts);
      } catch (error) {
        return rethrowForCommittedIndex(db, error);
      }
    } finally {
      db.close();
    }
  }
  const { providerRegistry } = refreshQueryIndex();
  const db = openReadDb();
  try {
    try {
      return createQueryApi(db, { providerRegistry }).searchSessions(text, opts);
    } catch (error) {
      return rethrowUnlessSchemaBlocked(error);
    }
  } finally {
    db.close();
  }
}

export const SEARCH_SESSIONS_PROTOCOL = 1;

export interface IndexStatus {
  generation: number;
  lastBuildAt: string | null;
  tokenizer: string;
  sessionsBySource: Record<string, number>;
}

function tableColumns(db: SqliteDb, table: string): string[] {
  return db.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name));
}

// Read-only status of the committed index. Never builds, migrates, or creates
// the index file: a host calls this to decide whether searching is worthwhile.
export function indexStatus(): IndexStatus {
  // OBELISK_FTS_TOKENIZER only describes an index that does not exist yet, so it
  // is resolved (and an invalid value rejected) only then: a stray value must not
  // break status for an index that already records its tokenizer.
  const configuredTokenizer = () => resolveFtsTokenizer() ?? 'unicode61';
  if (!existsSync(DB_PATH)) {
    return { generation: 0, lastBuildAt: null, tokenizer: configuredTokenizer(), sessionsBySource: {} };
  }
  const db = openReadDb();
  try {
    const hasIndexState = tableColumns(db, 'index_state').length > 0;
    const generation = hasIndexState ? readIndexGeneration(db) : 0;
    const build = hasIndexState
      ? db.prepare("SELECT mtime FROM index_state WHERE jsonl_path='__last_build__'").get()
      : undefined;
    const builtAt = build ? new Date(Number(build.mtime)) : null;
    const lastBuildAt = builtAt && Number.isFinite(builtAt.getTime()) ? builtAt.toISOString() : null;

    const ftsSql = db.prepare("SELECT sql FROM sqlite_master WHERE name='messages_fts'").get();
    const tokenizer = typeof ftsSql?.sql === 'string' ? currentTokenizer(ftsSql.sql) : configuredTokenizer();

    const sessionColumns = tableColumns(db, 'sessions');
    const sourceExpr = sessionColumns.includes('source') ? "COALESCE(source, 'claude')" : "'claude'";
    const sessionsBySource: Record<string, number> = {};
    if (sessionColumns.length > 0) {
      for (const row of db.prepare(`SELECT ${sourceExpr} AS source, count(*) AS n FROM sessions GROUP BY 1`).all()) {
        sessionsBySource[String(row.source)] = Number(row.n);
      }
    }
    return { generation, lastBuildAt, tokenizer, sessionsBySource };
  } finally {
    db.close();
  }
}

export interface SerializedWatchTarget {
  kind: 'tree' | 'file';
  path: string;
  providers: string[];
  fileNames?: string[];
  hasMatcher?: boolean;
}

export interface WatchTargetsReport {
  version: number;
  platform: NodeJS.Platform;
  dbPath: string;
  writerLockPath: string;
  trees: Omit<SerializedWatchTarget, 'kind'>[];
  files: Omit<SerializedWatchTarget, 'kind'>[];
}

// Read-only effective watcher target configuration for external daemon shells.
export function watchTargets(): WatchTargetsReport {
  const settings = readPersistedProviderSettings();
  if (!settings.ok) {
    throw new Error(settings.error ?? 'Obelisk settings are unreadable');
  }
  const runtime = createConfiguredBuiltinProviderRuntime(settings.settings, {
    openCopilotChronicle: openCopilotChronicleWithNodeSqlite,
    openHermesStore: openHermesStoreWithNodeSqlite,
    openOpencodeDatabase: openOpencodeDatabaseWithNodeSqlite,
  });
  const providersByKey = new Map<string, string[]>();
  for (const provider of runtime.registry.list()) {
    const root = runtime.roots[provider.name] ?? provider.descriptor.defaultRoot;
    for (const target of provider.watchTargets(root)) {
      const key = `${target.kind}:${target.path}`;
      const list = providersByKey.get(key) ?? [];
      if (!list.includes(provider.name)) list.push(provider.name);
      providersByKey.set(key, list);
    }
  }
  const merged = runtime.registry.watchTargets(runtime.roots);
  const trees: Omit<SerializedWatchTarget, 'kind'>[] = [];
  const files: Omit<SerializedWatchTarget, 'kind'>[] = [];
  for (const target of merged) {
    const key = `${target.kind}:${target.path}`;
    const item = {
      path: target.path,
      providers: providersByKey.get(key) ?? [],
      ...(target.fileNames ? { fileNames: [...target.fileNames] } : {}),
      ...(typeof target.matches === 'function' ? { hasMatcher: true } : {}),
    };
    if (target.kind === 'tree') trees.push(item);
    else files.push(item);
  }
  return {
    version: 1,
    platform: process.platform,
    dbPath: DB_PATH,
    writerLockPath: writerLockPathFor(DB_PATH),
    trees,
    files,
  };
}

// Execute a read-only CodeAct query script and resolve its returned value.
export async function executeQuery(scriptContent: string, invocation?: InvocationOptions): Promise<unknown> {
  const { providerRegistry, invocationWaitOptions } = refreshQueryIndex();
  const invokingSessionId = resolveInvokingSessionIdWithWait(invocation?.invocationNonce, providerRegistry, invocationWaitOptions);
  const db = openReadDb();
  try {
    try {
      return await runCodeActScript(createQueryApi(db, { providerRegistry, invokingSessionId }), scriptContent);
    } catch (error) {
      return rethrowUnlessSchemaBlocked(error);
    }
  } finally {
    db.close();
  }
}

// Execute a memory-mutation CodeAct script (remember/forget only).
// Memory writes are independent of index writes by design: no settings read,
// no pre-write index build, no daemon-ownership check, no writer lease. The
// memories table is untouched by index builds (force rebuilds included), each
// mutation is a single short retryable write transaction, and concurrent
// attunes cannot collide logically — remember() generates unique ids and
// forget() is idempotent (ADR 0006 amendment).
export async function executeAttune(scriptContent: string): Promise<unknown> {
  const db = openAttuneDb();
  try {
    const txDb = nodeSqliteTransactionAdapter(db);
    const runMutation = <T>(work: () => T): T => runRetryableWriteTransaction(
      txDb,
      work,
      { label: 'attune' },
      // The connection's busy_timeout is short (250 ms, per ADR 0006), so a
      // contended BEGIN fails fast and this layer owns the waiting. The 5 s
      // budget is the real bound; maxAttempts just has to be large enough not
      // to cap it first (each cycle costs ~250 ms timeout + growing backoff).
      { retryOnBeginBusy: true, budgetMs: 5000, retryDelayMs: 100, maxAttempts: 10 },
    );
    // Verify the recall half of the memory layer (FTS + triggers) actually
    // works before accepting mutations. The probe runs inside the same
    // retryable transaction wrapper, so lock contention is waited out by the
    // same budget instead of failing the open with a misleading error.
    runMutation(() => probeAttuneMemoryLayer(db));
    return await runCodeActScript(createAttuneApi(db, runMutation), scriptContent);
  } finally {
    db.close();
  }
}
