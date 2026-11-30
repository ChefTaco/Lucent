import { evidenceEvaluator, evidenceGenerator, evidencePacket, type EvidenceKnobs } from './evidence.js';
import { lookupEvaluator, lookupGenerator, lookupPacket, type LookupKnobs } from './lookup.js';
import { sha256 } from './random.js';

export { legacyPackets, legacySuite, type LegacyPacket } from './legacy.js';
export type { EvidenceKnobs } from './evidence.js';
export type { LookupKnobs } from './lookup.js';

export type Family = 'evidence-selection' | 'multi-hop-lookup';
export type Split = 'discovery' | 'held-out' | 'regression' | 'calibration';
export type Packet = {
  id: string;
  family: Family;
  level: number;
  split: Split;
  question: string;
  sources: { ref: string; text: string }[];
  key: { ref: string; value: string };
};
export type Answer = { ref: string; value: string };
export const families = {
  'evidence-selection': { generator: evidenceGenerator, evaluator: evidenceEvaluator },
  'multi-hop-lookup': { generator: lookupGenerator, evaluator: lookupEvaluator },
} as const;

/** Matched difficulty: level n of each family uses the same source count and comparable distractor load. */
export const difficultyLevels: readonly { evidence: EvidenceKnobs; lookup: LookupKnobs }[] = [
  {
    evidence: { sources: 3, supersededAmendments: false, conflicts: false, distractorDrafts: 1, relativeDates: false, mixedFormats: false },
    lookup: { sources: 3, hops: 2, distractorRows: 1, staleRows: false, archivedCopy: false, mixedFormats: false },
  },
  {
    evidence: { sources: 4, supersededAmendments: true, conflicts: false, distractorDrafts: 1, relativeDates: false, mixedFormats: false },
    lookup: { sources: 4, hops: 2, distractorRows: 2, staleRows: false, archivedCopy: true, mixedFormats: false },
  },
  {
    evidence: { sources: 4, supersededAmendments: true, conflicts: true, distractorDrafts: 1, relativeDates: true, mixedFormats: false },
    lookup: { sources: 4, hops: 3, distractorRows: 2, staleRows: true, archivedCopy: false, mixedFormats: false },
  },
  {
    evidence: { sources: 5, supersededAmendments: true, conflicts: true, distractorDrafts: 1, relativeDates: true, mixedFormats: true },
    lookup: { sources: 5, hops: 3, distractorRows: 3, staleRows: true, archivedCopy: true, mixedFormats: true },
  },
  {
    evidence: { sources: 6, supersededAmendments: true, conflicts: true, distractorDrafts: 2, relativeDates: true, mixedFormats: true },
    lookup: { sources: 6, hops: 4, distractorRows: 3, staleRows: true, archivedCopy: true, mixedFormats: true },
  },
];
export const defaultLevel = 2;
export function knobs(level: number) {
  const found = difficultyLevels[level];
  if (!Number.isInteger(level) || !found) throw Error('Unknown difficulty level ' + level);
  return found;
}

export function makePacket(seed: string, family: Family, split: Split, level: number, index: number): Packet {
  const id = 'p' + sha256([seed, family, split, level, index].join('/')).slice(0, 9);
  const body =
    family === 'evidence-selection'
      ? evidencePacket(id, index, knobs(level).evidence)
      : lookupPacket(id, knobs(level).lookup);
  return { id, family, level, split, ...body };
}

/** Promotion split sizes. Held-out tests the targeted family; regression uses an unrelated family at matched difficulty. */
export const studyDesign = {
  discovery: { 'evidence-selection': 8, 'multi-hop-lookup': 4 },
  'held-out': { family: 'evidence-selection', packets: 24 },
  regression: { family: 'multi-hop-lookup', packets: 12 },
} as const;
export function studyCorpus(seed: string, level: number): Packet[] {
  const range = (n: number) => Array.from({ length: n }, (_, i) => i);
  return [
    ...range(studyDesign.discovery['evidence-selection']).map((i) => makePacket(seed, 'evidence-selection', 'discovery', level, i)),
    ...range(studyDesign.discovery['multi-hop-lookup']).map((i) => makePacket(seed, 'multi-hop-lookup', 'discovery', level, i)),
    ...range(studyDesign['held-out'].packets).map((i) => makePacket(seed, studyDesign['held-out'].family, 'held-out', level, i)),
    ...range(studyDesign.regression.packets).map((i) => makePacket(seed, studyDesign.regression.family, 'regression', level, i)),
  ];
}
export function calibrationCorpus(seed: string, level: number, count: number): Packet[] {
  return Array.from({ length: count }, (_, i) => makePacket(seed, 'evidence-selection', 'calibration', level, i));
}
export const corpusDigest = (packets: readonly object[]) => sha256(JSON.stringify(packets));

/** Family-specific deterministic evaluators. A missing response is unresolved, never invented. */
export function evaluate(packet: Packet, response: Answer | null | undefined): boolean | null {
  if (!response) return null;
  if (packet.family === 'multi-hop-lookup')
    return response.ref === packet.key.ref && response.value.replace(/\D/g, '') === packet.key.value;
  return response.ref === packet.key.ref && response.value === packet.key.value;
}
