// Done-check (Step 1, clock): the 10-minute rule, the 1-minute rep retry, the 2-minute chain
// resend and a 3-day tablet replay give the same VIRTUAL outcomes at speed 1 and at the
// certification schedule's speeds, including where a sequence crosses a speed change.
// Real time is simulated with FakeSource so days of "speed 1" run in milliseconds.
import { describe, expect, it } from 'vitest';
import { loadConfig, virtualAt, withinWindow } from '../../src/config/index.ts';
import { loadSchedule, parseSchedule, type Schedule } from '../../src/config/schedule.ts';
import { Clock, FakeSource } from '../../src/clock/index.ts';

const config = loadConfig({});
const REAL_START = 5_000_000;

type Scenario = (clock: Clock, log: (event: string) => void) => Promise<void>;

/** Run a scenario starting at virtual time `startAt`; returns events as offsets from startAt. */
async function runAt(schedule: Schedule, startAt: number, scenario: Scenario): Promise<string[]> {
  const source = new FakeSource(REAL_START);
  const clock = new Clock(schedule, REAL_START, source);
  const events: string[] = [];
  const realTarget = clock.mapping.toReal(startAt);
  await source.advanceTo(realTarget);
  expect(clock.now()).toBe(startAt);
  let finished = false;
  void scenario(clock, (e) => events.push(`${clock.now() - startAt}:${e}`)).then(() => (finished = true));
  for (let i = 0; i < 1_000_000 && !finished; i++) await source.advanceBy(60_000);
  expect(finished).toBe(true);
  return events;
}

/** Speed 1 from `startAt` on. */
function realSpeedFrom(startAt: number): Schedule {
  return parseSchedule({ name: 'speed-1', segments: [{ from: new Date(startAt).toISOString(), speed: 1 }] });
}

const cert = loadSchedule('certification', REAL_START);

// Start points in the certification schedule: inside a compressed day (speed 60), inside the
// night (speed 600), just before the switch into the real-time window (60 -> 1), and just before
// its end (1 -> 60).
const START_POINTS: Array<[string, number]> = [
  ['day 1 10:00 (speed 60)', virtualAt('2026-12-30', '10:00')],
  ['day 1 18:55 (60 -> 600)', virtualAt('2026-12-30', '18:55')],
  ['day 2 15:55 (60 -> 1)', virtualAt('2026-12-31', '15:55')],
  ['day 2 17:25 (1 -> 60)', virtualAt('2026-12-31', '17:25')],
];

const tenMinuteRule: Scenario = async (clock, log) => {
  const acceptedAt = clock.now();
  log('accepted');
  await clock.sleep(9 * 60_000 + 59_000);
  log(withinWindow(acceptedAt, clock.now(), config.identicalWindowMs) ? 'same-order@9:59' : 'new-order@9:59');
  await clock.sleep(2_000);
  log(withinWindow(acceptedAt, clock.now(), config.identicalWindowMs) ? 'same-order@10:01' : 'new-order@10:01');
};

const repRetry: Scenario = async (clock, log) => {
  // Rep app: waits 15 s for an answer, then retries every minute (no answer in this scenario).
  const c = config.clients;
  log('send');
  await clock.sleep(c.repFirstWaitMs);
  for (let i = 1; i <= 5; i++) {
    log(`retry-${i}`);
    await clock.sleep(c.repRetryIntervalMs);
  }
};

const chainResend: Scenario = async (clock, log) => {
  // Chain: no answer within 30 s -> resend the same batch, up to 3 times, 2 min apart.
  const c = config.clients;
  const first = clock.now();
  log('batch');
  for (let i = 1; i <= c.chainResends; i++) {
    await clock.sleepUntil(first + i * c.chainResendIntervalMs);
    log(`resend-${i}`);
  }
  await clock.sleep(c.chainAnswerTimeoutMs);
  log('gave-up');
};

const tabletReplay: Scenario = async (clock, log) => {
  // A tablet created the order offline and replays it 3 days later.
  log('created-offline');
  await clock.sleep(config.load.offlineMaxMs);
  log('replayed');
};

describe.each([
  ['10-minute rule', tenMinuteRule, ['0:accepted', '599000:same-order@9:59', '601000:new-order@10:01']],
  ['rep retry every minute after 15 s', repRetry, ['0:send', '15000:retry-1', '75000:retry-2', '135000:retry-3', '195000:retry-4', '255000:retry-5']],
  ['chain resend 2 min apart, 3 times', chainResend, ['0:batch', '120000:resend-1', '240000:resend-2', '360000:resend-3', '390000:gave-up']],
  ['3-day tablet replay', tabletReplay, ['0:created-offline', '259200000:replayed']],
])('%s', (_name, scenario, expected) => {
  it('gives the expected virtual outcome at speed 1', async () => {
    const at = virtualAt('2026-12-30', '10:00');
    expect(await runAt(realSpeedFrom(at), at, scenario)).toEqual(expected);
  });

  it.each(START_POINTS)('gives the same virtual outcome in the certification schedule from %s', async (_label, at) => {
    expect(await runAt(cert, at, scenario)).toEqual(expected);
  });
});
