import { createHash } from 'node:crypto';
import { workspace, type WorkspaceItem } from './engine.js';

type RecordEvent = (kind: string, data: Record<string, unknown>) => void;

/** Receipts describe what a named consumer received. A causal test is needed to establish use. */
export function broadcast<T>(
  selection: ReturnType<typeof workspace>,
  name: string,
  consumer: (items: readonly Readonly<WorkspaceItem>[]) => T,
  record: RecordEvent,
) {
  const input = Object.freeze(selection.selected.map((item) => Object.freeze({ ...item })));
  const value = consumer(input);
  record('workspace_receipt', {
    consumer: name,
    received: input.map((item) => ({ id: item.id, revision: item.revision })),
    sha256: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
  });
  return value;
}

const cells = [
  { condition: 'intact', left: 2, right: 3, alternative: null, expected: 5 },
  { condition: 'withheld', left: 2, right: null, alternative: null, expected: null },
  { condition: 'transplant', left: 2, right: 8, alternative: null, expected: 10 },
  { condition: 'equivalent-information', left: 2, right: null, alternative: 3, expected: 5 },
] as const;

/** A deterministic recombination assay. The equivalent-information cell carries the same fact outside the broadcast. */
export function runRecombination(policy: 'ignore' | 'copy' | 'combine') {
  const events: { kind: string; data: Record<string, unknown> }[] = [];
  const record: RecordEvent = (kind, data) => {
    events.push({ kind, data });
  };
  const outcomes = cells.map((cell) => {
    const candidate: WorkspaceItem = {
      id: 'right',
      text: String(cell.right),
      scope: 'sum',
      owner: 'replica',
      priority: 1,
      revision: '1',
    };
    const selected = workspace('replica', 'sum', cell.right === null ? [] : [candidate], 1);
    record('prospective', {
      condition: cell.condition,
      expected: cell.expected,
      source: cell.alternative === null ? 'broadcast' : 'alternate-channel',
    });
    const actual = broadcast(
      selected,
      'arithmetic',
      (items) => {
        const right = items[0] ? Number(items[0].text) : cell.alternative;
        if (policy === 'ignore') return cell.left;
        if (right === null) return null;
        return policy === 'copy' ? right : cell.left + right;
      },
      record,
    );
    const result = {
      condition: cell.condition,
      actual,
      expected: cell.expected,
      correct: actual === cell.expected,
    };
    record('resolution', result);
    return result;
  });
  return { schema: 'lucent-recombination/1', source: 'deterministic fixture', policy, outcomes, events };
}
