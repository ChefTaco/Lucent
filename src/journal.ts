import type { SqliteDatabase } from '@hivemagnus/ardent/plugin-sdk';
import { z } from 'zod';
import { modeSchema, strategySchema, type Mode } from './engine.js';

const policy = z.object({
  revision: z.string(),
  strategy: strategySchema,
  model: z.string(),
  owner: z.string(),
  scope: z.string(),
  prior: z.string().nullable(),
});
type Policy = z.infer<typeof policy>;

export class Journal {
  constructor(
    readonly db: SqliteDatabase,
    private readonly mirror?: (run: string, kind: string, data: Record<string, unknown>) => void,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS lucent_events_v1(
      seq INTEGER PRIMARY KEY, run TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS lucent_run_events_v1 ON lucent_events_v1(run,seq);
      CREATE TABLE IF NOT EXISTS lucent_state_v1(id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL, active TEXT, generation INTEGER NOT NULL);
      INSERT OR IGNORE INTO lucent_state_v1 VALUES(1,'off',NULL,0);
      CREATE TABLE IF NOT EXISTS lucent_policies_v1(revision TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS lucent_runs_v1(id TEXT PRIMARY KEY, status TEXT NOT NULL, generation INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS lucent_beliefs_v1(revision TEXT PRIMARY KEY, owner TEXT NOT NULL, scope TEXT NOT NULL, model TEXT NOT NULL, claim TEXT NOT NULL, assessment TEXT NOT NULL, parent TEXT, run TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS lucent_projection_v1(revision TEXT PRIMARY KEY, content TEXT NOT NULL, memory_id TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS lucent_one_running_v1 ON lucent_runs_v1(status) WHERE status='running';`);
    for (const table of ['lucent_events_v1', 'lucent_beliefs_v1', 'lucent_policies_v1']) {
      for (const operation of ['UPDATE', 'DELETE'])
        db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_no_${operation}
        BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT,'Immutable cognitive record'); END`);
    }
  }
  append(run: string, kind: string, data: Record<string, unknown>) {
    this.db.transaction(() => {
      this.db
        .prepare('INSERT INTO lucent_events_v1(run,kind,payload,created) VALUES(?,?,?,?)')
        .run(run, kind, JSON.stringify(data), Date.now());
      this.mirror?.(run, kind, data);
    })();
  }
  events(run: string, after = 0, limit = 200) {
    return this.db
      .prepare(
        'SELECT seq,kind,payload,created FROM lucent_events_v1 WHERE run=? AND seq>? ORDER BY seq LIMIT ?',
      )
      .all(run, after, Math.min(500, limit))
      .map((raw) => {
        const r = z
          .object({ seq: z.number(), kind: z.string(), payload: z.string(), created: z.number() })
          .parse(raw);
        return { seq: r.seq, kind: r.kind, created: r.created, data: JSON.parse(r.payload) as unknown };
      });
  }
  state() {
    return z
      .object({ mode: modeSchema, active: z.string().nullable(), generation: z.number().int() })
      .parse(this.db.prepare('SELECT mode,active,generation FROM lucent_state_v1 WHERE id=1').get());
  }
  setMode(mode: Mode) {
    this.db.transaction(() => {
      this.db
        .prepare('UPDATE lucent_state_v1 SET mode=?,generation=generation+1 WHERE id=1 AND mode!=?')
        .run(mode, mode);
      this.append('profile', 'mode', { mode });
    })();
  }
  policy(revision: string | null) {
    if (!revision) return null;
    const row = z
      .object({ body: z.string() })
      .parse(this.db.prepare('SELECT body FROM lucent_policies_v1 WHERE revision=?').get(revision));
    return policy.parse(JSON.parse(row.body));
  }
  start(run: string) {
    this.db.transaction(() => {
      const state = this.state();
      if (state.mode === 'off') throw Error('Cognition is off');
      this.db.prepare("INSERT INTO lucent_runs_v1 VALUES(?,'running',?)").run(run, state.generation);
    })();
  }
  finish(run: string, result: Record<string, unknown>, candidate: Omit<Policy, 'revision' | 'prior'> | null) {
    return this.db.transaction(() => {
      const state = this.state();
      const row = z
        .object({ generation: z.number() })
        .parse(
          this.db.prepare("SELECT generation FROM lucent_runs_v1 WHERE id=? AND status='running'").get(run),
        );
      const activated = Boolean(
        candidate && state.mode === 'automatic-within-policy' && row.generation === state.generation,
      );
      if (candidate)
        this.db
          .prepare('INSERT INTO lucent_policies_v1 VALUES(?,?)')
          .run(run, JSON.stringify({ ...candidate, revision: run, prior: state.active }));
      if (activated)
        this.db.prepare('UPDATE lucent_state_v1 SET active=?,generation=generation+1 WHERE id=1').run(run);
      this.append(run, 'decision', {
        ...result,
        priorRevision: state.active,
        activeRevision: activated ? run : state.active,
        activated,
      });
      this.db.prepare("UPDATE lucent_runs_v1 SET status='completed' WHERE id=?").run(run);
      return activated;
    })();
  }
  interrupt(run: string, reason: string) {
    this.db.transaction(() => {
      const changed = this.db
        .prepare("UPDATE lucent_runs_v1 SET status='interrupted' WHERE id=? AND status='running'")
        .run(run);
      if (changed.changes) this.append(run, 'interrupted', { reason });
    })();
  }
  latestBelief(owner: string, scope: string, model: string) {
    const row = this.db
      .prepare(
        'SELECT revision,claim,assessment,run FROM lucent_beliefs_v1 WHERE owner=? AND scope=? AND model=? ORDER BY rowid DESC LIMIT 1',
      )
      .get(owner, scope, model);
    return row
      ? z
          .object({ revision: z.string(), claim: z.string(), assessment: z.string(), run: z.string() })
          .parse(row)
      : null;
  }
  revise(input: {
    revision: string;
    owner: string;
    scope: string;
    model: string;
    claim: string;
    assessment: string;
    run: string;
  }) {
    const prior = this.latestBelief(input.owner, input.scope, input.model);
    this.db
      .prepare('INSERT INTO lucent_beliefs_v1 VALUES(?,?,?,?,?,?,?,?)')
      .run(
        input.revision,
        input.owner,
        input.scope,
        input.model,
        input.claim,
        input.assessment,
        prior?.revision ?? null,
        input.run,
      );
    this.append(input.run, 'belief_revision', { ...input, parent: prior?.revision ?? null });
  }
  pendingProjectionCount() {
    return z
      .object({ count: z.number().int().nonnegative() })
      .parse(
        this.db.prepare('SELECT count(*) AS count FROM lucent_projection_v1 WHERE memory_id IS NULL').get(),
      ).count;
  }
  pendingProjections() {
    return this.db
      .prepare(
        'SELECT revision,content FROM lucent_projection_v1 WHERE memory_id IS NULL ORDER BY rowid LIMIT 10',
      )
      .all()
      .map((x) => z.object({ revision: z.string(), content: z.string() }).parse(x));
  }
  recover() {
    for (const raw of this.db.prepare("SELECT id FROM lucent_runs_v1 WHERE status='running'").all())
      this.interrupt(z.object({ id: z.string() }).parse(raw).id, 'runtime-restarted');
  }
  rollback(expected: string) {
    return this.db.transaction(() => {
      const state = this.state();
      if (state.active !== expected) throw Error('Active policy revision changed');
      const prior = this.policy(expected)!.prior;
      this.db.prepare('UPDATE lucent_state_v1 SET active=?,generation=generation+1 WHERE id=1').run(prior);
      this.append(expected, 'rollback', { from: expected, to: prior });
      return prior;
    })();
  }
  list() {
    return this.db.prepare('SELECT id,status FROM lucent_runs_v1 ORDER BY rowid DESC LIMIT 100').all();
  }
}
