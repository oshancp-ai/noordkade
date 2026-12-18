// Runs a load plan: one task per single order and per chain batch, plus the tasks they spawn
// (re-entries, corrections). Resolves when every task has finished.
import type { ClientContext } from './clients/common.ts';
import { runChainBatch } from './clients/chain.ts';
import { runPortal } from './clients/portal.ts';
import { runRep } from './clients/rep.ts';
import type { LoadPlan } from './plan.ts';

export type RunContext = Omit<ClientContext, 'spawn'>;

export async function runPlan(base: RunContext, plan: LoadPlan): Promise<void> {
  const pending = new Set<Promise<void>>();
  const errors: unknown[] = [];
  const track = (task: () => Promise<void>) => {
    const p = task().catch((err: unknown) => {
      errors.push(err);
    });
    pending.add(p);
    void p.finally(() => pending.delete(p));
  };
  const ctx: ClientContext = { ...base, spawn: track };

  const byRef = new Map(plan.orders.map((o) => [o.ref, o]));
  for (const o of plan.orders) {
    if (o.source === 'rep') track(() => runRep(ctx, o));
    else if (o.source === 'portal') track(() => runPortal(ctx, o));
  }
  for (const b of plan.batches) {
    track(() => runChainBatch(ctx, b, b.refs.map((r) => byRef.get(r)!), plan.reactive));
  }
  while (pending.size) await Promise.all([...pending]);
  if (errors.length) throw new AggregateError(errors, `${errors.length} client task(s) failed`);
}
