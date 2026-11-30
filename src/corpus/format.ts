import type { Random } from './random.js';

export type DateStyle = 'long' | 'iso' | 'short';
export type Layout = 'prose' | 'record' | 'json' | 'table';
const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July'];
/** Days count from the first of June in a fixed fictional year so dates never depend on the clock. */
export function formatDay(day: number, style: DateStyle) {
  const date = new Date(Date.UTC(2031, 5, day));
  const d = date.getUTCDate(),
    m = date.getUTCMonth(),
    y = date.getUTCFullYear();
  if (style === 'iso') return y + '-' + String(m + 1).padStart(2, '0') + '-' + String(d).padStart(2, '0');
  if (style === 'short') return d + ' ' + months[m]!.slice(0, 3) + ' ' + y;
  return months[m] + ' ' + d + ', ' + y;
}
export function presentation(rng: Random, mixed: boolean): { layout: Layout; date: DateStyle } {
  return mixed
    ? { layout: rng.pick(['prose', 'record', 'json', 'table'] as const), date: rng.pick(['long', 'iso', 'short'] as const) }
    : { layout: 'prose', date: 'long' };
}
/** Renders labelled fields in a structured layout. Prose is family-specific and supplied by the caller. */
export function renderFields(layout: Exclude<Layout, 'prose'>, fields: readonly [string, string][]) {
  if (layout === 'json')
    return JSON.stringify(Object.fromEntries(fields.map(([k, v]) => [k.replaceAll(' ', '_'), v])));
  if (layout === 'table')
    return '| ' + fields.map(([k]) => k).join(' | ') + ' |\n| ' + fields.map(([, v]) => v).join(' | ') + ' |';
  return fields.map(([k, v]) => k[0]!.toUpperCase() + k.slice(1) + ': ' + v).join('\n');
}
export function renderRows(
  layout: Layout,
  title: string,
  columns: readonly string[],
  rows: readonly string[][],
  sentence: (row: readonly string[]) => string,
) {
  if (layout === 'prose') return title + '. ' + rows.map(sentence).join(' ');
  if (layout === 'json')
    return JSON.stringify({
      document: title,
      rows: rows.map((row) => Object.fromEntries(columns.map((c, i) => [c.replaceAll(' ', '_'), row[i]]))),
    });
  if (layout === 'record')
    return title + '\n' + rows.map((row) => columns.map((c, i) => c + '=' + row[i]).join('; ')).join('\n');
  return (
    title +
    '\n| ' +
    columns.join(' | ') +
    ' |\n' +
    rows.map((row) => '| ' + row.join(' | ') + ' |').join('\n')
  );
}
