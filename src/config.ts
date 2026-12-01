import { z } from 'zod';
import { defaultScopes, scopeAllowlist } from './beliefs.js';

/**
 * Per-profile Lucent settings from Ardent's `plugins_config.lucent` (Ardent 3.8.0 or later), read with
 * `ctx.pluginConfig('lucent')`. Settings are configuration only: they never grant tools, scopes or approvals.
 * Every feature added in 0.2.0 stays off until its setting is present.
 */
const familyName = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u);
const rate = z.number().min(0).max(1);
const perDay = z.number().int().min(0).max(10_000);
const envName = z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/u);

export const familySchema = z.union([
  familyName,
  z
    .object({ name: familyName, prefixes: z.array(z.string().min(1).max(200)).min(1).max(8) })
    .strict(),
]);
export const lucentSettingsSchema = z
  .object({
    /** Task families (belief and strategy scopes). Strings use the built-in matchers; objects add prompt prefixes. */
    families: z.array(familySchema).min(1).max(16).optional(),
    sampling: z
      .object({
        /** Fraction of ordinary direct tasks that get one prospective self-prediction. 0 keeps monitoring off. */
        rate: rate.default(0),
        /** Fraction of completed sampled-family tasks that get an attention-fidelity measurement. */
        fidelity_rate: rate.default(0),
      })
      .strict()
      .prefault({}),
    budgets: z
      .object({
        prediction_calls_per_day: perDay.default(50),
        regulations_per_day: perDay.default(100),
        reflection_calls_per_day: perDay.default(4),
        fidelity_calls_per_day: perDay.default(40),
        study_launches_per_day: perDay.default(1),
      })
      .strict()
      .prefault({}),
    monitor: z
      .object({
        high_confidence: z.number().min(0.5).max(1).default(0.8),
        window: z.number().int().min(3).max(100).default(10),
        repeated_failures: z.number().int().min(2).max(50).default(3),
        drift_threshold: z.number().min(0.05).max(1).default(0.25),
        drift_min_samples: z.number().int().min(3).max(200).default(5),
        mismatch_streak: z.number().int().min(2).max(50).default(3),
        /** A prospective success probability below this asks for a second pass (advise and above). */
        reconsider_below: rate.default(0.35),
        /** How long a discrepancy keeps informing regulation. */
        lookback_hours: z.number().int().min(1).max(24 * 90).default(72),
      })
      .strict()
      .prefault({}),
    /** Scheduled reflection. Absent means off. */
    reflection: z
      .object({
        every_minutes: z.number().int().min(5).max(1440),
        max_hypotheses: z.number().int().min(1).max(4).default(1),
        /** Start a queued pre-registered study as an ordinary Ardent task (advise and above). */
        launch_studies: z.boolean().default(false),
      })
      .strict()
      .optional(),
    fidelity: z
      .object({
        /** Claimed sources replayed per task; each is matched with one unclaimed source. */
        max_claimed: z.number().int().min(1).max(4).default(2),
        /** Answers whose lexical similarity falls below this count as changed. */
        change_threshold: z.number().min(0.1).max(0.95).default(0.6),
      })
      .strict()
      .prefault({}),
    /**
     * Studies and calibrations. `concurrency` is how many held-out (or calibration) batches may be in flight at
     * once, 1 to 4; within a batch each forecast still precedes its solve call. The llama.cpp server needs at
     * least that many slots (`--parallel`); otherwise the extra requests only queue.
     */
    study: z
      .object({ concurrency: z.number().int().min(1).max(4).default(1) })
      .strict()
      .prefault({}),
    /** Screen model, preferably a different model than the agent's. Uses the llama.cpp-compatible client. */
    screen: z
      .object({ base_url: z.string().url().max(500), model: z.string().min(1).max(200), api_key_env: envName.optional() })
      .strict()
      .optional(),
  })
  .strict();
export type LucentSettings = z.infer<typeof lucentSettingsSchema>;
export type FamilyMatcher = { name: string; prefixes: readonly string[] | 'built-in' };
export type ResolvedSettings = LucentSettings & {
  valid: boolean;
  issues: string[];
  scopes: readonly string[];
  matchers: readonly FamilyMatcher[];
};

/** Prompt prefixes of the families Lucent's own corpus and challenges use. `general` matches any other task. */
export const builtInFamilies: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'source-packets': Object.freeze(['Source packet:']),
});

/**
 * Validate the plugin settings. Invalid settings fail closed: every 0.2.0 feature stays off and the issues are
 * reported in `/status`. Scopes fall back to `scopes`, then `LUCENT_TASK_FAMILIES`, then `source-packets`.
 */
export function resolveSettings(
  raw: unknown,
  fallback: { scopes?: readonly string[] | string | undefined; env?: string | undefined } = {},
): ResolvedSettings {
  const parsed = lucentSettingsSchema.safeParse(raw ?? {});
  const value = parsed.success ? parsed.data : lucentSettingsSchema.parse({});
  const issues = parsed.success
    ? []
    : parsed.error.issues.slice(0, 10).map((issue) => (issue.path.join('.') || 'settings') + ': ' + issue.message);
  const configured = parsed.success ? value.families : undefined;
  const scopes = scopeAllowlist(
    fallback.scopes ?? configured?.map((f) => (typeof f === 'string' ? f : f.name)) ?? fallback.env,
  );
  const matchers = scopes.map((name): FamilyMatcher => {
    const custom = configured?.find((f) => typeof f !== 'string' && f.name === name);
    return custom && typeof custom !== 'string' ? { name, prefixes: custom.prefixes } : { name, prefixes: 'built-in' };
  });
  if (!parsed.success)
    return {
      ...value,
      sampling: { rate: 0, fidelity_rate: 0 },
      valid: false,
      issues,
      scopes: scopes.length ? scopes : defaultScopes,
      matchers,
    };
  return { ...value, valid: true, issues, scopes, matchers };
}

/** The first allowed family whose prefix starts the prompt; `general` (when allowed) takes everything else. */
export function classifyFamily(prompt: string, matchers: readonly FamilyMatcher[]): string | null {
  const text = prompt.trimStart();
  for (const matcher of matchers) {
    const prefixes = matcher.prefixes === 'built-in' ? (builtInFamilies[matcher.name] ?? []) : matcher.prefixes;
    if (prefixes.some((prefix) => text.startsWith(prefix))) return matcher.name;
  }
  return matchers.some((m) => m.name === 'general') ? 'general' : null;
}
