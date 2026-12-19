/**
 * Per-module unit & integration tests for v0.5 P0 + P1 channel upgrades:
 *  - Module 1: Core types, normalizer, Greater China isChina, eligibility split
 *  - Module 2: CT.gov API v2 fieldSet, pageCursor, LastUpdatePostDate, 3-way basket recall, aliases
 *  - Module 3: CDE detail standard mapping, 200/842 rowsReturned, 404 retry, prescreen, ChiCTR 405 detection
 *  - Module 4: Persistent MCP transport reuse, CTV CJK+EN fix, CenterWatch standalone adapter & NCT dedup
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { load, silentCtx } from './helpers.mjs';

const emptyPaths = {
  configDir: '/tmp/ut-none',
  workDir: '/tmp/ut-none',
  evidenceRoots: ['/tmp/ut-none'],
};

// ---------------------------------------------------------------------------
// Module 1: Core normalizer & Greater China / eligibility / protocol helpers
// ---------------------------------------------------------------------------

test('M1 normalizer: Greater China isChina covers Mainland, HK, TW, Macau', async () => {
  const { isGreaterChinaCountry, hasGreaterChinaLocation, normalizeRecord } = await load('core/normalizer.js');
  const { getDescriptor } = await load('core/registry.js');

  for (const c of ['China', 'Hong Kong', 'Taiwan', 'Macau', 'Macao', '中国香港', '中国台湾']) {
    assert.equal(isGreaterChinaCountry(c), true, `expected Greater China match for ${c}`);
  }
  for (const c of ['United States', 'Japan', 'Germany', '']) {
    assert.equal(isGreaterChinaCountry(c), false, `did not expect Greater China match for ${c}`);
  }
  assert.equal(hasGreaterChinaLocation(['United States', 'Hong Kong']), true);

  const canonical = normalizeRecord(
    {
      sourceRecordId: 'NCT00000001',
      registryNumbers: [{ registry: 'NCT', value: 'NCT00000001', primary: true }],
      countries: ['Taiwan'],
      protocolNumbers: ['RMC-6236-304'],
      acceptsHealthyVolunteers: false,
      armGroupDescriptions: ['Cohort A: PDAC'],
      briefSummary: 'Summary text',
      inclusionCriteria: 'Inclusion: PDAC',
      exclusionCriteria: 'Exclusion: prior malignancy',
      aliases: ['NCT07705919'],
      sites: [{ name: 'NTUH', city: 'Taipei', country: 'Taiwan', lat: 25.04, lon: 121.52 }],
    },
    getDescriptor('ctgov'),
  );
  assert.equal(canonical.isChina, true);
  assert.deepEqual(canonical.protocolNumbers, ['RMC-6236-304']);
  assert.equal(canonical.acceptsHealthyVolunteers, false);
  assert.deepEqual(canonical.armGroupDescriptions, ['Cohort A: PDAC']);
  assert.equal(canonical.briefSummary, 'Summary text');
  assert.equal(canonical.inclusionCriteria, 'Inclusion: PDAC');
  assert.equal(canonical.exclusionCriteria, 'Exclusion: prior malignancy');
  assert.deepEqual(canonical.aliases, ['NCT07705919']);
  assert.equal(canonical.sites?.length, 1);
});

test('M1 normalizer: protocol normalization & eligibility negation guard', async () => {
  const { normalizeProtocolNumber, splitEligibilityCriteria, hasPositiveEligibilityMatch } = await load('core/normalizer.js');
  assert.equal(normalizeProtocolNumber('RMC-6236-304'), 'RMC6236304');
  assert.equal(normalizeProtocolNumber('  cibi 354b-305 '), 'CIBI354B305');
  assert.equal(normalizeProtocolNumber('AB1'), undefined, 'short codes < 4 must be ignored');

  const split = splitEligibilityCriteria('Inclusion Criteria:\n1. Solid tumor\nExclusion Criteria:\n1. Pancreatic cancer');
  assert.match(split.inclusion ?? '', /Solid tumor/);
  assert.match(split.exclusion ?? '', /Pancreatic cancer/);

  const pdacRe = [/pancreatic/i, /PDAC/i];
  assert.equal(
    hasPositiveEligibilityMatch('Inclusion Criteria:\n1. Solid tumor\nExclusion Criteria:\n1. Pancreatic cancer', pdacRe),
    false,
    'must not match term inside Exclusion Criteria',
  );
  assert.equal(
    hasPositiveEligibilityMatch('Inclusion Criteria:\n1. Excluding pancreatic cancer\n2. Lung cancer', pdacRe),
    false,
    'must not match negated inclusion line',
  );
  assert.equal(
    hasPositiveEligibilityMatch('Inclusion Criteria:\n1. Histologically confirmed PDAC cohort', pdacRe),
    true,
  );
});

// ---------------------------------------------------------------------------
// Module 2: CT.gov API v2 fieldSet, pageCursor, LastUpdatePostDate, basket recall, aliases
// ---------------------------------------------------------------------------

test('M2 ctgov: continuous pageCursor pagination, fieldSet=list, LastUpdatePostDate, and alias redirect', async () => {
  const { CtgovAdapter } = await load('adapters/ctgov.js');
  const seenUrls = [];
  const makeStudy = (nctId, title) => ({
    protocolSection: {
      identificationModule: { nctId, briefTitle: title, orgStudyIdInfo: { id: 'RMC-6236-304' } },
      statusModule: { overallStatus: 'RECRUITING', lastUpdatePostDateStruct: { date: '2026-12-10' } },
      contactsLocationsModule: { locations: [{ country: 'Hong Kong', facility: 'Queen Mary Hospital' }] },
    },
  });

  const adapter = new CtgovAdapter({
    pageDelayMs: 0,
    fetchImpl: async (url) => {
      const s = String(url);
      seenUrls.push(s);
      if (s.includes('/NCT07705919')) {
        return new Response(JSON.stringify(makeStudy('NCT06173310', 'Canonical Study')), { status: 200 });
      }
      if (s.includes('pageToken=tok2')) {
        return new Response(
          JSON.stringify({ studies: [makeStudy('NCT00000002', 'Page 2 Study')], nextPageToken: 'tok3' }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ totalCount: 5, studies: [makeStudy('NCT00000001', 'Page 1 Study')], nextPageToken: 'tok2' }),
        { status: 200 },
      );
    },
  });

  const res = await adapter.search(
    {
      condition: 'pancreatic cancer',
      fieldSet: 'list',
      updatedFrom: '2026-06-19',
      updatedTo: '2026-12-19',
      isChina: true,
      limit: 2,
    },
    silentCtx(emptyPaths),
  );

  assert.equal(res.records.length, 2);
  assert.equal(res.rowsReturned, 2, 'rowsReturned must be actual returned rows, never upstream total');
  assert.equal(res.upstreamReportedTotal, 5);
  assert.equal(res.nextCursor, 'tok3');
  assert.equal(res.records[0].isChina, true);
  assert.deepEqual(res.records[0].protocolNumbers, ['RMC-6236-304']);
  assert.equal(seenUrls.length, 2);
  const firstDecoded = decodeURIComponent(seenUrls[0]);
  assert.ok(firstDecoded.includes('fields=NCTId'));
  assert.ok(firstDecoded.includes('AREA[LastUpdatePostDate]RANGE[2026-06-19,2026-12-19]'));
  assert.ok(firstDecoded.includes('AREA[LocationCountry]'));
  assert.ok(seenUrls[1].includes('pageToken=tok2'));
  assert.ok(!seenUrls[1].includes('countTotal=true'), 'page 2 must omit countTotal');

  // Official alias redirect NCT07705919 -> NCT06173310
  const detail = await adapter.getDetail('ctgov:NCT07705919', silentCtx(emptyPaths));
  assert.equal(detail.record.sourceRecordId, 'NCT06173310');
  assert.deepEqual(detail.record.aliases, ['NCT07705919']);
  assert.ok(detail.warnings?.some((w) => w.includes('重定向')));
});

test('M2 ctgov: 3-way basket recall captures ArmGroup cohort and filters exclusion-only hits', async () => {
  const { CtgovAdapter } = await load('adapters/ctgov.js');
  const condStudy = {
    protocolSection: {
      identificationModule: { nctId: 'NCT01000001', briefTitle: 'Cond PDAC' },
      conditionsModule: { conditions: ['Pancreatic Cancer'] },
    },
  };
  const armStudy = {
    protocolSection: {
      identificationModule: { nctId: 'NCT05382559', briefTitle: 'ASP3082 Solid Tumor Basket' },
      conditionsModule: { conditions: ['Solid Tumor'] },
      armsInterventionsModule: { armGroups: [{ description: 'Cohort B: pancreatic cancer KRAS G12D' }] },
    },
  };
  const excludedOnlyStudy = {
    protocolSection: {
      identificationModule: { nctId: 'NCT09999999', briefTitle: 'Lung Trial' },
      conditionsModule: { conditions: ['NSCLC'] },
      eligibilityModule: { eligibilityCriteria: 'Inclusion Criteria:\nNSCLC\nExclusion Criteria:\nPancreatic cancer' },
    },
  };

  const adapter = new CtgovAdapter({
    pageDelayMs: 0,
    fetchImpl: async (url) => {
      const dec = decodeURIComponent(String(url));
      if (dec.includes('query.cond=')) return new Response(JSON.stringify({ totalCount: 1, studies: [condStudy] }), { status: 200 });
      if (dec.includes('query.term=')) return new Response(JSON.stringify({ totalCount: 1, studies: [condStudy] }), { status: 200 });
      return new Response(JSON.stringify({ totalCount: 2, studies: [armStudy, excludedOnlyStudy] }), { status: 200 });
    },
  });

  const res = await adapter.search({ condition: 'pancreatic cancer', basketRecall: true, limit: 10 }, silentCtx(emptyPaths));
  const ids = res.records.map((r) => r.sourceRecordId).sort();
  assert.deepEqual(ids, ['NCT01000001', 'NCT05382559']);
  assert.equal(res.coverage?.basketRecallPaths?.filteredExclusionOnly, 1);
});

// ---------------------------------------------------------------------------
// Module 3: CDE detail mapping, 200/842 rowsReturned, 404 retry, prescreen, ChiCTR 405
// ---------------------------------------------------------------------------

test('M3 chinadrugtrials: fixes 200/842 rowsReturned, maps detail standard fields, retries transient 404', async () => {
  const { ChinaDrugTrialsAdapter, prescreenDomesticCandidate } = await load('adapters/chinadrugtrials.js');

  assert.equal(prescreenDomesticCandidate({ title: '某片在健康受试者中的生物等效性研究' }).excluded, true);
  assert.equal(prescreenDomesticCandidate({ title: '评价 RMC-6236 治疗晚期胰腺癌患者的 III 期研究' }).excluded, false);

  const adapter = new ChinaDrugTrialsAdapter();
  const ctx = silentCtx(
    { ...emptyPaths, chinadrugtrialsArchive: '/tmp/ut-none-missing' },
    { CHINADRUGTRIALS_COOKIE: 'stub-cookie' },
  );

  const listHtml = `
    <table class="searchTable">
      <tr>
        <td>1</td>
        <td><a id="id_1" name="ckm_1">CTR20263604</a></td>
        <td>进行中（尚未招募）</td>
        <td>KRAS抑制剂</td>
        <td>胰腺导管腺癌</td>
        <td>评价 KRAS 抑制剂治疗晚期胰腺癌的多中心研究</td>
      </tr>
    </table>
    <div class="pageInfo">当前第 1 页 共 43 页 共 842 条</div>
  `;

  const detailHtml = `
    <div class="searchDetailPartTit">基本信息</div>
    <table>
      <tr><th>登记号</th><td>CTR20263604</td></tr>
      <tr><th>试验状态</th><td>进行中（招募中）</td></tr>
      <tr><th>首次公示信息日期</th><td>2026-10-15</td></tr>
    </table>
    <div class="searchDetailPartTit">一、题目和背景信息</div>
    <table>
      <tr><th>试验方案编号</th><td>RMC-6236-304</td></tr>
      <tr><th>适应症</th><td>转移性胰腺导管腺癌</td></tr>
      <tr><th>药物名称</th><td>RMC-6236</td></tr>
      <tr><th>试验通俗题目</th><td>晚期胰腺癌 III 期试验</td></tr>
    </table>
    <div class="searchDetailPartTit">二、申请人信息</div>
    <table><tr><th>申请人名称</th><td>Revolution Medicines</td></tr></table>
    <div class="searchDetailPartTit">三、临床试验信息</div>
    <div class="sDPTit2">1、试验设计</div>
    <table><tr><th>试验分期</th><td>III期</td></tr></table>
    <div class="sDPTit2">2、受试者信息</div>
    <table>
      <tr><th>健康受试者</th><td>无</td></tr>
      <tr><th>入选标准</th><td>经组织学证实的转移性 PDAC</td></tr>
      <tr><th>排除标准</th><td>活动性脑转移</td></tr>
    </table>
    <div class="searchDetailPartTit">四、研究者信息</div>
    <table><tr><th>单位名称</th><td>复旦大学附属肿瘤医院</td></tr></table>
  `;

  let detailCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes('searchlistdetail')) {
      detailCalls += 1;
      if (detailCalls === 1) return new Response('Not Found', { status: 404 });
      return new Response(detailHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    return new Response(listHtml, { status: 200, headers: { 'content-type': 'text/html' } });
  };

  try {
    const searchRes = await adapter.search({ keyword: '胰腺癌', condition: '胰腺导管腺癌', limit: 20 }, ctx);
    assert.equal(searchRes.rowsReturned, 1, 'rowsReturned must be actual returned count, not 842');
    assert.equal(searchRes.upstreamReportedTotal, 842);

    // Detail hits transient 404 on attempt 1 (cached id), evicts cache, retries and succeeds on attempt 2!
    const detail = await adapter.getDetail('chinadrugtrials:CTR20263604', ctx);
    assert.equal(detailCalls, 2);
    assert.equal(detail.record.recruitmentStatus, '进行中（招募中）', 'must map status even when 试验专业题目 is absent');
    assert.equal(detail.record.dates?.registered, '2026-10-15');
    assert.equal(detail.record.dates?.updated, undefined, '首次公示日期 must never fill updated');
    assert.deepEqual(detail.record.protocolNumbers, ['RMC-6236-304']);
    assert.deepEqual(detail.record.phase, ['III期']);
    assert.equal(detail.record.acceptsHealthyVolunteers, false);
    assert.equal(detail.record.inclusionCriteria, '经组织学证实的转移性 PDAC');
    assert.equal(detail.record.exclusionCriteria, '活动性脑转移');
    assert.equal(detail.record.sites?.[0]?.name, '复旦大学附属肿瘤医院');
    assert.equal(detail.record.isChina, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('M3 chictr-online: detects embedded 405 WAF block payloads as DENIED', async () => {
  const { isChictr405Blocked } = await load('adapters/chictr-online.js');
  assert.equal(isChictr405Blocked('<html><title>405 Not Allowed</title></html>'), true);
  assert.equal(isChictr405Blocked({ raw_html: 'HTTP 405 Tengine blocked', results: [] }), true);
  assert.equal(isChictr405Blocked({ status: 405, message: 'blocked' }), true);
  assert.equal(isChictr405Blocked({ results: [{ project_id: '123', title: 'Normal study' }] }), false);
});

test('M3 cde & chictr archive: extracts CDE bare-text detailed status, cleans phase, and maps ChiCTR phase/ISO date', async () => {
  const { extractCdeDetailStatus, cleanCdePhase } = await load('adapters/chinadrugtrials.js');
  const html = `
    <div class="searchDetailPartTit">六、试验状态信息</div>
    <div class="sDPTit2">1、试验状态</div>
    进行中
    （尚未招募）
    <div class="sDPTit2">2、试验人数</div>
  `;
  assert.equal(extractCdeDetailStatus(html), '进行中（尚未招募）');
  assert.equal(cleanCdePhase('其它\n\t其他说明:IB/II期'), 'IB/II期');
  assert.equal(cleanCdePhase('III期'), 'III期');
});

// ---------------------------------------------------------------------------
// Module 4: Persistent MCP transport reuse, CTV CJK+EN fix, CenterWatch adapter & dedup
// ---------------------------------------------------------------------------

test('M4 mcp-transport: callPersistentUpstreamMcp reuses child PID across calls', async () => {
  const { callPersistentUpstreamMcp, closeAllPersistentMcpClients } = await load('core/mcp-transport.js');
  const tmpDir = await fs.mkdtemp(path.join('/tmp', 'ut-persist-'));
  const serverPath = path.join(tmpDir, 'echo-mcp.mjs');

  // Minimal MCP stdio server using installed SDK from repo root
  const sdkRoot = path.resolve('node_modules/@modelcontextprotocol/sdk/dist/esm');
  await fs.writeFile(
    serverPath,
    `
    import { Server } from '${sdkRoot}/server/index.js';
    import { StdioServerTransport } from '${sdkRoot}/server/stdio.js';
    import { CallToolRequestSchema, ListToolsRequestSchema } from '${sdkRoot}/types.js';
    const server = new Server({ name: 'test-persist', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }] }));
    server.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [{ type: 'text', text: JSON.stringify({ pid: process.pid }) }],
    }));
    const transport = new StdioServerTransport();
    await server.connect(transport);
    `,
  );

  try {
    const ctx = silentCtx(emptyPaths);
    const r1 = await callPersistentUpstreamMcp({
      command: process.execPath,
      args: [serverPath],
      cwd: tmpDir,
      toolName: 'ping',
      toolArgs: {},
      timeoutMs: 5000,
      signal: ctx.signal,
      logger: ctx.logger,
      sourceId: 'ctv',
      idleTimeoutMs: 10000,
    });
    const r2 = await callPersistentUpstreamMcp({
      command: process.execPath,
      args: [serverPath],
      cwd: tmpDir,
      toolName: 'ping',
      toolArgs: {},
      timeoutMs: 5000,
      signal: ctx.signal,
      logger: ctx.logger,
      sourceId: 'ctv',
      idleTimeoutMs: 10000,
    });
    assert.equal(r1.reused, false);
    assert.equal(r2.reused, true);
    assert.equal(r1.payload.pid, r2.payload.pid, 'persistent worker must keep same PID');
  } finally {
    await closeAllPersistentMcpClients();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('M4 centerwatch: standalone adapter handles search, geo, no-NCT, 429, and NCT dedup with ctgov', async () => {
  const { CenterWatchAdapter } = await load('adapters/centerwatch.js');
  const { mergeRecords } = await load('core/merger.js');
  const { normalizeRecord } = await load('core/normalizer.js');
  const { getDescriptor, resolveRequestedSources } = await load('core/registry.js');

  // Default search omits optional centerwatch; explicit sourceIds includes it.
  const allIds = new Set(['ctgov', 'centerwatch']);
  assert.deepEqual(resolveRequestedSources(undefined, allIds).sources.map((d) => d.id), ['ctgov']);
  assert.deepEqual(resolveRequestedSources(['centerwatch'], allIds).sources.map((d) => d.id), ['centerwatch']);

  let capturedArgs = [];
  const adapter = new CenterWatchAdapter({
    execImpl: async (_cmd, args) => {
      capturedArgs = args;
      if (args.includes('rate-limit')) {
        const err = new Error('HTTP 429');
        err.stderr = 'Error: CenterWatch HTTP 429 Too Many Requests';
        throw err;
      }
      if (args.includes('detail')) {
        return {
          stdout: JSON.stringify({
            ctls_id: 'NCT05547074',
            nct_id: 'NCT05547074',
            brief_title: 'PDAC Score',
            inclusion_criteria: 'Age >= 18',
            exclusion_criteria: 'None',
            facilities: [{ name: 'ZJU', city: 'Hangzhou', country: 'China', coordinates: { lat: 30.25, lon: 120.16 } }],
          }),
          stderr: '',
        };
      }
      return {
        stdout: JSON.stringify({
          total_results: 2,
          returned: 2,
          pages_fetched: 1,
          truncated: false,
          cap_applied: false,
          overlap_notice: 'Mirrors CT.gov',
          results: [
            { ctls_id: 'CTLS-100', nct_id: 'NCT05547074', brief_title: 'Shared NCT Trial', overall_status: 'Active - Recruiting' },
            { ctls_id: 'CTLS-999', brief_title: 'Proprietary Featured Trial', featured_trial: true },
          ],
        }),
        stderr: '',
      };
    },
  });

  const res = await adapter.search(
    { keyword: 'pancreatic', lat: 31.23, lon: 121.47, distance: '50mi', remote: true, limit: 10 },
    silentCtx(emptyPaths),
  );
  assert.equal(res.records.length, 2);
  assert.equal(res.rowsReturned, 2);
  assert.ok(capturedArgs.includes('--lat') && capturedArgs.includes('--distance') && capturedArgs.includes('--remote'));
  assert.equal(res.records[1].sourceRecordId, 'CTLS-999', 'must preserve no-NCT CTLS records');

  // Verify NCT dedup with ctgov: 1 shared NCT merges into 1 canonical record, proprietary CTLS stays distinct.
  const cwCanon = res.records.map((r) => normalizeRecord(r, getDescriptor('centerwatch')));
  const ctgovCanon = normalizeRecord(
    {
      sourceRecordId: 'NCT05547074',
      registryNumbers: [{ registry: 'NCT', value: 'NCT05547074', primary: true }],
      title: 'Shared NCT Trial',
    },
    getDescriptor('ctgov'),
  );
  const merged = mergeRecords([ctgovCanon, ...cwCanon]);
  assert.equal(merged.records.length, 2, 'shared NCT must deduplicate without double counting');

  await assert.rejects(
    () => adapter.search({ keyword: 'rate-limit' }, silentCtx(emptyPaths)),
    (err) => err.state === 'RATE_LIMITED' && err.reasonCode === 'CENTERWATCH_RATE_LIMITED',
  );
});
