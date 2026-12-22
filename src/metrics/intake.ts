// Intake metrics: requests per route template, latency in REAL seconds (our own processing time;
// the 2 s page applies to it), order outcomes per source, and repeats of known keys.
import { Counter, Histogram, type Registry } from 'prom-client';
import type { SubmitResult } from '../intake/submit.ts';

export type OrderOutcome = 'accepted' | 'merged' | 'held' | 'rejected' | 'conflict' | 'known';

/** The metric outcome of one submission: a repeat of a known key counts as `known`. */
export function outcomeOf(r: SubmitResult): OrderOutcome {
  switch (r.kind) {
    case 'stored':
      return 'known';
    case 'rejected':
      return r.known ? 'known' : 'rejected';
    default:
      return r.kind;
  }
}

export interface IntakeMetrics {
  request(route: string, method: string, code: number, realSeconds: number): void;
  order(source: string, outcome: OrderOutcome): void;
  finished(state: 'CLOSED_DUPLICATE'): void;
}

export const noIntakeMetrics: IntakeMetrics = { request() {}, order() {}, finished() {} };

export function intakeMetrics(registry: Registry): IntakeMetrics {
  const requests = new Counter({
    name: 'nk_http_requests_total',
    help: 'Intake HTTP requests by route template, method and status code',
    labelNames: ['route', 'method', 'code'],
    registers: [registry],
  });
  const duration = new Histogram({
    name: 'nk_http_request_duration_seconds',
    help: 'Intake request duration in REAL seconds (own processing time), by route template',
    labelNames: ['route', 'method'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30],
    registers: [registry],
  });
  const orders = new Counter({
    name: 'nk_intake_orders_total',
    help: 'Order submissions by source and outcome (known = a repeat of a known key, answered with the stored outcome)',
    labelNames: ['source', 'outcome'],
    registers: [registry],
  });
  const knownKey = new Counter({
    name: 'nk_intake_known_key_total',
    help: 'Repeat submissions of a known idempotency key (rep, chain): our answers may not be reaching clients',
    labelNames: ['source'],
    registers: [registry],
  });
  const finished = new Counter({
    name: 'nk_orders_finished_total',
    help: 'Orders reaching a final state',
    labelNames: ['state'],
    registers: [registry],
  });
  // Known series start at 0, so increase() and rate() see their first event.
  for (const source of ['rep', 'portal', 'chain']) for (const outcome of ['accepted', 'merged', 'held', 'rejected', 'conflict', 'known']) orders.inc({ source, outcome }, 0);
  for (const source of ['rep', 'chain']) knownKey.inc({ source }, 0);
  for (const route of ['/orders', '/chain-batches']) requests.inc({ route, method: 'POST', code: '503' }, 0);
  finished.inc({ state: 'CLOSED_DUPLICATE' }, 0);

  return {
    request(route, method, code, realSeconds) {
      requests.inc({ route, method, code: String(code) });
      duration.observe({ route, method }, realSeconds);
    },
    order(source, outcome) {
      orders.inc({ source, outcome });
      if (outcome === 'known') knownKey.inc({ source });
    },
    finished(state) {
      finished.inc({ state });
    },
  };
}
