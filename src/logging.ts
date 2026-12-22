// One logger factory for every process. Each line carries real time (`time`, epoch ms, what log
// shipping sorts by) and the shared virtual time (`vtime`, ISO), so log lines can be read against
// the run schedule and the ledger.
import { pino, type DestinationStream, type Logger } from 'pino';
import { realNow, type Clock } from './clock/index.ts';

export function vtimeStamp(clock: Pick<Clock, 'now'>): () => string {
  return () => `,"time":${realNow()},"vtime":"${new Date(clock.now()).toISOString()}"`;
}

export function makeLogger(
  opts: { service: string; level: string; clock: Pick<Clock, 'now'>; base?: Record<string, unknown> },
  destination?: DestinationStream,
): Logger {
  const options = { base: { service: opts.service, ...opts.base }, level: opts.level, timestamp: vtimeStamp(opts.clock) };
  return destination ? pino(options, destination) : pino(options);
}
