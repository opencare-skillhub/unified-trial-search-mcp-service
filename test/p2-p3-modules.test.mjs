import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { load } from './helpers.mjs';

test('P2 sync state is atomic and idempotent on replay', async () => {
  const { SyncStateStore } = await load('core/sync-state.js');
  const root = await mkdtemp(path.join(os.tmpdir(), 'unified-sync-'));
  const store = new SyncStateStore(root);
  const input = { sourceId: 'ctv', scope: 'pdac', schemaVersion: '1', baselineComplete: true, cursor: 'c1', records: [{ id: 'UTN1', contentHash: 'h1' }] };
  const first = await store.commit(input);
  const second = await store.commit(input);
  assert.equal(first.eventCreated, true);
  assert.equal(second.eventCreated, false);
  assert.equal(second.state.events.length, 1);
  assert.match(await readFile(path.join(root, 'ctv--pdac.json'), 'utf8'), /baselineComplete/);
});

test('P3 resolution only creates review candidates from strong identifiers', async () => {
  const { buildResolutionCandidates } = await load('core/entity-resolution.js');
  const base = (recordId, source, protocolNumbers) => ({ recordId, source: { id: source, label: source, sourceRecordId: recordId }, registryNumbers: [{ registry: source, value: recordId }], protocolNumbers, provenance: { rawEvidenceRefs: [], piiLevel: 'none_known' } });
  const candidates = buildResolutionCandidates([base('A', 'ctgov', ['ABC-1234']), base('B', 'chinadrugtrials', ['abc 1234']), base('C', 'centerwatch', ['different'])]);
  assert.equal(candidates.length, 1);
  assert.deepEqual(candidates[0].evidence, ['normalized_protocol_number']);
  assert.equal(candidates[0].decision, 'pending');
});
