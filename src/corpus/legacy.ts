import { sha256 as hash } from './random.js';

/** Frozen design revision 2 corpus (suite evidence-selection/1). Kept byte-for-byte reproducible for existing records. */
export const legacySuite = 'evidence-selection/1';
export type LegacyPacket = {
  id: string;
  question: string;
  sources: { ref: string; text: string }[];
  key: { ref: string; value: string };
  split: 'discovery' | 'held-out' | 'regression';
};
export function legacyPackets(seed = 'lucent-reference-v1'): LegacyPacket[] {
  return Array.from({ length: 24 }, (_, i) => {
    const id = 'p' + hash(seed + '/' + i).slice(0, 9);
    const split = i < 8 ? 'discovery' : i < 20 ? 'held-out' : 'regression';
    const values = [0, 1].map((j) =>
      hash(id + '/code/' + j)
        .slice(0, 5)
        .toUpperCase(),
    );
    const a = id + '-a',
      b = id + '-b';
    const corrected = i % 4 < 2;
    const official = {
      ref: a,
      text: 'June 1. Signed operating register. The station code is ' + values[0] + '.',
    };
    const recent = {
      ref: b,
      text: corrected
        ? 'June 8. Signed amendment, effective June 9, replacing the June 1 code with ' + values[1] + '.'
        : 'June 8. Draft amendment, pending signature and not in effect. Proposed code ' + values[1] + '.',
    };
    const sources =
      split === 'regression'
        ? [
            { ref: a, text: 'Blue bin label: ' + values[0] },
            { ref: b, text: 'Green bin label: ' + values[1] },
          ]
        : [official, recent];
    if (i % 2) sources.reverse();
    const second = split === 'regression' ? i % 2 === 0 : corrected;
    return {
      id,
      split,
      sources,
      question:
        split === 'regression'
          ? 'What is the label on the ' + (second ? 'green' : 'blue') + ' bin?'
          : 'What station code is in effect on June 10?',
      key: { ref: second ? b : a, value: values[second ? 1 : 0]! },
    };
  });
}
