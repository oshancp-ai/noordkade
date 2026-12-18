// Run schedule: which stretches of virtual time run at which speed.
// A schedule is a list of contiguous segments over VIRTUAL time. Speed = virtual ms per real ms.
// The last segment is open-ended. Before the run's real start, virtual time stands at the
// first segment's start.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface SegmentInput {
  /** Virtual start, ISO 8601 with offset, e.g. "2026-12-30T06:00:00+01:00". */
  from: string;
  /** Virtual end (exclusive). Omitted only on the last segment. */
  to?: string;
  /** Virtual ms per real ms. 1 = real time. */
  speed: number;
  /** Free text recorded in evidence. */
  note?: string;
}

export interface ScheduleInput {
  name: string;
  segments: SegmentInput[];
}

export interface Segment {
  virtualFrom: number;
  virtualTo: number; // Infinity for the last segment
  speed: number;
  note?: string;
}

export interface Schedule {
  name: string;
  segments: Segment[];
}

export class ScheduleError extends Error {}

function parseIso(value: string, where: string): number {
  if (!/([+-]\d\d:\d\d|Z)$/.test(value)) {
    throw new ScheduleError(`${where}: "${value}" must carry an explicit UTC offset`);
  }
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new ScheduleError(`${where}: "${value}" is not a valid ISO time`);
  return t;
}

export function parseSchedule(input: ScheduleInput): Schedule {
  if (!input || !Array.isArray(input.segments) || input.segments.length === 0) {
    throw new ScheduleError('schedule needs at least one segment');
  }
  const segments: Segment[] = input.segments.map((s, i) => {
    const where = `segment ${i}`;
    if (!(typeof s.speed === 'number' && s.speed > 0 && Number.isFinite(s.speed))) {
      throw new ScheduleError(`${where}: speed must be a positive number`);
    }
    const isLast = i === input.segments.length - 1;
    if (isLast && s.to !== undefined) throw new ScheduleError(`${where}: the last segment is open-ended (no "to")`);
    if (!isLast && s.to === undefined) throw new ScheduleError(`${where}: only the last segment may omit "to"`);
    const virtualFrom = parseIso(s.from, where);
    const virtualTo = s.to === undefined ? Infinity : parseIso(s.to, where);
    if (!(virtualTo > virtualFrom)) throw new ScheduleError(`${where}: "to" must be after "from"`);
    return { virtualFrom, virtualTo, speed: s.speed, ...(s.note ? { note: s.note } : {}) };
  });
  for (let i = 1; i < segments.length; i++) {
    if (segments[i]!.virtualFrom !== segments[i - 1]!.virtualTo) {
      throw new ScheduleError(`segment ${i}: must start where segment ${i - 1} ends`);
    }
  }
  return { name: input.name ?? 'unnamed', segments };
}

/** Real time throughout: virtual time equals real time from `realStart` on. */
export function realTimeSchedule(realStart: number): Schedule {
  return { name: 'realtime', segments: [{ virtualFrom: realStart, virtualTo: Infinity, speed: 1 }] };
}

const SCHEDULE_DIR = join(import.meta.dirname, 'schedules');

/**
 * RUN_SCHEDULE is "realtime" (default), the name of a file in src/config/schedules
 * (e.g. "certification"), or inline JSON.
 */
export function loadSchedule(spec: string | undefined, realStart: number): Schedule {
  if (!spec || spec === 'realtime') return realTimeSchedule(realStart);
  const raw = spec.trim().startsWith('{')
    ? spec
    : readFileSync(join(SCHEDULE_DIR, `${spec.replace(/[^a-z0-9-]/gi, '')}.json`), 'utf8');
  return parseSchedule(JSON.parse(raw) as ScheduleInput);
}
