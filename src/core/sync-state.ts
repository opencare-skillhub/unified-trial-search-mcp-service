/** Durable, idempotent maintenance state for source/scope pairs (P2). */
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import type { SourceId } from './types.js';

export interface SyncRecordVersion { id: string; contentHash?: string; }
export interface SyncCommit {
  sourceId: SourceId; scope: string; schemaVersion: string;
  coverageWindow?: { from?: string; to?: string };
  baselineComplete: boolean; cursor?: string;
  records?: SyncRecordVersion[];
}
export interface SyncState {
  sourceId: SourceId; scope: string; schemaVersion: string;
  coverageWindow?: { from?: string; to?: string };
  baselineComplete: boolean; cursor?: string;
  lastSuccessfulAt?: string; lastEventHash?: string;
  events: Array<{ hash: string; at: string; changed: number; recordCount: number }>;
}
export interface SyncCommitResult { state: SyncState; eventCreated: boolean; eventHash: string; }

export class SyncStateStore {
  constructor(private readonly root: string) {}
  private file(sourceId: SourceId, scope: string): string {
    const safe = scope.replace(/[^a-zA-Z0-9_.-]+/g, '_');
    return path.join(this.root, `${sourceId}--${safe}.json`);
  }
  async commit(input: SyncCommit): Promise<SyncCommitResult> {
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    const versions = [...(input.records ?? [])].sort((a, b) => a.id.localeCompare(b.id));
    const eventHash = createHash('sha256').update(JSON.stringify({
      sourceId: input.sourceId, scope: input.scope, schemaVersion: input.schemaVersion,
      coverageWindow: input.coverageWindow ?? null, cursor: input.cursor ?? null, records: versions,
    })).digest('hex');
    let state: SyncState;
    try { state = JSON.parse(await fs.readFile(this.file(input.sourceId, input.scope), 'utf8')) as SyncState; }
    catch { state = { sourceId: input.sourceId, scope: input.scope, schemaVersion: input.schemaVersion, baselineComplete: false, events: [] }; }
    const eventCreated = state.lastEventHash !== eventHash;
    const now = new Date().toISOString();
    if (eventCreated) {
      state.events = [...(state.events ?? []), { hash: eventHash, at: now, changed: versions.length, recordCount: versions.length }].slice(-200);
      state.lastEventHash = eventHash;
    }
    state.schemaVersion = input.schemaVersion;
    state.coverageWindow = input.coverageWindow;
    state.baselineComplete = input.baselineComplete;
    if (input.cursor !== undefined) state.cursor = input.cursor;
    state.lastSuccessfulAt = now;
    const target = this.file(input.sourceId, input.scope);
    const tmp = `${target}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    await fs.rename(tmp, target);
    return { state, eventCreated, eventHash };
  }
}
