// Calls to the warehouse. One call = one order number; the same number on every attempt.
// Our timeout (WAREHOUSE_CALL_TIMEOUT_MS) runs on the shared clock.
import type { Clock } from '../clock/index.ts';
import type { CallClass } from './circuit.ts';

export interface WarehouseLine {
  productCode: string;
  quantity: number;
  unitPrice: string;
  promotionCode: string | null;
}

export type CallResult =
  | { kind: 'success'; status: number }
  | { kind: 'rejected'; status: 422; code: string; text: string }
  | { kind: 'unavailable'; status: number | null; detail: string }
  | { kind: 'timeout' }
  | { kind: 'too-many'; retryAfterMs: number };

export function classOf(r: CallResult): CallClass {
  return r.kind;
}

export function outcomeLabel(r: CallResult): string {
  switch (r.kind) {
    case 'success':
      return String(r.status);
    case 'rejected':
      return `422 ${r.code}`;
    case 'unavailable':
      return r.status === null ? `error ${r.detail}` : String(r.status);
    case 'timeout':
      return 'timeout';
    case 'too-many':
      return '429';
  }
}

const DEFAULT_RETRY_AFTER_S = 5;

export async function sendOrder(
  baseUrl: string,
  order: { orderNo: string; retailerId: string; lines: WarehouseLine[] },
  clock: Clock,
  timeoutMs: number,
  stop?: AbortSignal,
): Promise<CallResult> {
  const timeout = clock.timeoutSignal(timeoutMs);
  let res: Response;
  try {
    res = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(order),
      signal: stop ? AbortSignal.any([timeout, stop]) : timeout,
    });
  } catch (err) {
    const name = (err as { name?: string }).name;
    if (name === 'AbortError' || name === 'TimeoutError') return { kind: 'timeout' };
    // The request may or may not have reached the warehouse: retry with the same number.
    return { kind: 'unavailable', status: null, detail: (err as { cause?: { code?: string } }).cause?.code ?? (err as Error).message };
  }
  let text = '';
  try {
    text = await res.text();
  } catch (err) {
    const name = (err as { name?: string }).name;
    if (name === 'AbortError' || name === 'TimeoutError') return { kind: 'timeout' };
  }
  if ((res.status >= 200 && res.status < 300) || res.status === 409) return { kind: 'success', status: res.status };
  if (res.status === 422) {
    let body: { code?: string; text?: string } = {};
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      // keep the raw text as the reason
    }
    return { kind: 'rejected', status: 422, code: body.code ?? 'REJECTED', text: body.text ?? text };
  }
  if (res.status === 429) {
    const header = Number(res.headers.get('retry-after'));
    return { kind: 'too-many', retryAfterMs: (Number.isFinite(header) && header >= 0 ? header : DEFAULT_RETRY_AFTER_S) * 1000 };
  }
  return { kind: 'unavailable', status: res.status, detail: text.slice(0, 200) };
}

export async function lookupOrder(baseUrl: string, orderNo: string, clock: Clock, timeoutMs: number): Promise<{ status: number | 'timeout' | 'error'; body: unknown }> {
  try {
    const res = await fetch(`${baseUrl}/orders/${encodeURIComponent(orderNo)}`, { signal: clock.timeoutSignal(timeoutMs) });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: res.status, body };
  } catch (err) {
    const name = (err as { name?: string }).name;
    return { status: name === 'AbortError' || name === 'TimeoutError' ? 'timeout' : 'error', body: (err as Error).message };
  }
}
