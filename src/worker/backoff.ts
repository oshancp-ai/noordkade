// Retry delay after a 503 or a timeout: exponential with full jitter, never below a floor.
// A DELAYED order is retried at a fixed slow interval while the circuit is closed.
import type { RelayConfig } from '../config/index.ts';

export function retryDelay(attempts: number, cfg: Pick<RelayConfig, 'retryBaseMs' | 'retryMaxMs' | 'retryMinMs'>, random: () => number): number {
  const cap = Math.min(cfg.retryMaxMs, cfg.retryBaseMs * 2 ** Math.max(0, attempts - 1));
  return Math.max(cfg.retryMinMs, Math.round(random() * cap));
}

export function nextAttemptDelay(
  attempts: number,
  delayed: boolean,
  cfg: Pick<RelayConfig, 'retryBaseMs' | 'retryMaxMs' | 'retryMinMs' | 'delayedRetryIntervalMs'>,
  random: () => number,
): number {
  return delayed ? cfg.delayedRetryIntervalMs : retryDelay(attempts, cfg, random);
}
