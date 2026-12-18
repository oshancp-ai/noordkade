// Content hash = retailer + multiset of lines (product code, quantity, unit price, promotion
// code), canonicalised: lines sorted, decimals normalised as strings, empty promotion code "".
// Line order does not matter; "4.3" and "4.30" are the same price.
import { createHash } from 'node:crypto';
import type { Line } from './validate.ts';

/** "004.50" -> "4.5", "4.00" -> "4", "0.0" -> "0". Input is already a valid decimal string. */
export function normaliseDecimal(s: string): string {
  const [intPart = '0', frac = ''] = s.split('.');
  const i = intPart.replace(/^0+(?=\d)/, '');
  const f = frac.replace(/0+$/, '');
  return f ? `${i}.${f}` : i;
}

export function canonicalLines(lines: Line[]): string[] {
  return lines
    .map((l) => JSON.stringify([l.productCode, String(l.quantity), normaliseDecimal(l.unitPrice), l.promotionCode ?? '']))
    .sort();
}

export function contentHash(retailerId: string, lines: Line[]): string {
  return createHash('sha256').update(JSON.stringify([retailerId, canonicalLines(lines)])).digest('hex');
}

/** A signed 64-bit advisory-lock key (as a decimal string for pg) from any text. */
export function lockKey(text: string): string {
  return createHash('sha256').update(text).digest().readBigInt64BE(0).toString();
}
