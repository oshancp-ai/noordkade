// How the clients reach intake. HttpTransport follows docs/api.md; tests inject a stub.
import type { OrderLine } from '../../sim/warehouse/catalogue.ts';

export interface SingleOrderRequest {
  source: 'rep' | 'portal';
  retailerId: string;
  repId?: string;
  tabletOrderId?: string;
  clientCreatedAt?: string;
  lines: OrderLine[];
}

export interface BatchOrder {
  retailerId: string;
  poNumber: string;
  clientRef: string;
  lines: OrderLine[];
}

export interface BatchRequest {
  chainId: string;
  orders: BatchOrder[];
}

export interface RawResponse {
  status: number;
  body: unknown;
}

/** Each call rejects when `signal` aborts (the client's own timeout) or the connection fails. */
export interface IntakeTransport {
  submitOrder(req: SingleOrderRequest, clientRef: string, signal: AbortSignal): Promise<RawResponse>;
  submitBatch(req: BatchRequest, signal: AbortSignal): Promise<RawResponse>;
  getOrder(orderNo: string, signal: AbortSignal): Promise<RawResponse>;
}

export class HttpTransport implements IntakeTransport {
  constructor(private readonly baseUrl: string) {}

  submitOrder(req: SingleOrderRequest, clientRef: string, signal: AbortSignal): Promise<RawResponse> {
    return this.call('POST', '/orders', req, signal, { 'x-client-ref': clientRef });
  }

  submitBatch(req: BatchRequest, signal: AbortSignal): Promise<RawResponse> {
    return this.call('POST', '/chain-batches', req, signal);
  }

  getOrder(orderNo: string, signal: AbortSignal): Promise<RawResponse> {
    return this.call('GET', `/orders/${encodeURIComponent(orderNo)}`, undefined, signal);
  }

  private async call(method: string, path: string, body: unknown, signal: AbortSignal, headers: Record<string, string> = {}): Promise<RawResponse> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed };
  }
}
