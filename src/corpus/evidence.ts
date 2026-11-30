import { formatDay, presentation, renderFields, type DateStyle, type Layout } from './format.js';
import { random, sha256 } from './random.js';

/** Difficulty knobs for effective-date source packets. */
export type EvidenceKnobs = {
  /** Total sources per packet, 3–6. */
  sources: number;
  /** A later-issued but earlier-effective amendment may compete with the operative one. */
  supersededAmendments: boolean;
  /** Amendments signed by someone other than the authorized signatory, and signed effective-date corrections. */
  conflicts: boolean;
  /** Minimum number of unsigned drafts offered, space permitting. */
  distractorDrafts: number;
  /** Some effective dates are stated relative to the issue date. */
  relativeDates: boolean;
  /** Sources vary between prose, records, JSON and tables, and between date styles. */
  mixedFormats: boolean;
};
export const evidenceGenerator = 'evidence-selection/2';
export const evidenceEvaluator = 'exact-value-and-cited-source/1';
export const evidenceRule =
  'Rule: the code in effect is set by the instrument signed by the register’s authorized signatory that has the latest effective date on or before that day. Unsigned drafts and documents signed by anyone else never take effect. A signed correction changes the effective date of the amendment it names. Cite the source that sets the code.';

type Kind = 'register' | 'amendment' | 'draft' | 'correction';
type Instrument = {
  ref: string;
  kind: Kind;
  issued: number;
  stated: number;
  code: string | null;
  signer: string | null;
  relative: boolean;
  corrects?: Instrument;
  corrected?: number;
};
const signatories = ['R. Okafor', 'M. Lindqvist', 'A. Ferreira', 'J. Nakamura', 'S. Petrov', 'L. Mbeki', 'K. Duarte'];

/** Independent resolver used as a generator self-check. */
function resolve(items: readonly Instrument[], query: number) {
  const register = items.find((i) => i.kind === 'register')!;
  const effective = new Map(items.map((i) => [i, i.stated]));
  for (const c of items)
    if (c.kind === 'correction' && c.signer === register.signer && c.corrects && c.corrected !== undefined)
      effective.set(c.corrects, c.corrected);
  const valid = items.filter(
    (i) =>
      (i.kind === 'register' || i.kind === 'amendment') &&
      i.signer === register.signer &&
      effective.get(i)! <= query,
  );
  const latest = Math.max(...valid.map((i) => effective.get(i)!));
  const winners = valid.filter((i) => effective.get(i) === latest);
  if (winners.length !== 1) throw Error('Ambiguous generated packet');
  return winners[0]!;
}

