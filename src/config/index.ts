// Single config module: every tunable lives here (env var + default).
// Defaults with a requirement behind them cite their source; changing one needs the matching
// update in docs/REQUIREMENTS.md and the ADR.
import { loadSchedule, type Schedule } from './schedule.ts';

type Env = Record<string, string | undefined>;

function num(env: Env, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`config: ${key}="${raw}" is not a number`);
  return value;
}

function str(env: Env, key: string, fallback: string): string {
  const raw = env[key];
  return raw === undefined || raw === '' ? fallback : raw;
}

function isoTime(env: Env, key: string, fallback: string): number {
  const value = str(env, key, fallback);
  const t = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (Number.isNaN(t)) throw new Error(`config: ${key}="${value}" is not a time`);
  return t;
}

/** Virtual calendar (Europe/Amsterdam, winter time +01:00). No weekends (A11). */
export const CALENDAR = {
  timezoneOffset: '+01:00',
  day1: '2026-12-30',
  day2: '2026-12-31',
} as const;

export function virtualAt(day: string, hhmm: string): number {
  return Date.parse(`${day}T${hhmm}:00${CALENDAR.timezoneOffset}`);
}

/**
 * The 10-minute rule's window test: is `later` within `windowMs` of `earlier`, both virtual ms?
 * Exactly `windowMs` apart counts as outside. Intake (Step 2) applies the same comparison in SQL.
 */
export function withinWindow(earlier: number, later: number, windowMs: number): boolean {
  return later - earlier < windowMs;
}

export interface WarehouseConfig {
  latencyMs: number;
  failureRate: number;
  timeoutShare: number;
  timeoutRecordedShare: number;
  hangMs: number;
  maxConcurrent: number;
  retryAfterS: number;
  outageStart: number;
  outageMinutes: number;
  port: number;
  journalPath: string;
  catalogueSize: number;
  discontinuedShare: number;
}

export interface ClientBehaviourConfig {
  repFirstWaitMs: number;
  repRetryIntervalMs: number;
  repGiveUpMs: number;
  chainAnswerTimeoutMs: number;
  chainResendIntervalMs: number;
  chainResends: number;
  chainManualResendDelayMs: number;
  portalAnswerTimeoutMs: number;
  statusPollIntervalMs: number;
  statusFollowMs: number;
  portalMaxClicks: number;
}

export interface LoadProfileConfig {
  totalOrders: number;
  peakHourOrders: number;
  peakLastQuarterOrders: number;
  day1Share: number;
  shareRep: number;
  shareChain: number;
  sharePortal: number;
  retailers: number;
  chains: number;
  chainOutlets: number;
  reps: number;
  maxOrdersPerBatchSent: number;
  maxLinesSent: number;
  warehouseRejectRate: number;
  chainInvalidRate: number;
  reentryRate: number;
  topUpRate: number;
  dropResponseRate: number;
  offlineReplayRate: number;
  offlineMaxMs: number;
  lostResponseReplayRate: number;
  portalReclickRate: number;
  chainBatchIntervalMs: number;
  peakFullBatches: number;
  correctionDelayMs: number;
  topUpsAfterDelayed: number;
}

export interface IntakeConfig {
  port: number;
  bodyLimitBytes: number;
  maxOrdersPerBatch: number;
  maxLinesPerOrder: number;
  batchDeadlineMs: number;
  batchInternalRetries: number;
  repKeyRetentionMs: number;
  chainKeyRetentionMs: number;
  reentryHoldLookbackMs: number;
  keyPurgeIntervalMs: number;
  orderListLimit: number;
}

export interface Config {
  runRealStart: number;
  schedule: Schedule;
  seed: number;
  identicalWindowMs: number;
  delayedAfterMs: number;
  databaseUrl: string;
  dbPoolSize: number;
  logLevel: string;
  intake: IntakeConfig;
  warehouse: WarehouseConfig;
  clients: ClientBehaviourConfig;
  load: LoadProfileConfig;
  intakeUrl: string;
  warehouseUrl: string;
  runDir: string;
}

