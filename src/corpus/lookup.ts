import { renderRows, type Layout } from './format.js';
import { random, sha256 } from './random.js';

/** Difficulty knobs for directory lookups that chain two to four records. */
export type LookupKnobs = {
  /** Total sources per packet, 3–6 (at least one per hop). */
  sources: number;
  /** Records to chain, 2–4. */
  hops: number;
  /** Look-alike rows per table. */
  distractorRows: number;
  /** One table keeps a former entry for the requested key. */
  staleRows: boolean;
  /** An archived copy of one table gives a different, out-of-date mapping. */
  archivedCopy: boolean;
  /** Tables vary between pipe tables, JSON, key=value records and prose. */
  mixedFormats: boolean;
};
export const lookupGenerator = 'multi-hop-lookup/1';
export const lookupEvaluator = 'final-hop-digits-and-source/1';

type Kind = 'asset' | 'team' | 'person' | 'room' | 'extension';
const relations = [
  { title: 'Asset register', from: 'asset', to: 'team', columns: ['asset', 'owning team'] },
  { title: 'Team roster', from: 'team', to: 'person', columns: ['team', 'lead'] },
  { title: 'Seating chart', from: 'person', to: 'room', columns: ['person', 'room'] },
  { title: 'Room phone list', from: 'room', to: 'extension', columns: ['room', 'extension'] },
] as const satisfies readonly { title: string; from: Kind; to: Kind; columns: readonly string[] }[];
const teams = ['Juniper', 'Basalt', 'Heron', 'Quartz', 'Larch', 'Osprey', 'Cobalt', 'Tamarind', 'Fennel', 'Garnet'];
const people = ['Ada Brenner', 'Ida Brenner', 'Tomas Vale', 'Tomas Vail', 'Noor Haddad', 'Nora Haddad', 'Emeka Obi', 'Eko Obi', 'Lena Fischer', 'Lea Fischer', 'Ravi Menon', 'Rafi Menon'];
const sentences: Record<string, (row: readonly string[]) => string> = {
  'Asset register': (r) => 'Asset ' + r[0] + ' is owned by team ' + r[1] + (r[2] ? ' (' + r[2] + ')' : '') + '.',
  'Team roster': (r) => 'Team ' + r[0] + ' is led by ' + r[1] + (r[2] ? ' (' + r[2] + ')' : '') + '.',
  'Seating chart': (r) => r[0] + ' sits in room ' + r[1] + (r[2] ? ' (' + r[2] + ')' : '') + '.',
  'Room phone list': (r) => 'Room ' + r[0] + ' has extension ' + r[1] + (r[2] ? ' (' + r[2] + ')' : '') + '.',
};

