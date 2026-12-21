import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { CanonicalTrialRecord } from '../core/types.js';

export interface TrialRepository {
  upsert(record: CanonicalTrialRecord): { changed: boolean; contentHash: string };
  search(keyword?: string, limit?: number): CanonicalTrialRecord[];
  get(id: string): CanonicalTrialRecord | undefined;
  count(): number;
  sourceCounts(): Array<{ sourceId: string; count: number }>;
  syncRuns(limit?: number): Array<Record<string, unknown>>;
}

export function initTrialDatabase(file: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS trials (record_id TEXT PRIMARY KEY, source_id TEXT NOT NULL, payload TEXT NOT NULL, content_hash TEXT, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_trials_source ON trials(source_id);
    CREATE TABLE IF NOT EXISTS trial_versions (id INTEGER PRIMARY KEY AUTOINCREMENT, record_id TEXT NOT NULL, content_hash TEXT NOT NULL, payload TEXT NOT NULL, observed_at TEXT NOT NULL, UNIQUE(record_id, content_hash));
    CREATE TABLE IF NOT EXISTS sync_runs (run_id TEXT PRIMARY KEY, source_id TEXT, scope TEXT, status TEXT NOT NULL, records_seen INTEGER NOT NULL DEFAULT 0, records_changed INTEGER NOT NULL DEFAULT 0, started_at TEXT NOT NULL, finished_at TEXT NOT NULL, error TEXT);`);
  db.close();
}

export class SqliteTrialRepository implements TrialRepository {
  private readonly db: DatabaseSync;
  constructor(file: string) { initTrialDatabase(file); this.db = new DatabaseSync(file); }
  close(): void { this.db.close(); }
  upsert(record: CanonicalTrialRecord): { changed: boolean; contentHash: string } {
    const payload = JSON.stringify(record);
    const stable = JSON.parse(payload) as CanonicalTrialRecord;
    if (stable.provenance) {
      delete stable.provenance.retrievedAt;
      delete stable.provenance.indexedAt;
      delete stable.provenance.scrapedAt;
      delete stable.provenance.contentHash;
    }
    const contentHash = record.provenance.contentHash ?? crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex');
    const old = this.db.prepare('SELECT content_hash FROM trials WHERE record_id = ?').get(record.recordId) as {content_hash?: string}|undefined;
    const changed = old?.content_hash !== contentHash;
    if (changed) {
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO trials(record_id,source_id,payload,content_hash,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(record_id) DO UPDATE SET payload=excluded.payload,content_hash=excluded.content_hash,updated_at=excluded.updated_at`).run(record.recordId, record.source.id, payload, contentHash, now);
      this.db.prepare('INSERT OR IGNORE INTO trial_versions(record_id,content_hash,payload,observed_at) VALUES(?,?,?,?)').run(record.recordId, contentHash, payload, now);
    }
    return { changed, contentHash };
  }
  search(keyword = '', limit = 50): CanonicalTrialRecord[] {
    const rows = this.db.prepare(`SELECT payload FROM trials WHERE (? = '' OR lower(payload) LIKE lower(?)) ORDER BY updated_at DESC LIMIT ?`).all(keyword, `%${keyword}%`, Math.max(1, Math.min(limit, 500))) as Array<{payload:string}>;
    return rows.map(row => JSON.parse(row.payload) as CanonicalTrialRecord);
  }
  get(id: string): CanonicalTrialRecord | undefined { const row = this.db.prepare('SELECT payload FROM trials WHERE record_id = ?').get(id) as {payload:string}|undefined; return row ? JSON.parse(row.payload) as CanonicalTrialRecord : undefined; }
  count(): number { return Number((this.db.prepare('SELECT COUNT(*) AS count FROM trials').get() as {count:number}).count); }
  sourceCounts(): Array<{sourceId:string;count:number}> { return (this.db.prepare('SELECT source_id AS sourceId, COUNT(*) AS count FROM trials GROUP BY source_id ORDER BY source_id').all() as Array<{sourceId:string;count:number}>).map(row => ({ sourceId: row.sourceId, count: Number(row.count) })); }
  syncRuns(limit = 20): Array<Record<string, unknown>> { return this.db.prepare('SELECT * FROM sync_runs ORDER BY started_at DESC LIMIT ?').all(Math.max(1, Math.min(limit,100))) as Array<Record<string, unknown>>; }
  recordSyncRun(input: {runId?:string; sourceId?:string; scope?:string; status:string; recordsSeen:number; recordsChanged:number; startedAt:string; finishedAt?:string; error?:string}): void {
    this.db.prepare('INSERT OR REPLACE INTO sync_runs(run_id,source_id,scope,status,records_seen,records_changed,started_at,finished_at,error) VALUES(?,?,?,?,?,?,?,?,?)').run(input.runId ?? crypto.randomUUID(), input.sourceId ?? null, input.scope ?? null, input.status, input.recordsSeen, input.recordsChanged, input.startedAt, input.finishedAt ?? new Date().toISOString(), input.error ?? null);
  }
}
