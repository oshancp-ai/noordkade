// Relay metrics, per replica (Prometheus' instance label tells replicas apart; rules aggregate).
// Warehouse call duration is in VIRTUAL seconds: the simulated warehouse's 8 s is virtual time.
import { Counter, Gauge, Histogram, type Registry } from 'prom-client';
import type { CircuitState } from '../worker/circuit.ts';

export type AnswerClass = '2xx' | '409' | '422' | '503' | 'timeout' | '429';

export interface RelayMetrics {
  callStarted(): void;
  callEnded(cls: AnswerClass, virtualSeconds: number): void;
  circuit(state: CircuitState): void;
  finished(state: 'FULFILLED' | 'FAILED'): void;
}

export const noRelayMetrics: RelayMetrics = { callStarted() {}, callEnded() {}, circuit() {}, finished() {} };

const CIRCUIT_VALUE: Record<CircuitState, number> = { closed: 0, 'half-open': 1, open: 2 };

export function relayMetrics(registry: Registry, budget: number): RelayMetrics {
  const answers = new Counter({
    name: 'nk_warehouse_answers_total',
    help: 'Warehouse answers by class: 2xx, 409 (already has it), 422 (rejected), 503, timeout (our call timeout), 429',
    labelNames: ['class'],
    registers: [registry],
  });
  const duration = new Histogram({
    name: 'nk_warehouse_call_duration_seconds',
    help: 'Warehouse call duration in VIRTUAL seconds, by answer class',
    labelNames: ['class'],
    buckets: [0.5, 1, 2, 4, 6, 8, 9, 10, 12, 15, 20, 30],
    registers: [registry],
  });
  const inFlight = new Gauge({ name: 'nk_warehouse_in_flight', help: 'Warehouse calls in flight in this replica', registers: [registry] });
  const budgetGauge = new Gauge({ name: 'nk_warehouse_budget', help: 'Concurrent warehouse calls this replica may make', registers: [registry] });
  const circuit = new Gauge({ name: 'nk_circuit_state', help: 'Circuit breaker of this replica: 0 closed, 1 half-open, 2 open', registers: [registry] });
  const transitions = new Counter({ name: 'nk_circuit_transitions_total', help: 'Circuit breaker transitions by target state', labelNames: ['to'], registers: [registry] });
  const finished = new Counter({ name: 'nk_orders_finished_total', help: 'Orders reaching a final state', labelNames: ['state'], registers: [registry] });
  budgetGauge.set(budget);
  circuit.set(0);
  for (const cls of ['2xx', '409', '422', '503', 'timeout', '429']) answers.inc({ class: cls }, 0);
  for (const to of ['open', 'half-open', 'closed']) transitions.inc({ to }, 0);
  for (const state of ['FULFILLED', 'FAILED']) finished.inc({ state }, 0);

  return {
    callStarted() {
      inFlight.inc();
    },
    callEnded(cls, virtualSeconds) {
      inFlight.dec();
      answers.inc({ class: cls });
      duration.observe({ class: cls }, virtualSeconds);
    },
    circuit(state) {
      circuit.set(CIRCUIT_VALUE[state]);
      transitions.inc({ to: state });
    },
    finished(state) {
      finished.inc({ state });
    },
  };
}