export function lookupPacket(id: string, knobs: LookupKnobs) {
  if (!Number.isInteger(knobs.hops) || knobs.hops < 2 || knobs.hops > 4) throw Error('Lookups chain 2–4 records');
  if (!Number.isInteger(knobs.sources) || knobs.sources < Math.max(3, knobs.hops) || knobs.sources > 6)
    throw Error('Lookup packets use 3–6 sources and at least one per hop');
  if (knobs.archivedCopy && knobs.distractorRows < 1) throw Error('An archived copy needs look-alike rows');
  const rng = random(id + '/' + lookupGenerator);
  let serial = 0;
  const seen = new Set<string>();
  const fresh = (kind: Kind, near?: string): string => {
    for (let attempt = 0; ; attempt++) {
      const digits = sha256(id + '/' + kind + '/' + serial++).replace(/\D/g, '') + '0000';
      let value: string;
      if (kind === 'asset' || kind === 'room') {
        const body =
          near && attempt < 8 ? rng.shuffle(near.slice(-(kind === 'asset' ? 4 : 3)).split('')).join('') : null;
        value = kind === 'asset' ? 'AX-' + (body ?? digits.slice(0, 4)) : (near?.[0] ?? rng.pick(['B', 'C', 'D'])) + '-' + (body ?? digits.slice(0, 3));
      } else if (kind === 'extension') value = String(2000 + (parseInt(digits.slice(0, 4), 10) % 8000));
      else if (kind === 'team') value = rng.pick(teams);
      else value = rng.pick(people);
      if (!seen.has(value)) return seen.add(value), value;
    }
  };
  const chain = relations.slice(4 - knobs.hops);
  const target: string[] = [fresh(chain[0]!.from)];
  for (const relation of chain) target.push(fresh(relation.to));
  // Look-alike keys per entity type; a wrong row in one table leads to a real row in the next.
  const decoys = target.map((value, i) =>
    Array.from({ length: knobs.distractorRows + 1 }, () => fresh(i < chain.length ? chain[i]!.from : 'extension', value)),
  );
  const refs = new Set<string>();
  const ref = () => {
    for (;;) {
      const value = id + '-' + sha256(id + '/ref/' + serial++).slice(0, 4);
      if (!refs.has(value)) return refs.add(value), value;
    }
  };
  const stale = knobs.staleRows ? rng.int(0, chain.length - 1) : -1;
  const tables = chain.map((relation, i) => {
    const rows: string[][] = [[target[i]!, target[i + 1]!, 'current']];
    for (let j = 0; j < knobs.distractorRows; j++) rows.push([decoys[i]![j]!, decoys[i + 1]![j]!, 'current']);
    if (i === stale) rows.push([target[i]!, decoys[i + 1]![0]!, 'former entry']);
    return { relation, ref: ref(), rows: rng.shuffle(rows) };
  });
  const sources: { ref: string; title: string; columns: string[]; rows: string[][] }[] = tables.map((t) => ({
    ref: t.ref,
    title: t.relation.title,
    columns: [...t.relation.columns, ...(knobs.staleRows ? ['status'] : [])],
    rows: t.rows.map((row) => (knobs.staleRows ? row : row.slice(0, 2))),
  }));
  if (knobs.archivedCopy && sources.length < knobs.sources) {
    const i = rng.int(0, chain.length - 1);
    sources.push({
      ref: ref(),
      title: 'Archived ' + chain[i]!.title.toLowerCase() + ' (superseded, not current)',
      columns: [...chain[i]!.columns],
      rows: rng.shuffle([
        [target[i]!, decoys[i + 1]![0]!],
        [decoys[i]![0]!, target[i + 1]!],
      ]),
    });
  }
  for (let filler = 0; sources.length < knobs.sources; filler++)
    sources.push({
      ref: ref(),
      title: filler % 2 ? 'Locker assignments' : 'Parking permits',
      columns: ['person', filler % 2 ? 'locker' : 'bay'],
      rows: rng
        .shuffle(people)
        .slice(0, 3)
        .map((who) => [who, (filler % 2 ? 'L' : 'P') + rng.int(10, 99)]),
    });
  const layouts: Layout[] = ['table', 'json', 'record', 'prose'];
  const rendered = rng.shuffle(sources).map((s) => {
    const layout = knobs.mixedFormats ? rng.pick(layouts) : 'table';
    const sentence =
      sentences[s.title] ??
      ((row: readonly string[]) => s.columns.map((c, k) => c + ' ' + row[k]).join(', ') + '.');
    return { ref: s.ref, text: renderRows(layout, s.title, s.columns, s.rows, sentence) };
  });
  const start = target[0]!;
  const lead =
    knobs.hops === 4
      ? 'the lead of the team that owns asset ' + start
      : knobs.hops === 3
        ? 'the lead of team ' + start
        : start;
  // Self-check: follow current rows from non-archived tables only.
  let cursor = start;
  for (const table of tables) {
    const rows = table.rows.filter((row) => row[0] === cursor && row[2] === 'current');
    if (rows.length !== 1) throw Error('Ambiguous generated lookup');
    cursor = rows[0]![1]!;
  }
  if (cursor !== target.at(-1)) throw Error('Generated key disagrees with the resolver');
  return {
    question:
      'What is the phone extension of the room where ' +
      lead +
      ' sits? Use current entries only; archived documents and former entries do not apply. Answer with the extension digits and cite the source that lists it.',
    sources: rendered,
    key: { ref: tables.at(-1)!.ref, value: target.at(-1)! },
  };
}
