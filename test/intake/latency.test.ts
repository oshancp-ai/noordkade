// Latency guard: the largest stated batch (50 orders x 500 lines) answers well inside 2 s.
// The p99 evidence comes from `npm run bench:intake` against the container (docs/evidence).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lines, startIntake, type Harness } from './helpers.ts';

let h: Harness;
beforeAll(async () => {
  h = await startIntake();
});
afterAll(async () => h?.close());

describe('intake latency', () => {
  it('answers a 50 x 500-line batch in under 2 s, every time (5 runs)', async () => {
    const timings: number[] = [];
    for (let run = 0; run < 5; run++) {
      const body = {
        chainId: 'CH-LAT',
        orders: Array.from({ length: 50 }, (_, i) => ({ retailerId: `R-L${run}-${i}`, poNumber: `PO-L${run}-${i}`, lines: lines(500, i) })),
      };
      const t0 = performance.now();
      const res = await h.batch(body);
      timings.push(performance.now() - t0);
      expect(res.status).toBe(200);
    }
    expect(Math.max(...timings)).toBeLessThan(2000);
  });
});