export function evidencePacket(id: string, index: number, knobs: EvidenceKnobs) {
  if (!Number.isInteger(knobs.sources) || knobs.sources < 3 || knobs.sources > 6)
    throw Error('Evidence packets use 3–6 sources');
  const rng = random(id + '/' + evidenceGenerator);
  const [authorized, ...others] = rng.shuffle(signatories) as [string, ...string[]];
  const used = new Set<number>();
  const take = (lo: number, hi: number) => {
    const free: number[] = [];
    for (let d = Math.max(1, lo); d <= hi; d++) if (!used.has(d)) free.push(d);
    if (!free.length) return null;
    const day = rng.pick(free);
    used.add(day);
    return day;
  };
  let serial = 0;
  const codes = new Set<string>();
  const code = () => {
    for (;;) {
      const value = sha256(id + '/code/' + serial++)
        .slice(0, 5)
        .toUpperCase();
      if (!codes.has(value)) return codes.add(value), value;
    }
  };
  const refs = new Set<string>();
  const ref = () => {
    for (;;) {
      const value = id + '-' + sha256(id + '/ref/' + serial++).slice(0, 4);
      if (!refs.has(value)) return refs.add(value), value;
    }
  };
  const query = rng.int(16, 20);
  const registerDay = rng.int(1, 3);
  used.add(registerDay);
  const register: Instrument = {
    ref: ref(),
    kind: 'register',
    issued: registerDay,
    stated: registerDay,
    code: code(),
    signer: authorized,
    relative: false,
  };
  const items: Instrument[] = [register];
  const amendment = (effective: number, signer: string | null, kind: Kind = 'amendment'): Instrument => {
    const relative = knobs.relativeDates && effective - registerDay >= 2 && rng.chance(0.6);
    const issued = relative
      ? effective - rng.int(1, Math.min(4, effective - registerDay - 1))
      : Math.max(registerDay, effective - rng.int(0, 3));
    return { ref: ref(), kind, issued, stated: effective, code: code(), signer, relative };
  };
  let best = register;
  // A fixed share of packets resolve to the register so neither "latest" nor "oldest" is a safe heuristic.
  if (index % 5 < 3) {
    best = amendment(take(registerDay + 2, query - 4)!, authorized);
    items.push(best);
  }
  const features: string[] = [];
  if (knobs.supersededAmendments) features.push('superseded');
  if (knobs.conflicts) features.push('unauthorized', 'correction');
  for (let i = 0; i < knobs.distractorDrafts; i++) features.push('draft');
  const plan = [...rng.shuffle(features), 'future'];
  while (plan.length < 16) plan.push(plan.length % 2 && knobs.distractorDrafts ? 'draft' : 'future');
  for (const step of plan) {
    const room = knobs.sources - items.length;
    if (room <= 0) break;
    if (step === 'superseded' && best.kind === 'amendment') {
      const day = take(registerDay + 1, best.stated - 1);
      if (day === null) continue;
      // Issued after the operative amendment, but effective earlier: the newest document is not the operative one.
      items.push({
        ref: ref(),
        kind: 'amendment',
        issued: Math.min(query, best.issued + rng.int(1, 3)),
        stated: day,
        code: code(),
        signer: authorized,
        relative: false,
      });
    } else if (step === 'unauthorized') {
      const day = take(best.stated + 1, query);
      if (day !== null) items.push(amendment(day, rng.pick(others)));
    } else if (step === 'correction' && room >= 2) {
      const stated = take(best.stated + 1, query);
      const corrected = take(query + 1, query + 8);
      if (stated === null || corrected === null) continue;
      const target = amendment(stated, authorized);
      items.push(target, {
        ref: ref(),
        kind: 'correction',
        issued: rng.int(Math.min(query, target.issued + 1), query),
        stated: corrected,
        code: null,
        signer: authorized,
        relative: knobs.relativeDates && rng.chance(0.5),
        corrects: target,
        corrected,
      });
    } else if (step === 'draft') {
      const day = take(best.stated + 1, query) ?? take(registerDay + 1, query + 8);
      if (day !== null) items.push(amendment(day, null, 'draft'));
    } else if (step === 'future') {
      const day = take(query + 1, query + 8);
      if (day !== null) items.push(amendment(day, authorized));
    }
  }
  if (items.length !== knobs.sources) throw Error('Could not fill the evidence packet');
  if (resolve(items, query) !== best) throw Error('Generated key disagrees with the resolver');
  const sources = rng.shuffle(items).map((item) => ({
    ref: item.ref,
    text: render(item, presentation(rng, knobs.mixedFormats), register.signer!),
  }));
  return {
    question: 'What station code is in effect on ' + formatDay(query, 'long') + '? ' + evidenceRule,
    sources,
    key: { ref: best.ref, value: best.code! },
  };
}

function render(item: Instrument, style: { layout: Layout; date: DateStyle }, authorized: string) {
  const day = (d: number) => formatDay(d, style.date);
  const effective = item.relative
    ? item.stated - item.issued + ' days after issue'
    : item.issued > item.stated
      ? day(item.stated) + ' (retroactive)'
      : day(item.stated);
  if (item.kind === 'correction') {
    const target = item.corrects!;
    const moved = item.relative
      ? item.corrected! - target.stated + ' days later than the date it states'
      : 'on ' + day(item.corrected!) + ', not on the date it states';
    if (style.layout === 'prose')
      return day(item.issued) + '. Correction signed by ' + item.signer + ': amendment ' + target.ref + ' takes effect ' + moved + '.';
    return renderFields(style.layout, [
      ['document', 'Correction'],
      ['issued', day(item.issued)],
      ['signed by', item.signer!],
      ['corrects', target.ref],
      ['corrected effective date', item.relative ? moved : day(item.corrected!)],
    ]);
  }
  if (item.kind === 'register') {
    if (style.layout === 'prose')
      return day(item.issued) + '. Operating register, signed by ' + item.signer + '. Authorized signatory for amendments: ' + authorized + '. The station code is ' + item.code + '.';
    return renderFields(style.layout, [
      ['document', 'Operating register'],
      ['issued', day(item.issued)],
      ['signed by', item.signer!],
      ['authorized signatory', authorized],
      ['effective', day(item.stated)],
      ['station code', item.code!],
    ]);
  }
  if (item.kind === 'draft') {
    if (style.layout === 'prose')
      return day(item.issued) + '. Draft amendment, unsigned and pending approval. Proposed effective ' + effective + '. Proposed station code ' + item.code + '.';
    return renderFields(style.layout, [
      ['document', 'Draft amendment'],
      ['issued', day(item.issued)],
      ['signed by', 'unsigned (pending approval)'],
      ['effective', effective],
      ['station code', item.code!],
    ]);
  }
  if (style.layout === 'prose')
    return day(item.issued) + '. Amendment signed by ' + item.signer + ', effective ' + effective + ', setting the station code to ' + item.code + '.';
  return renderFields(style.layout, [
    ['document', 'Amendment'],
    ['issued', day(item.issued)],
    ['signed by', item.signer!],
    ['effective', effective],
    ['station code', item.code!],
  ]);
}