export function loadConfig(env: Env = process.env, realNowForDefault?: () => number): Config {
  const runRealStart = env.RUN_REAL_START
    ? isoTime(env, 'RUN_REAL_START', '')
    : (realNowForDefault?.() ?? 0);
  if (env.RUN_SCHEDULE && env.RUN_SCHEDULE !== 'realtime' && !env.RUN_REAL_START) {
    throw new Error('config: RUN_REAL_START is required with a RUN_SCHEDULE, so every process shares it');
  }
  const schedule = loadSchedule(env.RUN_SCHEDULE, runRealStart);

  return {
    runRealStart,
    schedule,
    seed: num(env, 'SEED', 20261231),
    identicalWindowMs: num(env, 'IDENTICAL_WINDOW_MS', 600_000), // client: never two real orders within 10 min
    delayedAfterMs: num(env, 'DELAYED_AFTER_MS', 600_000), // 10 min, before customers phone at 15
    databaseUrl: str(env, 'DATABASE_URL', 'postgres://noordkade:noordkade@localhost:5432/noordkade'),
    dbPoolSize: num(env, 'DB_POOL_SIZE', 20),
    logLevel: str(env, 'LOG_LEVEL', 'info'),
    intake: {
      port: num(env, 'INTAKE_PORT', 8080),
      // Measured 2026-12-18: ~82 bytes per line (1,856,187 B for 22,523 lines). The protection
      // limits (100 orders x 1,000 lines) need ~8.2 MB; the stated 50 x 500 needs ~2.1 MB.
      bodyLimitBytes: num(env, 'INTAKE_BODY_LIMIT_BYTES', 10 * 1024 * 1024),
      maxOrdersPerBatch: num(env, 'MAX_ORDERS_PER_BATCH', 100), // >= 2x the stated 50; protection only
      maxLinesPerOrder: num(env, 'MAX_LINES_PER_ORDER', 1000), // >= 2x the stated ~500; protection only
      batchDeadlineMs: num(env, 'BATCH_DEADLINE_MS', 20_000), // answer before the chain's 30 s
      batchInternalRetries: num(env, 'BATCH_INTERNAL_RETRIES', 3),
      repKeyRetentionMs: num(env, 'REP_KEY_RETENTION_HOURS', 96) * 3_600_000, // 3-day replay + 1 day (ADR 3)
      chainKeyRetentionMs: num(env, 'CHAIN_KEY_RETENTION_DAYS', 395) * 86_400_000, // while online: 13 months (ADR 3)
      reentryHoldLookbackMs: num(env, 'REENTRY_HOLD_LOOKBACK_HOURS', 96) * 3_600_000, // ADR 10
      keyPurgeIntervalMs: num(env, 'KEY_PURGE_INTERVAL_MS', 3_600_000),
      orderListLimit: num(env, 'ORDER_LIST_LIMIT', 200),
    },
    warehouse: {
      latencyMs: num(env, 'WAREHOUSE_LATENCY_MS', 8000), // client: fixed in every test
      failureRate: num(env, 'WAREHOUSE_FAILURE_RATE', 0.1), // brief
      timeoutShare: num(env, 'WAREHOUSE_TIMEOUT_SHARE', 0.5), // A2
      timeoutRecordedShare: num(env, 'WAREHOUSE_TIMEOUT_RECORDED_SHARE', 0.5), // A3; certification at 0 and 1
      hangMs: num(env, 'WAREHOUSE_HANG_MS', 60_000),
      maxConcurrent: num(env, 'WAREHOUSE_MAX_CONCURRENT', 20), // client
      retryAfterS: num(env, 'WAREHOUSE_RETRY_AFTER_S', 5), // virtual seconds; not specified by client
      outageStart: isoTime(env, 'WAREHOUSE_OUTAGE_START', `${CALENDAR.day2}T16:40:00${CALENDAR.timezoneOffset}`), // A1
      outageMinutes: num(env, 'WAREHOUSE_OUTAGE_MINUTES', 20), // A1; 0 = no scheduled outage
      port: num(env, 'WAREHOUSE_PORT', 8090),
      journalPath: str(env, 'WAREHOUSE_JOURNAL', 'runs/warehouse-journal.jsonl'),
      catalogueSize: num(env, 'WAREHOUSE_CATALOGUE_SIZE', 2000),
      discontinuedShare: num(env, 'WAREHOUSE_DISCONTINUED_SHARE', 0.02),
    },
    clients: {
      repFirstWaitMs: num(env, 'CLIENT_REP_FIRST_WAIT_MS', 15_000), // client: waits 15 s
      repRetryIntervalMs: num(env, 'CLIENT_REP_RETRY_INTERVAL_MS', 60_000), // client: every minute
      repGiveUpMs: num(env, 'CLIENT_REP_GIVE_UP_MS', 3 * 86_400_000), // client: up to 3 days
      chainAnswerTimeoutMs: num(env, 'CLIENT_CHAIN_ANSWER_TIMEOUT_MS', 30_000), // client: 30 s
      chainResendIntervalMs: num(env, 'CLIENT_CHAIN_RESEND_INTERVAL_MS', 120_000), // client: 2 min apart
      chainResends: num(env, 'CLIENT_CHAIN_RESENDS', 3), // client: up to 3 times
      chainManualResendDelayMs: num(env, 'CLIENT_CHAIN_MANUAL_RESEND_DELAY_MS', 16 * 3_600_000), // A9: next morning
      portalAnswerTimeoutMs: num(env, 'CLIENT_PORTAL_ANSWER_TIMEOUT_MS', 15_000), // A8: page "hangs"
      statusPollIntervalMs: num(env, 'CLIENT_STATUS_POLL_INTERVAL_MS', 5 * 60_000), // reps/retailers look at their orders
      statusFollowMs: num(env, 'CLIENT_STATUS_FOLLOW_MS', 6 * 3_600_000), // ...for this long after the answer
      portalMaxClicks: num(env, 'CLIENT_PORTAL_MAX_CLICKS', 4), // A8: re-clicks while the page hangs
    },
    load: {
      totalOrders: num(env, 'LOAD_TOTAL_ORDERS', 7000), // brief
      peakHourOrders: num(env, 'LOAD_PEAK_HOUR_ORDERS', 900), // brief
      peakLastQuarterOrders: num(env, 'LOAD_PEAK_LAST_QUARTER_ORDERS', 300), // client: ~1/3 in last 15 min
      day1Share: num(env, 'LOAD_DAY1_SHARE', 0.45), // A13
      shareRep: num(env, 'LOAD_SHARE_REP', 0.5), // A14
      shareChain: num(env, 'LOAD_SHARE_CHAIN', 0.3), // A14
      sharePortal: num(env, 'LOAD_SHARE_PORTAL', 0.2), // A14
      retailers: num(env, 'LOAD_RETAILERS', 1400), // brief
      chains: num(env, 'LOAD_CHAINS', 8), // A14
      chainOutlets: num(env, 'LOAD_CHAIN_OUTLETS', 300), // A14
      reps: num(env, 'LOAD_REPS', 60), // A14
      maxOrdersPerBatchSent: num(env, 'LOAD_MAX_ORDERS_PER_BATCH', 50), // client
      maxLinesSent: num(env, 'LOAD_MAX_LINES', 500), // client: up to ~500 lines
      warehouseRejectRate: num(env, 'WAREHOUSE_REJECT_RATE', 0.01), // client: ~1 in 100
      chainInvalidRate: num(env, 'LOAD_CHAIN_INVALID_RATE', 0.01),
      reentryRate: num(env, 'LOAD_REENTRY_RATE', 0.15), // of clients that see DELAYED
      topUpRate: num(env, 'LOAD_TOPUP_RATE', 0.01),
      dropResponseRate: num(env, 'LOAD_DROP_RESPONSE_RATE', 0.02),
      offlineReplayRate: num(env, 'LOAD_OFFLINE_REPLAY_RATE', 0.03),
      offlineMaxMs: num(env, 'LOAD_OFFLINE_MAX_MS', 3 * 86_400_000), // client: up to 3 days
      lostResponseReplayRate: num(env, 'LOAD_LOST_RESPONSE_REPLAY_RATE', 0.01),
      portalReclickRate: num(env, 'LOAD_PORTAL_RECLICK_RATE', 0.05),
      chainBatchIntervalMs: num(env, 'LOAD_CHAIN_BATCH_INTERVAL_MS', 30 * 60_000), // orders within 30 min go in one request
      peakFullBatches: num(env, 'LOAD_PEAK_FULL_BATCHES', 2), // batches of exactly 50 in the last 15 min; the first at max lines
      correctionDelayMs: num(env, 'LOAD_CORRECTION_DELAY_MS', 30 * 60_000), // chain corrects a rejected order
      topUpsAfterDelayed: num(env, 'LOAD_TOPUPS_AFTER_DELAYED', 5), // genuine top-ups of orders delayed by the outage
    },
    intakeUrl: str(env, 'INTAKE_URL', 'http://localhost:8080'),
    warehouseUrl: str(env, 'WAREHOUSE_URL', 'http://localhost:8090'),
    runDir: str(env, 'RUN_DIR', 'runs'),
  };
}
