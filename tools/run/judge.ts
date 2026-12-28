// Detection verdict (Steps 4 and 5): was on-call paged before any rep or retailer could see a problem?
// Pure: tested in test/run/judge.test.ts. All times are virtual epoch ms.

export interface TimedEvent {
  at: number;
  what: string;
}

export interface DetectionInput {
  outageStart: number;
  pages: TimedEvent[]; // firing PAGE notifications received by the sink
  seen: TimedEvent[]; // (a) what the load generator's users saw
  possible: TimedEvent[]; // (b) the earliest moments a problem was visible (DB, ledger)
  targetMs: number; // page within this long after the outage starts
  /**
   * Start of the real-time window (virtual). Alert windows run in real time, so a compressed
   * segment can fire or miss alerts only because of compression (accepted, test-only failure
   * mode): pages and problems before this are listed apart, not judged. Default: judge all.
   */
  windowStart?: number;
}

export interface DetectionVerdict {
  firstPage: TimedEvent | null;
  firstPageAfterOutage: TimedEvent | null;
  firstSeenAfterOutage: TimedEvent | null;
  firstPossibleAfterOutage: TimedEvent | null;
  firstProblemAfterOutage: TimedEvent | null; // the earlier of (a) and (b)
  pageLeadMs: number | null; // firstProblemAfterOutage - firstPageAfterOutage
  pageAfterOutageStartMs: number | null;
  pagedBeforeProblem: boolean;
  targetMet: boolean;
  falsePages: TimedEvent[]; // pages before the outage started
  problemsBeforeOutage: TimedEvent[];
  unpagedProblemsBeforeOutage: TimedEvent[]; // a problem before the outage with no earlier page
  /** Before the real-time window (compressed segments): reported, never judged. */
  beforeWindow: { pages: TimedEvent[]; problems: TimedEvent[] };
  pass: boolean;
}

const first = (xs: TimedEvent[]) => xs.reduce<TimedEvent | null>((a, x) => (a === null || x.at < a.at ? x : a), null);

export function judge(i: DetectionInput): DetectionVerdict {
  const windowStart = i.windowStart ?? Number.NEGATIVE_INFINITY;
  const after = (xs: TimedEvent[]) => xs.filter((x) => x.at >= i.outageStart);
  const before = (xs: TimedEvent[]) => xs.filter((x) => x.at >= windowStart && x.at < i.outageStart);
  const outside = (xs: TimedEvent[]) => xs.filter((x) => x.at < windowStart).sort((a, b) => a.at - b.at);
  const firstPage = first(i.pages);
  const firstPageAfterOutage = first(after(i.pages));
  const firstSeenAfterOutage = first(after(i.seen));
  const firstPossibleAfterOutage = first(after(i.possible));
  const firstProblemAfterOutage = first([firstSeenAfterOutage, firstPossibleAfterOutage].filter((x): x is TimedEvent => x !== null));
  const problemsBeforeOutage = before([...i.seen, ...i.possible]).sort((a, b) => a.at - b.at);
  const unpaged = problemsBeforeOutage.filter((p) => !i.pages.some((pg) => pg.at >= windowStart && pg.at <= p.at));
  const pagedBeforeProblem =
    firstPageAfterOutage !== null && (firstProblemAfterOutage === null || firstPageAfterOutage.at < firstProblemAfterOutage.at);
  const pageAfterOutageStartMs = firstPageAfterOutage ? firstPageAfterOutage.at - i.outageStart : null;
  const targetMet = pageAfterOutageStartMs !== null && pageAfterOutageStartMs <= i.targetMs;
  return {
    firstPage,
    firstPageAfterOutage,
    firstSeenAfterOutage,
    firstPossibleAfterOutage,
    firstProblemAfterOutage,
    pageLeadMs: firstPageAfterOutage && firstProblemAfterOutage ? firstProblemAfterOutage.at - firstPageAfterOutage.at : null,
    pageAfterOutageStartMs,
    pagedBeforeProblem,
    targetMet,
    falsePages: before(i.pages),
    problemsBeforeOutage,
    unpagedProblemsBeforeOutage: unpaged,
    beforeWindow: { pages: outside(i.pages), problems: outside([...i.seen, ...i.possible]) },
    pass: pagedBeforeProblem && unpaged.length === 0,
  };
}
