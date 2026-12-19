/**
 * Normalizer: raw adapter records -> canonical records (SPEC 5.3).
 *
 * Identity is `{sourceId}:{sourceRecordId}` and is immutable. Nothing here
 * invents a source record id; a record lacking one is a contract violation.
 */

import { AdapterError } from './types.js';
import type {
  CanonicalTrialRecord,
  EvidenceRef,
  PiiLevel,
  RawSourceRecord,
  SourceDescriptor,
  SourceId,
} from './types.js';

export function makeRecordId(sourceId: SourceId, sourceRecordId: string): string {
  return `${sourceId}:${sourceRecordId}`;
}

export function parseRecordId(recordId: string): { sourceId: string; sourceRecordId: string } | undefined {
  const index = recordId.indexOf(':');
  if (index <= 0 || index === recordId.length - 1) return undefined;
  return { sourceId: recordId.slice(0, index), sourceRecordId: recordId.slice(index + 1) };
}

/**
 * A source record id reaches the filesystem: adapters interpolate it into a
 * filename such as `json/<sourceRecordId>.json`. The id comes from outside —
 * an MCP caller supplies the whole `recordId` handle — so anything outside this
 * character set would let it walk out of the archive root (`../../..`) or name
 * an absolute path outright.
 *
 * Rejected rather than escaped: an unreadable record is a recoverable error,
 * a directory traversal is not. Apply this in every adapter that turns an id
 * into a path — the XYB archive does, reading `json/<id>.json`. The ChiCTR
 * corpus adapter does NOT need it: it binds the id as a SQL parameter
 * (`WHERE project_id = ?`) and otherwise only embeds it in a `sqlite:` pseudo-
 * path string, so no id reaches the filesystem through it. That is why the
 * check sits at the point of use rather than inside `parseRecordHandle`: a
 * blanket rule there would reject ids the corpus can serve correctly while
 * proving nothing about the ones that do become a path.
 */
const SAFE_RECORD_SEGMENT = /^[A-Za-z0-9_-]+$/;

export function isSafeRecordSegment(value: string): boolean {
  return SAFE_RECORD_SEGMENT.test(value);
}

/**
 * Greater China location names (Mainland China + Hong Kong + Macau + Taiwan).
 * Used uniformly across query translation and normalization so isChina never
 * drops HK/MO/TW clinical trial sites.
 */
export const GREATER_CHINA_QUERY_COUNTRIES = [
  'China',
  'Hong Kong',
  'Taiwan',
  'Macau',
  'Macao',
] as const;

const GREATER_CHINA_PATTERNS = [
  /^china$/i,
  /^people'?s republic of china$/i,
  /^mainland china$/i,
  /^hong\s*kong/i,
  /^taiwan/i,
  /^macau/i,
  /^macao/i,
  /^中国/,
  /^香港/,
  /^澳门/,
  /^澳門/,
  /^台湾/,
  /^台灣/,
];

export function isGreaterChinaCountry(country: string): boolean {
  const trimmed = country.trim();
  if (!trimmed) return false;
  return GREATER_CHINA_PATTERNS.some((re) => re.test(trimmed));
}

export function hasGreaterChinaLocation(countries?: readonly string[]): boolean {
  if (!countries?.length) return false;
  return countries.some((c) => isGreaterChinaCountry(c));
}

/**
 * Normalizes a structured protocol number for cross-registry matching:
 * strips whitespace and hyphens, uppercases, and enforces minimum length >= 4.
 */
export function normalizeProtocolNumber(value: string): string | undefined {
  const cleaned = value.trim().toUpperCase().replace(/[\s\-_/]+/g, '');
  if (cleaned.length < 4) return undefined;
  return cleaned;
}

/**
 * Splits a combined eligibility text block into inclusion and exclusion segments.
 * Prevents exclusion criteria (e.g. "excluding pancreatic cancer") from triggering
 * positive disease matches.
 */
