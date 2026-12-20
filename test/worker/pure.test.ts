// Relay pure parts: backoff with full jitter, and the circuit breaker.
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/index.ts';
import { nextAttemptDelay, retryDelay } from '../../src/worker/backoff.ts';
import { Circuit, type Transition } from '../../src/worker/circuit.ts';

const cfg = loadConfig({}).relay;

describe('backoff', () => {
  it('stays within [1 s, min(60 s, 5 s x 2^(n-1))] with full jitter', () => {
    expect(retryDelay(1, cfg, () => 0)).toBe(1_000);
    expect(retryDelay(1, cfg, () => 0.999999)).toBe(5_000);
    expect(retryDelay(2, cfg, () => 0.999999)).toBe(10_000);
    expect(retryDelay(4, cfg, () => 0.999999)).toBe(40_000);
    expect(retryDelay(10, cfg, () => 0.999999)).toBe(60_000);
    for (let n = 1; n < 20; n++) {
      const d = retryDelay(n, cfg, Math.random);
      expect(d).toBeGreaterThanOrEqual(1_000);
      expect(d).toBeLessThanOrEqual(60_000);
    }
  });

  it('a DELAYED order is retried every minute', () => {
    expect(nextAttemptDelay(3, true, cfg, () => 0.1)).toBe(60_000);
  });
});

describe('circuit breaker', () => {
  const settings = { ...cfg };
  const make = () => {
    const transitions: Transition[] = [];
    return { c: new Circuit(settings, (t) => transitions.push(t)), transitions };
  };

  it('stays closed at the normal 10% failure rate', () => {
    const { c } = make();
    for (let i = 0; i < 1000; i++) c.record(i % 10 === 0 ? (i % 20 === 0 ? 'timeout' : 'unavailable') : 'success', i, false);
    expect(c.state(1000)).toBe('closed');
  });

  it('opens when half of the last 20 calls fail (after at least 10)', () => {
    const { c, transitions } = make();
    for (let i = 0; i < 9; i++) c.record('unavailable', i, false);
    expect(c.state(9)).toBe('closed'); // fewer than 10 calls
    c.record('unavailable', 9, false);
    expect(c.state(10)).toBe('open');
    expect(transitions[0]).toMatchObject({ from: 'closed', to: 'open', reason: '10 of the last 10 calls failed' });
  });

  it('opens on 5 consecutive timeouts; a success in between resets the count', () => {
    const { c } = make();
    for (let i = 0; i < 4; i++) c.record('timeout', i, false);
    c.record('success', 4, false);
    for (let i = 0; i < 4; i++) c.record('timeout', 5 + i, false);
    expect(c.state(9)).toBe('closed');
    c.record('timeout', 9, false);
    expect(c.state(10)).toBe('open');
  });

  it('ignores 429 entirely', () => {
    const { c } = make();
    for (let i = 0; i < 100; i++) c.record('too-many', i, false);
    expect(c.state(100)).toBe('closed');
  });

  it('sends nothing while open, then one probe at a time when half-open', () => {
    const { c } = make();
    for (let i = 0; i < 5; i++) c.record('timeout', 0, false);
    expect(c.tryAcquire(29_999)).toEqual({ allowed: false, probe: false });
    expect(c.tryAcquire(30_000)).toEqual({ allowed: true, probe: true });
    expect(c.tryAcquire(30_001)).toEqual({ allowed: false, probe: false }); // the probe is out
    c.releaseProbe(); // nothing was due: give it back
    expect(c.tryAcquire(30_002)).toEqual({ allowed: true, probe: true });
  });

  it('a failed probe reopens it; a successful probe closes it', () => {
    const { c, transitions } = make();
    for (let i = 0; i < 5; i++) c.record('timeout', 0, false);
    c.tryAcquire(30_000);
    c.record('timeout', 50_000, true);
    expect(c.state(50_001)).toBe('open');
    expect(c.state(79_999)).toBe('open');
    c.tryAcquire(80_000);
    c.record('success', 88_000, true);
    expect(c.state(88_001)).toBe('closed');
    expect(transitions.map((t) => t.to)).toEqual(['open', 'half-open', 'open', 'half-open', 'closed']);
  });

  it('a 422 counts as an answer (the warehouse is up): it closes a half-open circuit', () => {
    const { c } = make();
    for (let i = 0; i < 5; i++) c.record('timeout', 0, false);
    c.tryAcquire(30_000);
    c.record('rejected', 31_000, true);
    expect(c.state(31_001)).toBe('closed');
  });
});
