// Structural validation only: what intake can judge. Product codes, prices and promotions are
// NOT checked against anything (the warehouse owns them). A legitimate ~500-line order must
// never be rejected; limits are 2x the stated maxima and protect the service only.

export interface Line {
  productCode: string;
  quantity: number;
  unitPrice: string; // decimal string as sent ("4.30"); never a float
  promotionCode: string | null;
}

export interface SingleOrder {
  source: 'rep' | 'portal';
  retailerId: string;
  repId: string | null;
  tabletOrderId: string | null;
  clientCreatedAt: number | null;
  lines: Line[];
}

export interface ChainOrder {
  retailerId: string;
  poNumber: string;
  clientRef: string | null;
  lines: Line[];
}

export interface Limits {
  maxLinesPerOrder: number;
  maxOrdersPerBatch: number;
}

export type Validated<T> = { ok: true; value: T } | { ok: false; reasons: string[] };

const MAX_REASONS = 20;
const DECIMAL = /^\d+(\.\d+)?$/;
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function capped(reasons: string[]): string[] {
  if (reasons.length <= MAX_REASONS) return reasons;
  return [...reasons.slice(0, MAX_REASONS), `... and ${reasons.length - MAX_REASONS} more`];
}

function parseQuantity(v: unknown): number | null {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v > 0 ? v : null;
  if (typeof v === 'string' && /^\d+$/.test(v)) {
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

function parsePrice(v: unknown): string | null {
  // A JSON number is accepted as written (String() gives the shortest form, e.g. 4.35 -> "4.35").
  const s = typeof v === 'number' && Number.isFinite(v) ? String(v) : v;
  return typeof s === 'string' && DECIMAL.test(s) ? s : null;
}

export function validateLines(lines: unknown, limits: Limits): Validated<Line[]> {
  if (!Array.isArray(lines) || lines.length === 0) return { ok: false, reasons: ['an order needs at least one line'] };
  if (lines.length > limits.maxLinesPerOrder) {
    return { ok: false, reasons: [`an order may have at most ${limits.maxLinesPerOrder} lines (got ${lines.length})`] };
  }
  const reasons: string[] = [];
  const out: Line[] = [];
  lines.forEach((raw, i) => {
    const at = `line ${i + 1}`;
    if (!isObject(raw)) {
      reasons.push(`${at}: must be an object`);
      return;
    }
    const lineReasons: string[] = [];
    if (!nonEmptyString(raw.productCode)) lineReasons.push(`${at}: product code is missing`);
    const quantity = parseQuantity(raw.quantity);
    if (quantity === null) lineReasons.push(`${at}: quantity must be a positive integer`);
    const unitPrice = parsePrice(raw.unitPrice);
    if (unitPrice === null) lineReasons.push(`${at}: unit price must be a non-negative decimal`);
    const promo = raw.promotionCode;
    if (promo !== undefined && promo !== null && typeof promo !== 'string') lineReasons.push(`${at}: promotion code must be text`);
    if (lineReasons.length) {
      reasons.push(...lineReasons);
      return;
    }
    out.push({
      productCode: raw.productCode as string,
      quantity: quantity!,
      unitPrice: unitPrice!,
      promotionCode: typeof promo === 'string' && promo.trim() !== '' ? promo : null,
    });
  });
  return reasons.length ? { ok: false, reasons: capped(reasons) } : { ok: true, value: out };
}

export function validateSingle(body: unknown, limits: Limits): Validated<SingleOrder> {
  if (!isObject(body)) return { ok: false, reasons: ['body must be a JSON object'] };
  const reasons: string[] = [];
  const source = body.source;
  if (source !== 'rep' && source !== 'portal') reasons.push('source must be "rep" or "portal"');
  if (!nonEmptyString(body.retailerId)) reasons.push('retailer ID is missing');
  let clientCreatedAt: number | null = null;
  if (source === 'rep') {
    if (!nonEmptyString(body.repId)) reasons.push('rep ID is missing');
    if (!nonEmptyString(body.tabletOrderId)) reasons.push('tablet order ID is missing');
    if (body.clientCreatedAt !== undefined && body.clientCreatedAt !== null) {
      const raw = body.clientCreatedAt;
      const t = typeof raw === 'string' && ISO_WITH_OFFSET.test(raw) ? Date.parse(raw) : Number.NaN;
      if (Number.isNaN(t)) reasons.push('clientCreatedAt must be an ISO 8601 time with offset');
      else clientCreatedAt = t;
    }
  }
  const lines = validateLines(body.lines, limits);
  if (!lines.ok) reasons.push(...lines.reasons);
  if (reasons.length || !lines.ok) return { ok: false, reasons: capped(reasons) };
  return {
    ok: true,
    value: {
      source: source as 'rep' | 'portal',
      retailerId: body.retailerId as string,
      repId: source === 'rep' ? (body.repId as string) : null,
      tabletOrderId: source === 'rep' ? (body.tabletOrderId as string) : null,
      clientCreatedAt,
      lines: lines.value,
    },
  };
}

export function validateChainOrder(raw: unknown, limits: Limits): Validated<ChainOrder> {
  if (!isObject(raw)) return { ok: false, reasons: ['order must be a JSON object'] };
  const reasons: string[] = [];
  if (!nonEmptyString(raw.retailerId)) reasons.push('retailer ID is missing');
  if (!nonEmptyString(raw.poNumber)) reasons.push('PO number is missing');
  const lines = validateLines(raw.lines, limits);
  if (!lines.ok) reasons.push(...lines.reasons);
  if (reasons.length || !lines.ok) return { ok: false, reasons: capped(reasons) };
  return {
    ok: true,
    value: {
      retailerId: raw.retailerId as string,
      poNumber: raw.poNumber as string,
      clientRef: typeof raw.clientRef === 'string' ? raw.clientRef : null,
      lines: lines.value,
    },
  };
}

/** The batch envelope. Its failure rejects the whole request (400): no order can be identified. */
export function validateBatchEnvelope(body: unknown, limits: Limits): Validated<{ chainId: string; orders: unknown[] }> {
  if (!isObject(body)) return { ok: false, reasons: ['body must be a JSON object'] };
  const reasons: string[] = [];
  if (!nonEmptyString(body.chainId)) reasons.push('chain ID is missing');
  if (!Array.isArray(body.orders) || body.orders.length === 0) reasons.push('a batch needs at least one order');
  else if (body.orders.length > limits.maxOrdersPerBatch) {
    reasons.push(`a batch may have at most ${limits.maxOrdersPerBatch} orders (got ${body.orders.length})`);
  }
  if (reasons.length) return { ok: false, reasons };
  return { ok: true, value: { chainId: body.chainId as string, orders: body.orders as unknown[] } };
}