export function splitEligibilityCriteria(text: string): { inclusion?: string; exclusion?: string } {
  const trimmed = text.trim();
  if (!trimmed) return {};
  const excRe = /(?:^|\n)\s*(?:key\s+)?(?:exclusion\s+criteria|排除标准)\s*[:：]?/i;
  const match = excRe.exec(trimmed);
  if (!match) {
    return { inclusion: trimmed };
  }
  const inc = trimmed.slice(0, match.index).trim();
  const exc = trimmed.slice(match.index).trim();
  return {
    ...(inc ? { inclusion: inc } : {}),
    ...(exc ? { exclusion: exc } : {}),
  };
}

/**
 * Checks whether a text contains a target term in a positive (non-negated) line,
 * excluding any Exclusion Criteria section and lines containing negation cues.
 */
export function hasPositiveEligibilityMatch(text: string, termPatterns: readonly RegExp[]): boolean {
  const { inclusion } = splitEligibilityCriteria(text);
  const scope = inclusion ?? '';
  if (!scope) return false;
  const negationCue = /\b(?:exclud(?:e|ed|ing)|no\s+history\s+of|without|not\s+eligible|prior\s+history\s+of|except)\b|排除|除外|不包括|既往史|非胰腺/i;
  for (const line of scope.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (termPatterns.some((re) => re.test(trimmed)) && !negationCue.test(trimmed)) {
      return true;
    }
  }
  return false;
}

/**
 * Normalizes a registry number for comparison. Case and separators vary across
 * sources; the identity of the registration itself does not.
 */
export function normalizeRegistryNumber(value: string): string {
  return value.toUpperCase().replace(/[\s\-_/.]/g, '');
}

export function splitRegistryNumber(
  value: string,
): { registry: string; value: string } | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const match = /^([A-Za-z]+)[\s\-_/]?(\d.*)$/.exec(trimmed);
  if (match) return { registry: match[1]!.toUpperCase(), value: match[2]!.replace(/[\s\-_]/g, '') };
  return { registry: 'UNKNOWN', value: trimmed };
}

