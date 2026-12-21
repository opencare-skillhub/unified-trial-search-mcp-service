/** Conservative cross-source resolution queue (P3). Never auto-merges. */
import { normalizeProtocolNumber, normalizeRegistryNumber } from './normalizer.js';
import type { CanonicalTrialRecord } from './types.js';
export type ResolutionDecision = 'pending' | 'confirmed' | 'rejected' | 'withdrawn';
export interface ResolutionCandidate { id: string; left: string; right: string; evidence: string[]; decision: ResolutionDecision; }
export function buildResolutionCandidates(records: readonly CanonicalTrialRecord[]): ResolutionCandidate[] {
  const out: ResolutionCandidate[] = [];
  for (let i = 0; i < records.length; i++) for (let j = i + 1; j < records.length; j++) {
    const a = records[i]!, b = records[j]!;
    if (a.source.id === b.source.id) continue;
    const evidence: string[] = [];
    const ar = new Set(a.registryNumbers.map(x => `${x.registry.toUpperCase()}:${normalizeRegistryNumber(x.value)}`));
    const br = new Set(b.registryNumbers.map(x => `${x.registry.toUpperCase()}:${normalizeRegistryNumber(x.value)}`));
    if ([...ar].some(x => br.has(x))) evidence.push('shared_registry_number');
    const ap = new Set((a.protocolNumbers ?? []).map(normalizeProtocolNumber).filter(Boolean));
    const bp = new Set((b.protocolNumbers ?? []).map(normalizeProtocolNumber).filter(Boolean));
    if ([...ap].some(x => x && bp.has(x))) evidence.push('normalized_protocol_number');
    if (!evidence.length) continue;
    out.push({ id: `${a.recordId}::${b.recordId}`, left: a.recordId, right: b.recordId, evidence, decision: 'pending' });
  }
  return out;
}
