import { z } from 'zod';
import type { ArdentCliCommand } from '@hivemagnus/ardent/plugin-sdk';
import { futureDatePacket } from './challenge.js';
import { modeSchema } from './engine.js';

export const lucentCommand: ArdentCliCommand = {
  description: 'Lucent status, mode, study, cancel, evidence, and rollback (JSON)',
  async run({ config, env, words, print }) {
    const token = env[config.api.token_env];
    if (!token) throw Error('Management token is unavailable');
    const [action = 'status', arg, extra] = words;
    const id = () => z.string().uuid().parse(arg);
    const api = '/api/v1/',
      plugin = api + 'plugins/lucent/';
    let method = 'GET',
      path = plugin + 'status',
      body: object | undefined;
    if (action === 'mode') {
      method = 'PUT';
      path = plugin + 'mode';
      body = { mode: modeSchema.parse(arg) };
    } else if (action === 'study') {
      method = 'POST';
      path = api + 'tasks';
      body = { prompt: '/lucent study evidence-selection', idempotency_key: crypto.randomUUID() };
    } else if (action === 'challenge') {
      method = 'POST';
      path = api + 'tasks';
      body = { prompt: futureDatePacket, idempotency_key: crypto.randomUUID() };
    } else if (action === 'resolve') {
      method = 'POST';
      path = plugin + 'challenges';
      body = { task: id(), revision: z.string().uuid().parse(extra) };
    } else if (action === 'cancel') {
      method = 'POST';
      path = api + 'tasks/' + id() + '/cancel';
    } else if (action === 'evidence') {
      path =
        plugin +
        'runs/' +
        id() +
        '?after=' +
        z.coerce
          .number()
          .int()
          .nonnegative()
          .parse(extra ?? 0);
    } else if (action === 'memory') {
      path = plugin + 'projections/' + id();
    } else if (action === 'retry-memory') {
      method = 'POST';
      path = plugin + 'projections/retry';
    } else if (action === 'rollback') {
      method = 'POST';
      path = plugin + 'rollback';
      body = { revision: id() };
    } else if (action !== 'status')
      throw Error('Use lucent status|mode|study|challenge|resolve|cancel|evidence|rollback');
    const response = await fetch(new URL(path, 'http://127.0.0.1:' + config.api.port), {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw Error('Lucent management HTTP ' + response.status);
    print(await response.json());
  },
};
