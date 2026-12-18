// Measures how late real timers fire and what that lateness costs in virtual time at each speed.
// A real lag of L ms becomes L x speed virtual ms. Output goes into docs/evidence/.
// Usage: npm run clock:lag [-- --samples 200 --speeds 1,60,120,600]
import { parseSchedule } from '../../src/config/schedule.ts';
import { Clock, realNow, systemSource } from '../../src/clock/index.ts';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const samples = Number(arg('samples', '200'));
const speeds = arg('speeds', '1,60,120,600').split(',').map(Number);

function quantile(sorted: number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
}

const results = [];
for (const speed of speeds) {
  const clock = new Clock(
    parseSchedule({ name: `lag-${speed}`, segments: [{ from: '2026-12-30T10:00:00+01:00', speed }] }),
    realNow(),
    systemSource,
  );
  const virtualLags: number[] = [];
  for (let i = 0; i < samples; i++) {
    const realSleepMs = 5 + (i % 10); // 5-14 ms real per sleep
    const target = clock.now() + realSleepMs * speed;
    await clock.sleepUntil(target);
    virtualLags.push(clock.now() - target);
  }
  virtualLags.sort((a, b) => a - b);
  results.push({
    speed,
    samples,
    virtualLagMs: { p50: quantile(virtualLags, 0.5), p99: quantile(virtualLags, 0.99), max: virtualLags.at(-1) },
    realLagMs: {
      p50: +(quantile(virtualLags, 0.5) / speed).toFixed(2),
      p99: +(quantile(virtualLags, 0.99) / speed).toFixed(2),
      max: +(virtualLags.at(-1)! / speed).toFixed(2),
    },
  });
}

console.log(JSON.stringify({ measuredAtReal: new Date(realNow()).toISOString(), node: process.version, results }, null, 2));
