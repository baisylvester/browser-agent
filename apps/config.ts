import { DemoModel, CompatibleModel, type Model } from '../packages/model.js';
import type { RuntimeRole } from '../packages/runtime/runtime.js';

/** Model selected by MODEL_PROVIDER; shared by the API and worker processes. */
export function modelFromEnv(): { provider: string; model: Model } {
  const provider = process.env.MODEL_PROVIDER ?? 'demo';
  if (!['demo', 'compatible'].includes(provider))
    throw new Error('MODEL_PROVIDER must be demo or compatible.');
  if (provider === 'compatible' && (!process.env.MODEL_API_KEY || !process.env.MODEL_NAME))
    throw new Error('Set MODEL_API_KEY and MODEL_NAME for the compatible provider.');
  const model =
    provider === 'compatible'
      ? new CompatibleModel({
          baseUrl: process.env.MODEL_BASE_URL ?? 'https://api.openai.com/v1',
          apiKey: process.env.MODEL_API_KEY!,
          model: process.env.MODEL_NAME!,
          workspaceId: process.env.MODEL_WORKSPACE_ID,
        })
      : new DemoModel();
  return { provider, model };
}

/** AGENT_RUNTIME: in-process (default) runs steps in the API; queued hands them to workers. */
export function apiRoleFromEnv(): RuntimeRole {
  const mode = process.env.AGENT_RUNTIME ?? 'in-process';
  if (mode === 'in-process') return 'in-process';
  if (mode === 'queued') {
    if (!process.env.DATABASE_URL)
      throw new Error('AGENT_RUNTIME=queued needs DATABASE_URL (PostgreSQL).');
    return 'api';
  }
  throw new Error('AGENT_RUNTIME must be in-process or queued.');
}

export function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer.`);
  return value;
}