export function normalizeRecord(
  raw: RawSourceRecord,
  descriptor: SourceDescriptor,
  options: { piiLevel?: PiiLevel; includeRawFields?: boolean; retrievedAt?: string; indexedAt?: string; scrapedAt?: string; contentHash?: string } = {},
): CanonicalTrialRecord {
  const sourceRecordId = raw.sourceRecordId?.trim();
  if (!sourceRecordId) {
    // An adapter that cannot name a stable source identity has failed the
    // contract; this must never silently become an anonymous record.
    throw new AdapterError(
      'FAILED',
      'MISSING_SOURCE_RECORD_ID',
      `来源 ${descriptor.id} 返回了缺少 sourceRecordId 的记录。`,
      { fixHint: '该来源 adapter 需要补齐稳定主键映射。' },
    );
  }

  const provenance: CanonicalTrialRecord['provenance'] = {
    rawEvidenceRefs: raw.evidenceRefs ? [...raw.evidenceRefs] : [],
    piiLevel: options.piiLevel ?? 'public_source_may_contain_pii',
  };
  const retrievedAt = options.retrievedAt;
  if (retrievedAt) provenance.retrievedAt = retrievedAt;
  const indexedAt = options.indexedAt;
  if (indexedAt) provenance.indexedAt = indexedAt;
  const scrapedAt = options.scrapedAt;
  if (scrapedAt) provenance.scrapedAt = scrapedAt;
  const contentHash = options.contentHash ?? raw.contentHash;
  if (contentHash) provenance.contentHash = contentHash;

  const record: CanonicalTrialRecord = {
    recordId: makeRecordId(descriptor.id, sourceRecordId),
    source: { id: descriptor.id, label: descriptor.label, sourceRecordId },
    registryNumbers: dedupeRegistryNumbers(raw.registryNumbers ?? []),
    provenance,
  };

  if (raw.title) record.title = raw.title;
  if (raw.publicTitle) record.publicTitle = raw.publicTitle;
  if (raw.conditionOrDisease?.length) record.conditionOrDisease = [...raw.conditionOrDisease];
  if (raw.interventions?.length) record.interventions = [...raw.interventions];
  if (raw.studyType) record.studyType = raw.studyType;
  if (raw.recruitmentStatus) record.recruitmentStatus = raw.recruitmentStatus;
  if (raw.phase?.length) record.phase = [...raw.phase];
  if (raw.sponsorOrInstitution?.length) record.sponsorOrInstitution = [...raw.sponsorOrInstitution];
  if (raw.countries?.length) record.countries = [...raw.countries];
  if (raw.isChina !== undefined) record.isChina = raw.isChina;
  else if (raw.countries?.length && hasGreaterChinaLocation(raw.countries)) record.isChina = true;
  if (raw.protocolNumbers?.length) record.protocolNumbers = [...new Set(raw.protocolNumbers.map((p) => p.trim()).filter(Boolean))];
  if (raw.acceptsHealthyVolunteers !== undefined) record.acceptsHealthyVolunteers = raw.acceptsHealthyVolunteers;
  if (raw.sites?.length) record.sites = raw.sites.map((s) => ({ ...s }));
  if (raw.briefSummary) record.briefSummary = raw.briefSummary;
  if (raw.armGroupDescriptions?.length) record.armGroupDescriptions = [...raw.armGroupDescriptions];
  if (raw.eligibilityCriteria) record.eligibilityCriteria = raw.eligibilityCriteria;
  if (raw.inclusionCriteria) record.inclusionCriteria = raw.inclusionCriteria;
  if (raw.exclusionCriteria) record.exclusionCriteria = raw.exclusionCriteria;
  if (raw.aliases?.length) record.aliases = [...new Set(raw.aliases.map((a) => a.trim()).filter(Boolean))];
  if (raw.dates && Object.keys(raw.dates).length) record.dates = { ...raw.dates };
  if (raw.sourceUrl) record.sourceUrl = raw.sourceUrl;
  if (options.includeRawFields && raw.rawFields) record.rawFields = raw.rawFields;

  return record;
}

export function dedupeRegistryNumbers(
  numbers: Array<{ registry: string; value: string; primary?: boolean }>,
): Array<{ registry: string; value: string; primary?: boolean }> {
  const seen = new Map<string, { registry: string; value: string; primary?: boolean }>();
  for (const item of numbers) {
    const value = item.value?.trim();
    if (!value) continue;
    const inferred = item.registry && item.registry !== 'UNKNOWN' ? undefined : splitRegistryNumber(value);
    const registry = (item.registry && item.registry !== 'UNKNOWN' ? item.registry : inferred?.registry ?? 'UNKNOWN').toUpperCase();
    const normalized = inferred ? inferred.value : value.replace(/[\s\-_]/g, '');
    const key = `${registry}:${normalizeRegistryNumber(normalized)}`;
    const existing = seen.get(key);
    if (existing) {
      if (item.primary && !existing.primary) existing.primary = true;
      continue;
    }
    const entry: { registry: string; value: string; primary?: boolean } = { registry, value: normalized };
    if (item.primary) entry.primary = true;
    seen.set(key, entry);
  }
  const out = [...seen.values()];
  // Primary identifiers first, then stable ordering for deterministic output.
  out.sort((a, b) => {
    if (Boolean(b.primary) !== Boolean(a.primary)) return Number(Boolean(b.primary)) - Number(Boolean(a.primary));
    if (a.registry !== b.registry) return a.registry < b.registry ? -1 : 1;
    return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
  });
  return out;
}

export function evidenceRefKey(ref: EvidenceRef): string {
  return `${ref.kind}|${ref.path}|${ref.contentHash ?? ''}`;
}
