// Warehouse simulator HTTP API (contract in docs/api.md, "Warehouse simulator").
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import type { WarehouseConfig } from '../../src/config/index.ts';
import type { Clock } from '../../src/clock/index.ts';
import type { Rng } from '../random.ts';
import { drawFault, Outage, type Fault } from './behaviour.ts';
import type { Catalogue, OrderLine } from './catalogue.ts';
import type { WarehouseState } from './state.ts';

export interface WarehouseDeps {
  config: WarehouseConfig;
  clock: Clock;
  state: WarehouseState;
  catalogue: Catalogue;
  rng: Rng;
  /** Test seam: force a fault for a given order number and attempt (1-based). */
  faultOverride?: (orderNo: string, attempt: number) => Fault | undefined;
  logger?: boolean | object;
}

interface OrderBody {
  orderNo?: unknown;
  retailerId?: unknown;
  lines?: unknown;
}

export interface Warehouse {
  app: FastifyInstance;
  outage: Outage;
  inFlight: () => number;
  /** Highest number of concurrent calls seen (order calls and lookups share the limit). */
  peakInFlight: () => number;
  /** Resolves when all late records scheduled by hung calls have run (for tests). */
  settled: () => Promise<void>;
  stopWatchers: () => void;
}

export function buildWarehouse(deps: WarehouseDeps): Warehouse {
  const { config: cfg, clock, state, catalogue, rng } = deps;
  // forceCloseConnections: shutting down must not wait for kept-alive or hung client sockets.
  const app = Fastify({ logger: deps.logger ?? false, bodyLimit: 16 * 1024 * 1024, forceCloseConnections: true });
  const outage = new Outage(clock, cfg, state);
  const stopOutageWatch = outage.watch();
  let inFlight = 0;
  let peakInFlight = 0;
  const lateRecords = new Set<Promise<void>>();

  /** Take a concurrency slot; it is freed when the response finishes or the client goes away (A5). */
  function takeSlot(reply: FastifyReply): { gone: AbortSignal; release: () => void } {
    inFlight++;
    if (inFlight > peakInFlight) peakInFlight = inFlight;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        inFlight--;
      }
    };
    const gone = new AbortController();
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) gone.abort();
      release();
    });
    return { gone: gone.signal, release };
  }

  /** Never answer: hold the connection until the client gives up or hangMs passes, then drop it. */
  async function hang(reply: FastifyReply, gone: AbortSignal): Promise<void> {
    reply.hijack();
    try {
      await clock.sleep(cfg.hangMs, gone);
    } catch {
      // client went away
    }
    reply.raw.destroy();
  }

  function tooMany(reply: FastifyReply) {
    return reply.code(429).header('Retry-After', String(cfg.retryAfterS)).send({ error: 'TOO_MANY_REQUESTS' });
  }

  function nextAttempt(orderNo: string): number {
    return (state.get(orderNo)?.attempts.length ?? 0) + 1;
  }

  function scheduleLateRecord(orderNo: string, attempt: number, lines: OrderLine[], afterMs: number): void {
    const p = (async () => {
      await clock.sleep(afterMs);
      if (outage.isActive()) return; // nothing is recorded during an outage
      if (catalogue.judge(lines)) return; // an order the warehouse rejects is never recorded
      if (!state.recordIfNew(orderNo, clock.now(), attempt)) state.noteLateRecordNoop(orderNo, clock.now(), attempt);
    })();
    lateRecords.add(p);
    void p.finally(() => lateRecords.delete(p));
  }

  app.get('/health', async () => ({ ok: true, virtualNow: clock.now(), outage: outage.isActive(), inFlight, peakInFlight }));

  app.post('/orders', async (request, reply) => {
    const body = (request.body ?? {}) as OrderBody;
    if (typeof body.orderNo !== 'string' || !body.orderNo || !Array.isArray(body.lines)) {
      return reply.code(400).send({ error: 'BAD_REQUEST', text: 'orderNo and lines are required' });
    }
    const orderNo = body.orderNo;
    const retailerId = typeof body.retailerId === 'string' ? body.retailerId : null;
    const lines = body.lines as OrderLine[];
    const at = clock.now();

    if (inFlight >= cfg.maxConcurrent) {
      state.beginAttempt(orderNo, retailerId, at, 'too-many');
      return tooMany(reply);
    }
    const { gone, release } = takeSlot(reply);

    if (outage.isActive()) {
      state.beginAttempt(orderNo, retailerId, at, 'outage');
      return hang(reply, gone);
    }

    const fault = deps.faultOverride?.(orderNo, nextAttempt(orderNo)) ?? drawFault(rng, cfg);
    if (fault.kind === 'unavailable') {
      state.beginAttempt(orderNo, retailerId, at, 'unavailable');
      release();
      return reply.code(503).send({ error: 'SERVICE_UNAVAILABLE' });
    }
    if (fault.kind === 'hang') {
      const n = state.beginAttempt(orderNo, retailerId, at, 'hang', fault.recordAfterMs);
      if (fault.recordAfterMs !== null) scheduleLateRecord(orderNo, n, lines, fault.recordAfterMs);
      return hang(reply, gone);
    }

    await clock.sleep(cfg.latencyMs);
    if (outage.isActive()) {
      state.beginAttempt(orderNo, retailerId, at, 'outage');
      return hang(reply, gone);
    }
    const rejection = catalogue.judge(lines);
    if (rejection) {
      state.beginAttempt(orderNo, retailerId, at, 'rejected');
      state.noteRejection(orderNo, rejection.code);
      release();
      return reply.code(422).send({ orderNo, code: rejection.code, text: rejection.text });
    }
    // Atomic check-and-record: the attempt number and the record are written in one synchronous step.
    const known = state.isRecorded(orderNo);
    const n = state.beginAttempt(orderNo, retailerId, at, known ? 'known' : 'recorded');
    if (!known) state.recordIfNew(orderNo, clock.now(), n);
    release();
    return known
      ? reply.code(409).send({ orderNo, status: 'ALREADY_RECORDED' })
      : reply.code(201).send({ orderNo, status: 'RECORDED' });
  });

  app.get('/orders/:orderNo', async (request, reply) => {
    const { orderNo } = request.params as { orderNo: string };
    const at = clock.now();
    if (inFlight >= cfg.maxConcurrent) {
      state.noteLookup(orderNo, at, 'too-many');
      return tooMany(reply);
    }
    const { gone, release } = takeSlot(reply);
    if (outage.isActive()) {
      state.noteLookup(orderNo, at, 'outage');
      return hang(reply, gone);
    }
    const fault = drawFault(rng, cfg);
    if (fault.kind === 'unavailable') {
      state.noteLookup(orderNo, at, 'unavailable');
      release();
      return reply.code(503).send({ error: 'SERVICE_UNAVAILABLE' });
    }
    if (fault.kind === 'hang') {
      state.noteLookup(orderNo, at, 'hang');
      return hang(reply, gone);
    }
    await clock.sleep(cfg.latencyMs);
    if (outage.isActive()) {
      state.noteLookup(orderNo, at, 'outage');
      return hang(reply, gone);
    }
    const record = state.get(orderNo);
    state.noteLookup(orderNo, at, record?.recordedAt != null ? 'found' : 'not-found');
    release();
    return record?.recordedAt != null
      ? reply.send({ orderNo, recorded: true, recordedAt: new Date(record.recordedAt).toISOString() })
      : reply.code(404).send({ orderNo, recorded: false });
  });

  app.post('/admin/outage/start', async () => {
    outage.start();
    return { outage: outage.isActive(), virtualNow: clock.now() };
  });

  app.post('/admin/outage/stop', async () => {
    outage.stop();
    return { outage: outage.isActive(), virtualNow: clock.now() };
  });

  app.get('/admin/dump', async () => state.dump(clock.now()));

  return {
    app,
    outage,
    inFlight: () => inFlight,
    peakInFlight: () => peakInFlight,
    settled: async () => {
      while (lateRecords.size) await Promise.all([...lateRecords]);
    },
    stopWatchers: stopOutageWatch,
  };
}
