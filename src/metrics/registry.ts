// Metric registries. Labels are bounded sets only: never order numbers, client keys or client
// refs (cardinality is cost; test/metrics/cardinality.test.ts checks it).
import { collectDefaultMetrics, Registry } from 'prom-client';

/** A registry for one process. Default process metrics (CPU, memory) only for real processes. */
export function newRegistry(withProcessMetrics = false): Registry {
  const registry = new Registry();
  if (withProcessMetrics) collectDefaultMetrics({ register: registry, prefix: 'nk_' });
  return registry;
}

export { Registry };
