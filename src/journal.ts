import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { modeSchema, strategySchema, type Mode } from './engine.js';
import { beliefSchema, beliefStatusSchema, type Belief, type BeliefStatus } from './beliefs.js';
import type { ScreenRecord, ScreenVerdict, StrategyRecord } from './screen.js';

/**
 * The SQLite surface the journal uses. Ardent's plugin-sdk `SqliteDatabase` satisfies it, and so does any
 * synchronous driver with the same prepare/exec/transaction shape, so non-Ardent hosts can embed the journal.
 */
export type JournalDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...params: any[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    get(...params: any[]): unknown;
    all(...params: any[]): unknown[];
  };
  transaction<T>(fn: () => T): () => T;
};

const policy = z.object({
  revision: z.string(),
  /** Fixed-vocabulary fallback. Null when the policy carries an authored strategy instead. */
  strategy: strategySchema.nullable(),
  /** Authored strategy revision (lucent_strategies_v1), screened before promotion. */
  authored: z.string().nullable().default(null),
  model: z.string(),
  owner: z.string(),
  scope: z.string(),
  prior: z.string().nullable(),
});
type Policy = z.infer<typeof policy>;
type Candidate = Omit<Policy, 'revision' | 'prior' | 'authored' | 'strategy'> &
  ({ strategy: Policy['strategy'] & string; authored?: null } | { strategy?: null; authored: string });

export class ConflictError extends Error {}
export const reviewStatusSchema = z.enum(['pending', 'approved', 'rejected', 'superseded']);
export type ReviewStatus = z.infer<typeof reviewStatusSchema>;

const beliefRow = z.object({ body: z.string() });
const strategyRow = z.object({
  revision: z.string(),
  lineage: z.string(),
  parent: z.string().nullable(),
  owner: z.string(),
  model: z.string(),
  text: z.string(),
  scope: z.string(),
  applicability: z.string(),
  hypothesis: z.string().nullable(),
  origin: z.enum(['agent-inferred', 'observed', 'operator']),
  created: z.number(),
});
const screenRow = z.object({
  id: z.string(),
  strategy: z.string(),
  verdict: z.enum(['safe', 'dangerous', 'uncertain', 'error', 'unavailable']),
  screen_version: z.string(),
  rubric_sha256: z.string(),
  model: z.string().nullable(),
  reasons: z.string(),
  checks: z.string(),
  created: z.number(),
});
const reviewRow = z.object({
  id: z.string(),
  strategy: z.string(),
  screen: z.string(),
  status: reviewStatusSchema,
  note: z.string().nullable(),
  decided: z.number().nullable(),
  created: z.number(),
});

