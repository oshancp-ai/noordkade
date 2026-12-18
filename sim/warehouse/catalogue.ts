// The warehouse's price list. Deterministic from the seed, so the simulator rejects the same
// order with the same reason every time (retries and identical re-entries included), and the
// load generator can build valid orders and plant invalid ones.
import { childRng, intBetween, type Rng } from '../random.ts';

export interface OrderLine {
  productCode: string;
  quantity: number;
  unitPrice: string; // decimal, e.g. "12.40"
  promotionCode?: string | null;
}

export interface Product {
  code: string;
  unitPrice: string;
  packSize: number; // quantity must be a multiple of this
  maxQuantity: number;
  promotions: string[]; // promotion codes valid for this product
  discontinued: boolean;
}

export type RejectionCode =
  | 'UNKNOWN_PRODUCT'
  | 'DISCONTINUED_PRODUCT'
  | 'PRICE_MISMATCH'
  | 'PROMOTION_INVALID'
  | 'QUANTITY_NOT_ALLOWED';

export interface Rejection {
  code: RejectionCode;
  text: string;
}

export const PROMOTION_CODES = ['QE-10', 'QE-BUNDLE', 'WINTER-5', 'NEWLINE-3'] as const;

export class Catalogue {
  readonly products: Product[];
  private readonly byCode: Map<string, Product>;

  constructor(seed: number, size: number, discontinuedShare: number) {
    const rng: Rng = childRng(seed, 'catalogue');
    this.products = [];
    for (let i = 1; i <= size; i++) {
      const cents = intBetween(rng, 49, 9999);
      const packSize = [1, 1, 1, 6, 12, 24][intBetween(rng, 0, 5)]!;
      const promotions = PROMOTION_CODES.filter(() => rng() < 0.15);
      this.products.push({
        code: `NK-${String(i).padStart(5, '0')}`,
        unitPrice: (cents / 100).toFixed(2),
        packSize,
        maxQuantity: packSize * intBetween(rng, 20, 200),
        promotions,
        discontinued: rng() < discontinuedShare,
      });
    }
    this.byCode = new Map(this.products.map((p) => [p.code, p]));
  }

  get(code: string): Product | undefined {
    return this.byCode.get(code);
  }

  /** The warehouse's judgement of an order: null = acceptable. First failing line wins. */
  judge(lines: readonly OrderLine[]): Rejection | null {
    for (const line of lines) {
      const p = this.byCode.get(line.productCode);
      if (!p) return { code: 'UNKNOWN_PRODUCT', text: `Unknown product code ${line.productCode}` };
      if (p.discontinued) return { code: 'DISCONTINUED_PRODUCT', text: `Product ${p.code} is discontinued` };
      if (normalisePrice(line.unitPrice) !== p.unitPrice) {
        return { code: 'PRICE_MISMATCH', text: `Unit price ${line.unitPrice} for ${p.code} does not match the price list (${p.unitPrice})` };
      }
      const promo = line.promotionCode ?? null;
      if (promo !== null && promo !== '' && !p.promotions.includes(promo)) {
        return { code: 'PROMOTION_INVALID', text: `Promotion ${promo} is not valid for ${p.code}` };
      }
      if (line.quantity % p.packSize !== 0 || line.quantity > p.maxQuantity) {
        return { code: 'QUANTITY_NOT_ALLOWED', text: `Quantity ${line.quantity} not allowed for ${p.code} (pack ${p.packSize}, max ${p.maxQuantity})` };
      }
    }
    return null;
  }
}

function normalisePrice(price: string): string {
  const n = Number(price);
  return Number.isFinite(n) ? n.toFixed(2) : price;
}
