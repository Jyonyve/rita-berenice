import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'drizzle-orm';
import { getDatabase } from '../db/postgresClient.js';

export interface RecapModelBudget {
  sessionId: string;
  windowStart: number;
  kind: 'factual' | 'relationship';
  inputVersion: string;
}

const context = new AsyncLocalStorage<RecapModelBudget>();
export const withRecapModelBudget = <T>(budget: RecapModelBudget, task: () => Promise<T>): Promise<T> =>
  context.run(budget, task);
export const hasRecapModelBudget = (): boolean => context.getStore() !== undefined;

/** Reservations are never refunded: a crash cannot prove the provider did not receive a request. */
export const reserveRecapModelRequest = async (budget = context.getStore()): Promise<void> => {
  if (!budget) return;
  const result = await getDatabase().execute(sql`
    insert into recap_model_budgets (session_id, window_start, kind, input_version, requests)
    values (${budget.sessionId}, ${budget.windowStart}, ${budget.kind}, ${budget.inputVersion}, 1)
    on conflict (session_id, window_start, kind, input_version)
    do update set requests = recap_model_budgets.requests + 1, updated_at = now()
    where recap_model_budgets.requests < 3
    returning requests`);
  if (!result.rows.length) throw new Error('Recap model request budget exhausted (3 requests per input version).');
};