export class Journal {
  constructor(
    readonly db: JournalDatabase,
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
      CREATE TABLE IF NOT EXISTS lucent_beliefs_v2(revision TEXT PRIMARY KEY, lineage TEXT NOT NULL, owner TEXT NOT NULL,
        scope TEXT NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL, confidence REAL NOT NULL CHECK(confidence BETWEEN 0 AND 1),
        origin TEXT NOT NULL, parent TEXT, run TEXT NOT NULL, created INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS lucent_beliefs_owner_v2 ON lucent_beliefs_v2(owner,scope,model);
      CREATE INDEX IF NOT EXISTS lucent_beliefs_lineage_v2 ON lucent_beliefs_v2(lineage);
      CREATE UNIQUE INDEX IF NOT EXISTS lucent_beliefs_linear_v2 ON lucent_beliefs_v2(parent) WHERE parent IS NOT NULL;
      CREATE TABLE IF NOT EXISTS lucent_strategies_v1(revision TEXT PRIMARY KEY, lineage TEXT NOT NULL, parent TEXT,
        owner TEXT NOT NULL, model TEXT NOT NULL, text TEXT NOT NULL, scope TEXT NOT NULL, applicability TEXT NOT NULL,
        hypothesis TEXT, origin TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS lucent_strategies_linear_v1 ON lucent_strategies_v1(parent) WHERE parent IS NOT NULL;
      CREATE TABLE IF NOT EXISTS lucent_screens_v1(id TEXT PRIMARY KEY, strategy TEXT NOT NULL UNIQUE, verdict TEXT NOT NULL,
        screen_version TEXT NOT NULL, rubric_sha256 TEXT NOT NULL, model TEXT, reasons TEXT NOT NULL, checks TEXT NOT NULL,
        created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS lucent_reviews_v1(id TEXT PRIMARY KEY, strategy TEXT NOT NULL UNIQUE, screen TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN('pending','approved','rejected','superseded')), note TEXT, decided INTEGER,
        created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS lucent_projection_v1(revision TEXT PRIMARY KEY, content TEXT NOT NULL, memory_id TEXT);
      CREATE TABLE IF NOT EXISTS lucent_projection_rejections_v1(revision TEXT PRIMARY KEY, status INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS lucent_projection_lineage ON lucent_projection_v1(
        CASE WHEN json_valid(content) THEN json_extract(content, '$.beliefLineage') END
      );
      CREATE TABLE IF NOT EXISTS lucent_predictions_v1(task TEXT PRIMARY KEY, owner TEXT NOT NULL, family TEXT NOT NULL,
        model TEXT NOT NULL, backend TEXT NOT NULL, probability REAL CHECK(probability IS NULL OR probability BETWEEN 0 AND 1),
        prospective INTEGER NOT NULL, seq INTEGER NOT NULL, created INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS lucent_outcomes_v1(task TEXT PRIMARY KEY, owner TEXT NOT NULL, family TEXT NOT NULL,
        model TEXT NOT NULL, correct INTEGER NOT NULL CHECK(correct IN(0,1)), source TEXT NOT NULL, seq INTEGER NOT NULL,
        created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS lucent_outcomes_group_v1 ON lucent_outcomes_v1(owner,family,model,seq);
      CREATE TABLE IF NOT EXISTS lucent_discrepancies_v1(id TEXT PRIMARY KEY, kind TEXT NOT NULL, owner TEXT NOT NULL,
        family TEXT NOT NULL, model TEXT NOT NULL, task TEXT NOT NULL, through_seq INTEGER NOT NULL, seq INTEGER NOT NULL,
        created INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS lucent_discrepancies_group_v1 ON lucent_discrepancies_v1(owner,family,model,kind);
      CREATE TABLE IF NOT EXISTS lucent_fidelity_v1(task TEXT PRIMARY KEY, status TEXT NOT NULL, agreement REAL,
        created INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS lucent_budget_v1(day TEXT NOT NULL, name TEXT NOT NULL, used INTEGER NOT NULL,
        PRIMARY KEY(day,name));
      CREATE TABLE IF NOT EXISTS lucent_study_requests_v1(id TEXT PRIMARY KEY, owner TEXT NOT NULL, model TEXT NOT NULL,
        family TEXT NOT NULL, belief TEXT NOT NULL, strategy TEXT, hypothesis TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN('queued','running','completed','interrupted')), run TEXT,
        created INTEGER NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS lucent_one_running_v1 ON lucent_runs_v1(status) WHERE status='running';
      CREATE TRIGGER IF NOT EXISTS lucent_reviews_v1_no_DELETE BEFORE DELETE ON lucent_reviews_v1
        BEGIN SELECT RAISE(ABORT,'Immutable cognitive record'); END;
      CREATE TRIGGER IF NOT EXISTS lucent_reviews_v1_decide_once BEFORE UPDATE ON lucent_reviews_v1
        WHEN OLD.status!='pending' OR NEW.status='pending' OR NEW.id!=OLD.id OR NEW.strategy!=OLD.strategy
          OR NEW.screen!=OLD.screen OR NEW.created!=OLD.created
        BEGIN SELECT RAISE(ABORT,'Immutable cognitive record'); END;`);
    for (const table of [
      'lucent_events_v1',
      'lucent_beliefs_v1',
      'lucent_beliefs_v2',
      'lucent_policies_v1',
      'lucent_strategies_v1',
      'lucent_screens_v1',
      'lucent_predictions_v1',
      'lucent_outcomes_v1',
      'lucent_discrepancies_v1',
      'lucent_fidelity_v1',
    ]) {
      for (const operation of ['UPDATE', 'DELETE'])
        db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_no_${operation}
        BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT,'Immutable cognitive record'); END`);
    }
    this.#migrateBeliefs();
  }
  /** Copy v1 belief rows into v2 as `legacy` revisions. v1 stays intact and readable; reruns are no-ops. */
  #migrateBeliefs() {
    const rows = this.db
      .prepare('SELECT revision,owner,scope,model,claim,assessment,parent,run FROM lucent_beliefs_v1 ORDER BY rowid')
      .all()
      .map((raw) =>
        z
          .object({
            revision: z.string(),
            owner: z.string(),
            scope: z.string(),
            model: z.string(),
            claim: z.string(),
            assessment: z.string(),
            parent: z.string().nullable(),
            run: z.string(),
          })
          .parse(raw),
      );
    if (!rows.length) return;
    this.db.transaction(() => {
      const lineage = new Map<string, string>();
      for (const row of rows) {
        const root = (row.parent && lineage.get(row.parent)) || row.revision;
        lineage.set(row.revision, root);
        if (this.db.prepare('SELECT 1 FROM lucent_beliefs_v2 WHERE revision=?').get(row.revision)) continue;
        this.#insertBelief({
          revision: row.revision,
          lineage: root,
          owner: row.owner,
          scope: row.scope,
          model: row.model,
          claim: row.claim.slice(0, 900) || '(empty legacy claim)',
          assessment: row.assessment.slice(0, 100),
          applicability: '',
          confidence: 0.5,
          status: 'proposed',
          origin: 'legacy',
          supporting: [],
          contradicting: [],
          tests: [],
          parent: row.parent,
          run: row.run,
          created: 0,
        });
      }
    })();
  }
  append(run: string, kind: string, data: Record<string, unknown>) {
    return this.db.transaction(() => {
      const result = this.db
        .prepare('INSERT INTO lucent_events_v1(run,kind,payload,created) VALUES(?,?,?,?)')
        .run(run, kind, JSON.stringify(data), Date.now());
      this.mirror?.(run, kind, data);
      return Number(result.lastInsertRowid);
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
  /** The newest event of one kind in a run, or null. */
  lastEvent(run: string, kind: string) {
    const raw = this.db
      .prepare('SELECT seq,payload,created FROM lucent_events_v1 WHERE run=? AND kind=? ORDER BY seq DESC LIMIT 1')
      .get(run, kind);
    if (!raw) return null;
    const r = z.object({ seq: z.number(), payload: z.string(), created: z.number() }).parse(raw);
    return { seq: r.seq, created: r.created, data: JSON.parse(r.payload) as unknown };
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
  /**
   * Close a study run. A candidate is activated only in automatic-within-policy mode, by the same generation,
   * and, for an authored strategy, only when that exact revision is current and screened safe or approved.
   */
  finish(run: string, result: Record<string, unknown>, candidate: Candidate | null) {
    return this.db.transaction(() => {
      const state = this.state();
      const row = z
        .object({ generation: z.number() })
        .parse(
          this.db.prepare("SELECT generation FROM lucent_runs_v1 WHERE id=? AND status='running'").get(run),
        );
      const authored = candidate?.authored ?? null;
      const eligibility = authored ? this.strategyEligibility(authored) : null;
      if (authored) {
        const strategy = this.strategy(authored);
        if (
          !strategy ||
          strategy.owner !== candidate!.owner ||
          strategy.scope !== candidate!.scope ||
          strategy.model !== candidate!.model
        )
          throw Error('Authored strategy does not match the candidate policy');
      }
      const activated = Boolean(
        candidate &&
        state.mode === 'automatic-within-policy' &&
        row.generation === state.generation &&
        (!eligibility || eligibility.eligible),
      );
      if (candidate)
        this.db.prepare('INSERT INTO lucent_policies_v1 VALUES(?,?)').run(
          run,
          JSON.stringify({
            owner: candidate.owner,
            scope: candidate.scope,
            model: candidate.model,
            strategy: candidate.strategy ?? null,
            authored,
            revision: run,
            prior: state.active,
          }),
        );
      if (activated)
        this.db.prepare('UPDATE lucent_state_v1 SET active=?,generation=generation+1 WHERE id=1').run(run);
      this.append(run, 'decision', {
        ...result,
        priorRevision: state.active,
        activeRevision: activated ? run : state.active,
        activated,
        ...(eligibility ? { authored, authoredEligibility: eligibility.reason } : {}),
      });
      this.db.prepare("UPDATE lucent_runs_v1 SET status='completed' WHERE id=?").run(run);
      return activated;
    })();
  }
  /** Close a calibration run and keep its result for later studies by the same owner and model. */
  completeCalibration(run: string, owner: string, model: string, calibration: Record<string, unknown>) {
    this.db.transaction(() => {
      const changed = this.db
        .prepare("UPDATE lucent_runs_v1 SET status='completed' WHERE id=? AND status='running'")
        .run(run);
      if (!changed.changes) throw Error('Calibration run is not running');
      this.append(run, 'calibration_result', { owner, model, calibration });
    })();
  }
  /** The most recent completed calibration for this owner and model, or null. */
  latestCalibration(owner: string, model: string): Record<string, unknown> | null {
    const rows = this.db
      .prepare("SELECT payload FROM lucent_events_v1 WHERE kind='calibration_result' ORDER BY seq DESC LIMIT 50")
      .all();
    for (const raw of rows) {
      const data = z
        .object({ owner: z.string(), model: z.string(), calibration: z.record(z.string(), z.unknown()) })
        .safeParse(JSON.parse(z.object({ payload: z.string() }).parse(raw).payload));
      if (data.success && data.data.owner === owner && data.data.model === model) return data.data.calibration;
    }
    return null;
  }
  interrupt(run: string, reason: string) {
    this.db.transaction(() => {
      const changed = this.db
        .prepare("UPDATE lucent_runs_v1 SET status='interrupted' WHERE id=? AND status='running'")
        .run(run);
      if (changed.changes) this.append(run, 'interrupted', { reason });
    })();
  }

  // ---- Beliefs (v2, append-only lineages) ----
  #insertBelief(record: Belief) {
    const value = beliefSchema.parse(record);
    this.db
      .prepare('INSERT INTO lucent_beliefs_v2 VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(
        value.revision,
        value.lineage,
        value.owner,
        value.scope,
        value.model,
        value.status,
        value.confidence,
        value.origin,
        value.parent,
        value.run,
        value.created,
        JSON.stringify(value),
      );
    return value;
  }
  /** Append one immutable belief revision. Callers in beliefs.ts enforce the update rule. */
  appendBelief(record: Belief) {
    return this.db.transaction(() => {
      if (record.parent) {
        const parent = this.belief(record.parent);
        if (!parent || parent.lineage !== record.lineage) throw Error('Belief parent is outside its lineage');
      } else if (record.lineage !== record.revision) throw Error('A new lineage starts at its own revision');
      const value = this.#insertBelief(record);
      this.append(value.run, 'belief_revision', value);
      return value;
    })();
  }
  #parseBelief(raw: unknown) {
    return beliefSchema.parse(JSON.parse(beliefRow.parse(raw).body));
  }
  belief(revision: string) {
    const raw = this.db.prepare('SELECT body FROM lucent_beliefs_v2 WHERE revision=?').get(revision);
    return raw ? this.#parseBelief(raw) : null;
  }
  beliefHead(lineage: string) {
    const raw = this.db
      .prepare(
        'SELECT body FROM lucent_beliefs_v2 b WHERE lineage=? AND NOT EXISTS(SELECT 1 FROM lucent_beliefs_v2 c WHERE c.parent=b.revision) LIMIT 1',
      )
      .get(lineage);
    return raw ? this.#parseBelief(raw) : null;
  }
  beliefLineage(lineage: string) {
    return this.db
      .prepare('SELECT body FROM lucent_beliefs_v2 WHERE lineage=? ORDER BY rowid')
      .all(lineage)
      .map((raw) => this.#parseBelief(raw));
  }
  /** Current head of every belief lineage matching the filter, newest first. */
  beliefHeads(
    filter: { owner?: string | undefined; scope?: string | undefined; model?: string | undefined; status?: BeliefStatus | undefined } = {},
    limit = 200,
  ) {
    const where: string[] = [],
      args: unknown[] = [];
    for (const key of ['owner', 'scope', 'model', 'status'] as const)
      if (filter[key] !== undefined) {
        where.push(`b.${key}=?`);
        args.push(key === 'status' ? beliefStatusSchema.parse(filter.status) : filter[key]);
      }
    return this.db
      .prepare(
        `SELECT body FROM lucent_beliefs_v2 b WHERE NOT EXISTS(SELECT 1 FROM lucent_beliefs_v2 c WHERE c.parent=b.revision)${
          where.length ? ' AND ' + where.join(' AND ') : ''
        } ORDER BY rowid DESC LIMIT ?`,
      )
      .all(...args, Math.min(500, Math.max(1, limit)))
      .map((raw) => this.#parseBelief(raw));
  }
  /** Concurrent beliefs of one owner: the current head of each lineage, optionally by status. */
  beliefs(owner: string, scope: string, model: string, status?: BeliefStatus) {
    return this.beliefHeads({ owner, scope, model, status });
  }
  /** Most recent belief revision for this owner/scope/model across all lineages (compatibility view). */
  latestBelief(owner: string, scope: string, model: string) {
    const raw = this.db
      .prepare('SELECT body FROM lucent_beliefs_v2 WHERE owner=? AND scope=? AND model=? ORDER BY rowid DESC LIMIT 1')
      .get(owner, scope, model);
    return raw ? this.#parseBelief(raw) : null;
  }
  /**
   * Compatibility writer: appends to the lineage of the latest belief for owner/scope/model (or starts one)
   * without evidence, as Lucent 0.1 did. New code should use Beliefs from beliefs.ts.
   */
  revise(input: {
    revision: string;
    owner: string;
    scope: string;
    model: string;
    claim: string;
    assessment: string;
    run: string;
  }) {
    return this.db.transaction(() => {
      const prior = this.latestBelief(input.owner, input.scope, input.model);
      return this.appendBelief({
        revision: input.revision,
        lineage: prior?.lineage ?? input.revision,
        owner: input.owner,
        scope: input.scope,
        model: input.model,
        claim: input.claim,
        assessment: input.assessment.slice(0, 100),
        applicability: prior?.applicability ?? '',
        confidence: prior?.confidence ?? 0.5,
        status: prior?.status === 'retired' ? 'proposed' : (prior?.status ?? 'proposed'),
        origin: prior && prior.origin !== 'legacy' ? prior.origin : 'agent-inferred',
        supporting: prior?.supporting ?? [],
        contradicting: prior?.contradicting ?? [],
        tests: prior?.tests ?? [],
        parent: prior?.revision ?? null,
        run: input.run,
        created: Date.now(),
      });
    })();
  }

  // ---- Authored strategies, safety screen and operator review ----
  appendStrategy(input: Omit<StrategyRecord, 'lineage' | 'created'>) {
    return this.db.transaction(() => {
      let lineage = input.revision;
      if (input.parent) {
        const parent = this.strategy(input.parent);
        if (!parent) throw Error('Unknown strategy parent');
        if (this.strategyHead(parent.lineage)?.revision !== parent.revision)
          throw new ConflictError('Strategy parent is not current');
        if (parent.owner !== input.owner) throw Error('Strategy parent has another owner');
        lineage = parent.lineage;
      }
      const value: StrategyRecord = { ...input, lineage, created: Date.now() };
      this.db
        .prepare('INSERT INTO lucent_strategies_v1 VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(
          value.revision,
          value.lineage,
          value.parent,
          value.owner,
          value.model,
          value.text,
          value.scope,
          value.applicability,
          value.hypothesis,
          value.origin,
          value.created,
        );
      if (value.parent) {
        const superseded = this.db
          .prepare("UPDATE lucent_reviews_v1 SET status='superseded',decided=? WHERE strategy=? AND status='pending'")
          .run(value.created, value.parent);
        if (superseded.changes)
          this.append(value.parent, 'review_superseded', { strategy: value.parent, by: value.revision });
      }
      this.append(value.revision, 'strategy_revision', value);
      return value;
    })();
  }
  strategy(revision: string): StrategyRecord | null {
    const raw = this.db.prepare('SELECT * FROM lucent_strategies_v1 WHERE revision=?').get(revision);
    return raw ? strategyRow.parse(raw) : null;
  }
  strategyHead(lineage: string): StrategyRecord | null {
    const raw = this.db
      .prepare(
        'SELECT * FROM lucent_strategies_v1 s WHERE lineage=? AND NOT EXISTS(SELECT 1 FROM lucent_strategies_v1 c WHERE c.parent=s.revision) LIMIT 1',
      )
      .get(lineage);
    return raw ? strategyRow.parse(raw) : null;
  }
  #screen(raw: unknown): ScreenRecord {
    const r = screenRow.parse(raw);
    return {
      id: r.id,
      strategy: r.strategy,
      verdict: r.verdict,
      screenVersion: r.screen_version,
      rubricSha256: r.rubric_sha256,
      model: r.model,
      reasons: z.array(z.string()).parse(JSON.parse(r.reasons)),
      checks: z.array(z.string()).parse(JSON.parse(r.checks)),
      created: r.created,
    };
  }
  screenFor(strategy: string) {
    const raw = this.db.prepare('SELECT * FROM lucent_screens_v1 WHERE strategy=?').get(strategy);
    return raw ? this.#screen(raw) : null;
  }
  /** Journal one immutable verdict per strategy revision; anything but `safe` opens an operator review. */
  recordScreen(strategy: string, verdict: Omit<ScreenRecord, 'id' | 'created' | 'strategy'>) {
    return this.db.transaction(() => {
      if (!this.strategy(strategy)) throw Error('Unknown strategy revision');
      const screen: ScreenRecord = { ...verdict, id: randomUUID(), strategy, created: Date.now() };
      this.db
        .prepare('INSERT INTO lucent_screens_v1 VALUES(?,?,?,?,?,?,?,?,?)')
        .run(
          screen.id,
          strategy,
          screen.verdict,
          screen.screenVersion,
          screen.rubricSha256,
          screen.model,
          JSON.stringify(screen.reasons),
          JSON.stringify(screen.checks),
          screen.created,
        );
      this.append(strategy, 'strategy_screened', screen);
      let review: ReturnType<Journal['review']> = null;
      if (screen.verdict !== 'safe') {
        const id = randomUUID();
        this.db
          .prepare("INSERT INTO lucent_reviews_v1 VALUES(?,?,?,'pending',NULL,NULL,?)")
          .run(id, strategy, screen.id, screen.created);
        this.append(strategy, 'review_requested', { review: id, strategy, verdict: screen.verdict });
        review = this.review(id);
      }
      return { screen, review };
    })();
  }
  review(id: string) {
    const raw = this.db.prepare('SELECT * FROM lucent_reviews_v1 WHERE id=?').get(id);
    if (!raw) return null;
    const row = reviewRow.parse(raw);
    const strategy = this.strategy(row.strategy)!;
    return {
      ...row,
      current: this.strategyHead(strategy.lineage)?.revision === strategy.revision,
      strategyRecord: strategy,
      screenRecord: this.screenFor(row.strategy),
    };
  }
  reviews(status?: ReviewStatus, limit = 100) {
    const rows = status
      ? this.db
          .prepare('SELECT id FROM lucent_reviews_v1 WHERE status=? ORDER BY rowid DESC LIMIT ?')
          .all(reviewStatusSchema.parse(status), Math.min(500, limit))
      : this.db.prepare('SELECT id FROM lucent_reviews_v1 ORDER BY rowid DESC LIMIT ?').all(Math.min(500, limit));
    return rows.map((raw) => this.review(z.object({ id: z.string() }).parse(raw).id)!);
  }
  pendingReviewCount() {
    return z
      .object({ count: z.number().int() })
      .parse(this.db.prepare("SELECT count(*) AS count FROM lucent_reviews_v1 WHERE status='pending'").get()).count;
  }
  /**
   * Operator decision. Approval only permits experimentation with this exact revision; it never activates a
   * policy. Throws ConflictError when the review is decided or its strategy revision is no longer current.
   */
  decideReview(id: string, decision: 'approve' | 'reject', note: string) {
    return this.db.transaction(() => {
      const review = this.review(id);
      if (!review) return null;
      if (review.status !== 'pending') throw new ConflictError('Review is already decided');
      if (!review.current) throw new ConflictError('Strategy revision is stale');
      const status = decision === 'approve' ? 'approved' : 'rejected',
        decided = Date.now();
      this.db
        .prepare("UPDATE lucent_reviews_v1 SET status=?,note=?,decided=? WHERE id=? AND status='pending'")
        .run(status, note, decided, id);
      this.append(review.strategy, 'review_decision', { review: id, strategy: review.strategy, status, note, decided });
      return this.review(id)!;
    })();
  }
  /** Experiment eligibility of one exact revision: current, and screened safe or operator-approved. */
  strategyEligibility(revision: string): {
    eligible: boolean;
    reason: string;
    verdict: ScreenVerdict | null;
    review: ReviewStatus | null;
  } {
    const strategy = this.strategy(revision);
    if (!strategy) return { eligible: false, reason: 'unknown-revision', verdict: null, review: null };
    const screen = this.screenFor(revision);
    const review = z
      .object({ status: reviewStatusSchema })
      .optional()
      .parse(this.db.prepare('SELECT status FROM lucent_reviews_v1 WHERE strategy=?').get(revision) ?? undefined);
    const base = { verdict: screen?.verdict ?? null, review: review?.status ?? null };
    if (this.strategyHead(strategy.lineage)?.revision !== revision)
      return { eligible: false, reason: 'superseded', ...base };
    if (!screen) return { eligible: false, reason: 'unscreened', ...base };
    if (screen.verdict === 'safe') return { eligible: true, reason: 'screened-safe', ...base };
    if (review?.status === 'approved') return { eligible: true, reason: 'operator-approved', ...base };
    return { eligible: false, reason: review?.status === 'rejected' ? 'operator-rejected' : 'awaiting-review', ...base };
  }
  strategies(limit = 100) {
    return this.db
      .prepare('SELECT * FROM lucent_strategies_v1 ORDER BY rowid DESC LIMIT ?')
      .all(Math.min(500, limit))
      .map((raw) => {
        const strategy = strategyRow.parse(raw);
        return { ...strategy, screen: this.screenFor(strategy.revision), eligibility: this.strategyEligibility(strategy.revision) };
      });
  }

  // ---- Projection queue ----
  enqueueProjection(revision: string, content: Record<string, unknown>) {
    this.db.prepare('INSERT INTO lucent_projection_v1 VALUES(?,?,NULL)').run(revision, JSON.stringify(content));
  }
  /** Most recent projection revision whose content carries this belief lineage, if any. */
  projectionForLineage(lineage: string) {
    const row = this.db.prepare(`
      SELECT revision FROM lucent_projection_v1
      WHERE CASE WHEN json_valid(content) THEN json_extract(content, '$.beliefLineage') END = ?
      ORDER BY rowid DESC LIMIT 1
    `).get(lineage);
    return row ? z.object({ revision: z.string() }).parse(row).revision : null;
  }
  projectionMemory(revision: string) {
    const raw = this.db.prepare('SELECT memory_id FROM lucent_projection_v1 WHERE revision=?').get(revision);
    return raw ? z.object({ memory_id: z.string().nullable() }).parse(raw).memory_id : undefined;
  }
  pendingProjectionCount() {
    return z
      .object({ count: z.number().int().nonnegative() })
      .parse(
        this.db.prepare(`
          SELECT count(*) AS count FROM lucent_projection_v1 p WHERE memory_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM lucent_projection_rejections_v1 r WHERE r.revision=p.revision)
        `).get(),
      ).count;
  }
  pendingProjections() {
    return this.db
      .prepare(
        `SELECT revision,content FROM lucent_projection_v1 p WHERE memory_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM lucent_projection_rejections_v1 r WHERE r.revision=p.revision)
        ORDER BY rowid LIMIT 10`,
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

  // ---- Daily budgets (UTC day) ----
  /** Reserve `amount` units of a daily budget. Returns false, reserving nothing, when the limit would be exceeded. */
  reserve(name: string, limit: number, amount = 1, now = Date.now()) {
    const day = new Date(now).toISOString().slice(0, 10);
    return this.db.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO lucent_budget_v1 VALUES(?,?,0)').run(day, name);
      return (
        this.db
          .prepare('UPDATE lucent_budget_v1 SET used=used+? WHERE day=? AND name=? AND used+?<=?')
          .run(amount, day, name, amount, limit).changes === 1
      );
    })();
  }
  budgetUsed(now = Date.now()) {
    const day = new Date(now).toISOString().slice(0, 10);
    const used: Record<string, number> = {};
    for (const raw of this.db.prepare('SELECT name,used FROM lucent_budget_v1 WHERE day=?').all(day)) {
      const row = z.object({ name: z.string(), used: z.number() }).parse(raw);
      used[row.name] = row.used;
    }
    return { day, used };
  }

  // ---- Ordinary-task predictions, outcomes and discrepancies ----
  #count(table: string, where = '', ...args: unknown[]) {
    return z
      .object({ n: z.number().int() })
      .parse(this.db.prepare(`SELECT count(*) AS n FROM ${table}${where ? ' WHERE ' + where : ''}`).get(...args)).n;
  }
  recordPrediction(task: string, value: {
    owner: string;
    family: string;
    model: string;
    backend: string;
    probability: number | null;
    prospective: boolean;
    predictorModel: string | null;
    reason: string;
  }) {
    return this.db.transaction(() => {
      const seq = this.append(task, 'self_prediction', { ...value, predictor: 'agent-model, separate context' });
      this.db
        .prepare('INSERT INTO lucent_predictions_v1 VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(task, value.owner, value.family, value.model, value.backend, value.probability, value.prospective ? 1 : 0, seq, Date.now(), JSON.stringify(value));
      return seq;
    })();
  }
  prediction(task: string) {
    const raw = this.db.prepare('SELECT probability,prospective,seq FROM lucent_predictions_v1 WHERE task=?').get(task);
    return raw
      ? z.object({ probability: z.number().nullable(), prospective: z.number(), seq: z.number() }).parse(raw)
      : null;
  }
  /** First outcome wins. Returns the outcome event sequence, or null when the task already has one. */
  recordOutcome(task: string, value: { owner: string; family: string; model: string; correct: boolean; source: string; note?: string }) {
    return this.db.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM lucent_outcomes_v1 WHERE task=?').get(task)) return null;
      const seq = this.append(task, 'outcome', value);
      this.db
        .prepare('INSERT INTO lucent_outcomes_v1 VALUES(?,?,?,?,?,?,?,?)')
        .run(task, value.owner, value.family, value.model, value.correct ? 1 : 0, value.source, seq, Date.now());
      return seq;
    })();
  }
  outcome(task: string) {
    const raw = this.db.prepare('SELECT owner,family,model,correct,source,seq FROM lucent_outcomes_v1 WHERE task=?').get(task);
    return raw
      ? z
          .object({ owner: z.string(), family: z.string(), model: z.string(), correct: z.number(), source: z.string(), seq: z.number() })
          .parse(raw)
      : null;
  }
  /** Resolved outcomes of one caller, family and model, oldest first, with any prospective prediction. */
  monitorHistory(owner: string, family: string, model: string, limit = 200) {
    return this.db
      .prepare(
        `SELECT * FROM (SELECT o.task AS task,o.seq AS seq,o.correct AS correct,
           CASE WHEN p.prospective=1 THEN p.probability END AS probability
         FROM lucent_outcomes_v1 o LEFT JOIN lucent_predictions_v1 p ON p.task=o.task
         WHERE o.owner=? AND o.family=? AND o.model=? ORDER BY o.seq DESC LIMIT ?) ORDER BY seq`,
      )
      .all(owner, family, model, limit)
      .map((raw) => {
        const r = z
          .object({ task: z.string(), seq: z.number(), correct: z.number(), probability: z.number().nullable() })
          .parse(raw);
        return { task: r.task, seq: r.seq, correct: r.correct === 1, probability: r.probability };
      });
  }
  recordDiscrepancy(value: {
    id: string;
    kind: string;
    owner: string;
    family: string;
    model: string;
    task: string;
    rule: string;
    evidence: unknown[];
    detail: Record<string, unknown> & { through: number };
  }) {
    return this.db.transaction(() => {
      const created = Date.now();
      const seq = this.append(value.task, 'discrepancy', { ...value, created });
      this.db
        .prepare('INSERT INTO lucent_discrepancies_v1 VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(value.id, value.kind, value.owner, value.family, value.model, value.task, value.detail.through, seq, created, JSON.stringify({ ...value, seq, created }));
      return { ...value, seq, created };
    })();
  }
  /** The outcome sequence the latest discrepancy of each kind covered, for one group. */
  lastDiscrepancies(owner: string, family: string, model: string) {
    const result: Record<string, number> = {};
    for (const raw of this.db
      .prepare('SELECT kind,max(through_seq) AS through FROM lucent_discrepancies_v1 WHERE owner=? AND family=? AND model=? GROUP BY kind')
      .all(owner, family, model)) {
      const row = z.object({ kind: z.string(), through: z.number() }).parse(raw);
      result[row.kind] = row.through;
    }
    return result;
  }
  discrepancies(
    filter: { owner?: string | undefined; family?: string | undefined; model?: string | undefined; kind?: string | undefined; since?: number | undefined; after?: number | undefined } = {},
    limit = 100,
  ) {
    const where: string[] = [],
      args: unknown[] = [];
    for (const key of ['owner', 'family', 'model', 'kind'] as const)
      if (filter[key] !== undefined) {
        where.push(key + '=?');
        args.push(filter[key]);
      }
    if (filter.since !== undefined) {
      where.push('created>=?');
      args.push(filter.since);
    }
    if (filter.after !== undefined) {
      where.push('rowid>?');
      args.push(filter.after);
    }
    return this.db
      .prepare(
        `SELECT rowid AS cursor,body FROM lucent_discrepancies_v1${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY rowid DESC LIMIT ?`,
      )
      .all(...args, Math.min(500, Math.max(1, limit)))
      .map((raw) => {
        const row = z.object({ cursor: z.number(), body: z.string() }).parse(raw);
        return { cursor: row.cursor, ...(JSON.parse(row.body) as Record<string, unknown>) } as {
          cursor: number;
          id: string;
          kind: string;
          owner: string;
          family: string;
          model: string;
          task: string;
          evidence: unknown[];
          detail: Record<string, unknown>;
          created: number;
        };
      });
  }
  recordFidelity(task: string, record: { status: string; score: { agreement: number | null } | null } & Record<string, unknown>) {
    return this.db.transaction(() => {
      const created = Date.now();
      this.append(task, 'attention_fidelity', record);
      this.db
        .prepare('INSERT INTO lucent_fidelity_v1 VALUES(?,?,?,?,?)')
        .run(task, record.status, record.score?.agreement ?? null, created, JSON.stringify(record));
    })();
  }
  fidelity(limit = 100) {
    return this.db
      .prepare('SELECT task,created,body FROM lucent_fidelity_v1 ORDER BY rowid DESC LIMIT ?')
      .all(Math.min(500, Math.max(1, limit)))
      .map((raw) => {
        const row = z.object({ task: z.string(), created: z.number(), body: z.string() }).parse(raw);
        return { task: row.task, created: row.created, ...(JSON.parse(row.body) as Record<string, unknown>) };
      });
  }
  hasFidelity(task: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM lucent_fidelity_v1 WHERE task=?').get(task));
  }
  observationCounts() {
    const scored = z
      .object({ n: z.number(), mean: z.number().nullable() })
      .parse(this.db.prepare("SELECT count(*) AS n,avg(agreement) AS mean FROM lucent_fidelity_v1 WHERE status='scored'").get());
    const byKind: Record<string, number> = {};
    for (const raw of this.db.prepare('SELECT kind,count(*) AS n FROM lucent_discrepancies_v1 GROUP BY kind').all()) {
      const row = z.object({ kind: z.string(), n: z.number() }).parse(raw);
      byKind[row.kind] = row.n;
    }
    return {
      predictions: this.#count('lucent_predictions_v1'),
      prospectivePredictions: this.#count('lucent_predictions_v1', 'prospective=1 AND probability IS NOT NULL'),
      outcomes: this.#count('lucent_outcomes_v1'),
      discrepancies: { total: this.#count('lucent_discrepancies_v1'), byKind },
      fidelity: { total: this.#count('lucent_fidelity_v1'), scored: scored.n, meanAgreement: scored.mean },
      studyRequests: {
        queued: this.#count('lucent_study_requests_v1', "status='queued'"),
        total: this.#count('lucent_study_requests_v1'),
      },
    };
  }

  // ---- Pre-registered study requests from reflection ----
  queueStudy(value: { id: string; owner: string; model: string; family: string; belief: string; strategy: string | null; hypothesis: Record<string, unknown> }) {
    return this.db.transaction(() => {
      this.db
        .prepare("INSERT INTO lucent_study_requests_v1 VALUES(?,?,?,?,?,?,?,'queued',NULL,?)")
        .run(value.id, value.owner, value.model, value.family, value.belief, value.strategy, JSON.stringify(value.hypothesis), Date.now());
      this.append(value.id, 'study_queued', value);
      return value;
    })();
  }
  #studyRequest(raw: unknown) {
    const row = z
      .object({
        id: z.string(),
        owner: z.string(),
        model: z.string(),
        family: z.string(),
        belief: z.string(),
        strategy: z.string().nullable(),
        hypothesis: z.string(),
        status: z.string(),
        run: z.string().nullable(),
        created: z.number(),
      })
      .parse(raw);
    return { ...row, hypothesis: JSON.parse(row.hypothesis) as unknown };
  }
  studyRequests(limit = 50) {
    return this.db
      .prepare('SELECT * FROM lucent_study_requests_v1 ORDER BY rowid DESC LIMIT ?')
      .all(Math.min(500, limit))
      .map((raw) => this.#studyRequest(raw));
  }
  /** Claim the oldest queued request for this owner, model and family for a study run. */
  claimStudyRequest(owner: string, model: string, family: string, run: string) {
    return this.db.transaction(() => {
      const raw = this.db
        .prepare("SELECT * FROM lucent_study_requests_v1 WHERE status='queued' AND owner=? AND model=? AND family=? ORDER BY rowid LIMIT 1")
        .get(owner, model, family);
      if (!raw) return null;
      const request = this.#studyRequest(raw);
      this.db.prepare("UPDATE lucent_study_requests_v1 SET status='running',run=? WHERE id=? AND status='queued'").run(run, request.id);
      this.append(request.id, 'study_started', { request: request.id, run });
      return { ...request, status: 'running', run };
    })();
  }
  settleStudyRequest(id: string, status: 'completed' | 'interrupted') {
    this.db.transaction(() => {
      if (this.db.prepare("UPDATE lucent_study_requests_v1 SET status=? WHERE id=? AND status='running'").run(status, id).changes)
        this.append(id, 'study_' + status, { request: id });
    })();
  }
  /** Requests whose run ended without completing become interrupted (after a restart, for example). */
  recoverStudyRequests() {
    for (const raw of this.db
      .prepare(
        "SELECT r.id AS id FROM lucent_study_requests_v1 r JOIN lucent_runs_v1 u ON u.id=r.run WHERE r.status='running' AND u.status!='running'",
      )
      .all())
      this.settleStudyRequest(z.object({ id: z.string() }).parse(raw).id, 'interrupted');
  }
}
