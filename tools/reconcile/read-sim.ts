// Warehouse side: the simulator's dump, from its admin endpoint or a saved file.
import { readFileSync } from 'node:fs';
import type { Dump } from '../../sim/warehouse/state.ts';
import type { WarehouseOrder } from './core.ts';

function toOrders(dump: Dump): WarehouseOrder[] {
  return dump.orders.map((o) => ({ orderNo: o.orderNo, recordedAt: o.recordedAt }));
}

export function readSimFile(path: string): { dump: Dump; orders: WarehouseOrder[] } {
  const dump = JSON.parse(readFileSync(path, 'utf8')) as Dump;
  return { dump, orders: toOrders(dump) };
}

export async function readSimUrl(url: string): Promise<{ dump: Dump; orders: WarehouseOrder[] }> {
  const res = await fetch(`${url.replace(/\/$/, '')}/admin/dump`);
  if (!res.ok) throw new Error(`warehouse dump ${url}: HTTP ${res.status}`);
  const dump = (await res.json()) as Dump;
  return { dump, orders: toOrders(dump) };
}
