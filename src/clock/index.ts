// Process-wide clock built from src/config. Tests build their own Clock with a FakeSource.
import { loadConfig } from '../config/index.ts';
import { Clock } from './clock.ts';
import { realNow, systemSource } from './real-source.ts';

export { AbortError, Clock } from './clock.ts';
export { FakeSource } from './fake-source.ts';
export type { RealTimeSource } from './real-source.ts';
export { realNow, systemSource } from './real-source.ts';

let processClock: Clock | undefined;

export function clock(): Clock {
  if (!processClock) {
    const config = loadConfig(process.env, realNow);
    processClock = new Clock(config.schedule, config.runRealStart, systemSource);
  }
  return processClock;
}
