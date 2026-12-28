// Scripted on-call engineer for automated runs: follows docs/RUNBOOK.md ("Warehouse outage").
// In the live demo a person does the same with `npm run ops -- ...`.
//   1. Wait for a PAGE (the alert sink's alerts.jsonl).
//   2. Confirm with ONE warehouse lookup at a time (the oldest open order, or a probe number when
//      nothing is open): a hang, error or 5xx means the warehouse is still down; nothing else is
//      needed for correctness while it is down (orders are safe and visible as DELAYED).
//   3. When the lookup answers (200 or 404), force-replay the DELAYED orders, once.
//   4. Watch the drain until no DELAYED order is open; then wait for the next page.
// All decisions are in `tick`, which the process calls on the shared clock (every minute).

export type Phase = 'waiting-for-page' | 'confirming' | 'draining';

export interface PageLine {
  receivedAtVirtual: string;
  status: string;
  severity: string;
  alertname: string;
}

export type LookupStatus = number | 'timeout' | 'error';

export interface OnCallDeps {
  now(): number; // virtual ms
  pages(): PageLine[]; // every alert line so far
  oldestOpenOrder(): Promise<string | null>;
  lookup(orderNo: string): Promise<LookupStatus>;
  replay(): Promise<number>;
  countDelayed(): Promise<number>;
  log(event: string, fields: Record<string, unknown>): void;
}

/** Looked up when no order is open: a 404 answer still proves the warehouse answers again. */
export const PROBE_ORDER_NO = 'NK-0000-000000';

/** The warehouse answers again: it found the order (200) or says it does not know it (404). */
export function warehouseAnswers(s: LookupStatus): boolean {
  return s === 200 || s === 404;
}

export class OnCall {
  phase: Phase = 'waiting-for-page';
  /** Pages received at or before this virtual time are handled (an earlier incident). */
  private handledUntil = Number.NEGATIVE_INFINITY;
  private busy = false;
  lookups = 0;
  replays = 0;

  constructor(private readonly d: OnCallDeps) {}

  /** One look. Never overlaps itself, so there is never more than one lookup in flight. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      if (this.phase === 'waiting-for-page') {
        const page = this.d.pages().find(
          (p) => p.severity === 'page' && p.status === 'firing' && Date.parse(p.receivedAtVirtual) > this.handledUntil,
        );
        if (!page) return;
        this.d.log('page-seen', { alertname: page.alertname, receivedAtVirtual: page.receivedAtVirtual });
        this.phase = 'confirming';
      }
      if (this.phase === 'confirming') {
        const orderNo = (await this.d.oldestOpenOrder()) ?? PROBE_ORDER_NO;
        this.lookups++;
        const status = await this.d.lookup(orderNo);
        const answers = warehouseAnswers(status);
        this.d.log('lookup', { orderNo, status, warehouseAnswers: answers });
        if (!answers) return; // still down: orders stay safe as DELAYED; look again next tick
        const n = await this.d.replay();
        this.replays++;
        this.d.log('replay', { delayedMadeDue: n });
        this.phase = 'draining';
      }
      if (this.phase === 'draining') {
        const delayed = await this.d.countDelayed();
        this.d.log('drain', { delayedOpen: delayed });
        if (delayed > 0) return;
        this.d.log('drained', {});
        this.handledUntil = this.d.now();
        this.phase = 'waiting-for-page';
      }
    } finally {
      this.busy = false;
    }
  }
}
