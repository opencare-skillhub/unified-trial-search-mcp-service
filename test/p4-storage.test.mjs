import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { load } from './helpers.mjs';

test('P4 SQLite repository versions only changed records and exposes stats', async () => {
  const { SqliteTrialRepository } = await load('storage/sqlite.js');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'unified-p4-'));
  const repo = new SqliteTrialRepository(path.join(dir, 'trials.db'));
  const record = { recordId:'ctgov:NCT-P4', source:{id:'ctgov',label:'NCT',sourceRecordId:'NCT-P4'}, registryNumbers:[], title:'RASolute 304', provenance:{rawEvidenceRefs:[],piiLevel:'none_known'} };
  assert.equal(repo.upsert(record).changed, true);
  assert.equal(repo.upsert(record).changed, false);
  assert.equal(repo.count(), 1);
  assert.deepEqual(repo.sourceCounts(), [{sourceId:'ctgov',count:1}]);
  assert.equal(repo.search('rasolute')[0].recordId, 'ctgov:NCT-P4');
  repo.close();
});
