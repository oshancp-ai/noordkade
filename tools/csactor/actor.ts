// Scripted customer service for automated runs. In the live demo a person does this with
// `npm run ops -- held ...`. Works 08:00-18:00 virtual every simulated day (A11). For each HELD
// order it "phones" the rep or retailer: the ledger says what they meant.
//   re-entry (expected close-duplicate) -> close as duplicate; anything else (top-up) -> release.
import type { LedgerOrder } from '../loadgen/ledger.ts';

export type CsDecision = 'release' | 'close';

export interface HeldOrder {
  orderNo: string;
  clientRef?: string | null;
  heldOf?: string;
}

export function decideFor(held: HeldOrder, ledger: ReadonlyMap<string, LedgerOrder>): { decision: CsDecision; why: string } {
  const lo = held.clientRef ? ledger.get(held.clientRef) : undefined;
  if (!lo) return { decision: 'release', why: 'not in the ledger: release rather than risk dropping a genuine order' };
  if (lo.expected === 'close-duplicate') return { decision: 'close', why: `the ${lo.source} confirms it repeats ${held.heldOf ?? 'the earlier order'} (${lo.intent})` };
  return { decision: 'release', why: `the ${lo.source} wants it (${lo.intent})` };
}

export function isWorkingTime(virtualMs: number, cs: { startHour: number; endHour: number; timezone: string }): boolean {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: cs.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(virtualMs));
  const hour = Number(parts.find((p) => p.type === 'hour')!.value);
  return hour >= cs.startHour && hour < cs.endHour;
}
