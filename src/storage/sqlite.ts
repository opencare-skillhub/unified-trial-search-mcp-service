import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { CanonicalTrialRecord } from '../core/types.js';

export interface TrialRepository {
  upsert(record: CanonicalTrialRecord): void;
  search(keyword?: string, limit?: number): CanonicalTrialRecord[];
  get(id: string): CanonicalTrialRecord | undefined;
}

export function initTrialDatabase(file: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS trials (record_id TEXT PRIMARY KEY, source_id TEXT NOT NULL, payload TEXT NOT NULL, content_hash TEXT, updated_at TEXT NOT NULL); CREATE INDEX IF NOT EXISTS idx_trials_source ON trials(source_id);`);
  db.close();
}

export class SqliteTrialRepository implements TrialRepository {
  private readonly db: DatabaseSync;
  constructor(file: string) { this.db = new DatabaseSync(file); }
  close(): void { this.db.close(); }
  upsert(record: CanonicalTrialRecord): void {
    this.db.prepare(`INSERT INTO trials(record_id,source_id,payload,content_hash,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(record_id) DO UPDATE SET payload=excluded.payload,content_hash=excluded.content_hash,updated_at=excluded.updated_at`).run(record.recordId, record.source.id, JSON.stringify(record), record.provenance.contentHash ?? null, new Date().toISOString());
  }
  search(keyword = '', limit = 50): CanonicalTrialRecord[] {
    const rows = this.db.prepare(`SELECT payload FROM trials WHERE (? = '' OR lower(payload) LIKE lower(?)) ORDER BY updated_at DESC LIMIT ?`).all(keyword, `%${keyword}%`, Math.max(1, Math.min(limit, 500))) as Array<{payload:string}>;
    return rows.map(row => JSON.parse(row.payload) as CanonicalTrialRecord);
  }
  get(id: string): CanonicalTrialRecord | undefined {
    const row = this.db.prepare('SELECT payload FROM trials WHERE record_id = ?').get(id) as {payload:string}|undefined;
    return row ? JSON.parse(row.payload) as CanonicalTrialRecord : undefined;
  }
}
