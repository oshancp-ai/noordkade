// Intake API (docs/api.md). Intake NEVER calls the warehouse: it commits order + lines + outbox
// entry and answers 202 with the order number.
import Fastify, { LogController } from 'fastify';
import { pino, type Logger } from 'pino';
import type { Clock } from '../clock/index.ts';
import type { Config } from '../config/index.ts';
import type { Pool } from '../db/pool.ts';
import { withTransaction } from '../db/pool.ts';
import { handleBatch } from './batch.ts';
import { decideHeld } from './cs.ts';
import { customerServiceList, getOrder, listOrders, type CsList } from './orders.ts';
import { runWithRetries } from './retry.ts';
import { submitOrder, type BeforeCommit, type SubmitSettings } from './submit.ts';
import { validateSingle, type Limits } from './validate.ts';

export interface IntakeDeps {
  config: Config;
  pool: Pool;
  clock: Clock;
  logger?: Logger;
  /** Test-only fault hook; never set in production. */
  faults?: { beforeCommit?: BeforeCommit };
}

const UNAVAILABLE = { error: 'TEMPORARILY_UNAVAILABLE' } as const;

export function buildIntake(deps: IntakeDeps) {
  const { config, pool, clock } = deps;
  const log = deps.logger ?? pino({ level: 'silent' });
  // Per-request access logs are off: every order line is logged by the handlers with orderNo.
  const app = Fastify({
    loggerInstance: log,
    bodyLimit: config.intake.bodyLimitBytes,
    logController: new LogController({ disableRequestLogging: true }),
  });

  const limits: Limits = { maxLinesPerOrder: config.intake.maxLinesPerOrder, maxOrdersPerBatch: config.intake.maxOrdersPerBatch };
  const settings: SubmitSettings = {
    identicalWindowMs: config.identicalWindowMs,
    reentryHoldLookbackMs: config.intake.reentryHoldLookbackMs,
    repKeyRetentionMs: config.intake.repKeyRetentionMs,
    chainKeyRetentionMs: config.intake.chainKeyRetentionMs,
  };
  const beforeCommit = deps.faults?.beforeCommit;

  app.setErrorHandler((err: { code?: string; statusCode?: number; message?: string }, req, reply) => {
    if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      req.log.warn({ limit: config.intake.bodyLimitBytes }, 'request body over the limit');
      return reply.status(413).send({ error: 'PAYLOAD_TOO_LARGE', reasons: [`request body over ${config.intake.bodyLimitBytes} bytes`] });
    }
    if (err.statusCode !== undefined && err.statusCode >= 400 && err.statusCode < 500) {
      return reply.status(err.statusCode).send({ error: 'VALIDATION', reasons: [err.message ?? 'bad request'] });
    }
    // Anything else on our side is temporary for the client: never a rejection.
    req.log.error({ err }, 'unexpected error: answering 503');
    return reply.status(503).send(UNAVAILABLE);
  });

  app.get('/health', async (_req, reply) => {
    try {
      await pool.query('SELECT 1');
      return { status: 'ok' };
    } catch {
      return reply.status(503).send(UNAVAILABLE);
    }
  });

  app.post('/orders', async (req, reply) => {
    const v = validateSingle(req.body, limits);
    const clientRef = typeof req.headers['x-client-ref'] === 'string' ? req.headers['x-client-ref'] : null;
    if (!v.ok) {
      req.log.info({ clientRef, reasons: v.reasons }, 'order rejected at intake');
      return reply.status(400).send({ error: 'VALIDATION', reasons: v.reasons });
    }
    const o = v.value;
    const logCtx = { source: o.source, retailerId: o.retailerId, repId: o.repId, clientKey: o.tabletOrderId, clientRef };
    try {
      const result = await runWithRetries(
        () =>
          withTransaction(pool, (client) =>
            submitOrder(
              client,
              { source: o.source, retailerId: o.retailerId, repId: o.repId, chainId: null, clientKey: o.tabletOrderId, clientRef, clientCreatedAt: o.clientCreatedAt, lines: o.lines },
              clock.now(),
              settings,
              beforeCommit,
            ),
          ),
        config.intake.batchInternalRetries,
        (err, attempt) => req.log.warn({ ...logCtx, err, attempt }, 'temporary failure, retrying order'),
      );
      if (result.kind === 'conflict') {
        req.log.info({ ...logCtx, orderNo: result.orderNo, reasons: result.reasons }, 'key conflict');
        return reply.status(409).send({ error: 'KEY_CONFLICT', orderNo: result.orderNo, reasons: result.reasons });
      }
      if (result.kind === 'rejected') return reply.status(400).send({ error: 'VALIDATION', reasons: result.reasons });
      const { orderNo, state, statusText } = result.order;
      req.log.info({ ...logCtx, orderNo, outcome: result.kind, state, rule: result.rule }, `order ${result.kind}`);
      return reply.status(202).send({ orderNo, state, statusText });
    } catch (err) {
      req.log.error({ ...logCtx, err }, 'order not committed: answering 503');
      return reply.status(503).send(UNAVAILABLE);
    }
  });

  app.post('/chain-batches', async (req, reply) => {
    const answer = await handleBatch(
      {
        pool,
        clock,
        limits,
        settings,
        deadlineMs: config.intake.batchDeadlineMs,
        internalRetries: config.intake.batchInternalRetries,
        log: req.log,
        ...(beforeCommit ? { beforeCommit } : {}),
      },
      req.body,
    );
    return reply.status(answer.status).send(answer.body);
  });

  app.get<{ Params: { orderNo: string } }>('/orders/:orderNo', async (req, reply) => {
    const order = await getOrder(pool, req.params.orderNo);
    return order ? order : reply.status(404).send({ error: 'NOT_FOUND' });
  });

  app.get<{ Querystring: { retailer?: string; rep?: string } }>('/orders', async (req, reply) => {
    const { retailer, rep } = req.query;
    if ((retailer === undefined) === (rep === undefined)) {
      return reply.status(400).send({ error: 'VALIDATION', reasons: ['give exactly one of ?retailer= or ?rep='] });
    }
    return { orders: await listOrders(pool, retailer !== undefined ? { retailer } : { rep: rep! }, config.intake.orderListLimit) };
  });

  app.get<{ Querystring: { state?: string; source?: string } }>('/cs/orders', async (req, reply) => {
    const { state, source } = req.query;
    if (state !== 'FAILED' && state !== 'HELD' && state !== 'DELAYED') {
      return reply.status(400).send({ error: 'VALIDATION', reasons: ['state must be FAILED, HELD or DELAYED'] });
    }
    if (source !== undefined && !['rep', 'portal', 'chain'].includes(source)) {
      return reply.status(400).send({ error: 'VALIDATION', reasons: ['source must be rep, portal or chain'] });
    }
    return { orders: await customerServiceList(pool, state as CsList, source, config.intake.orderListLimit) };
  });

  app.post<{ Params: { orderNo: string; decision: string } }>('/cs/orders/:orderNo/:decision', async (req, reply) => {
    const { orderNo, decision } = req.params;
    if (decision !== 'release' && decision !== 'close') return reply.status(404).send({ error: 'NOT_FOUND' });
    const result = await decideHeld(pool, orderNo, decision, clock.now());
    if (!result.ok) {
      req.log.info({ orderNo, decision, reason: result.reason }, 'customer-service decision refused');
      return reply.status(result.status).send({ error: result.status === 404 ? 'NOT_FOUND' : 'NOT_HELD', reasons: [result.reason] });
    }
    req.log.info({ orderNo, decision, heldOf: result.order.heldOf, state: result.order.state }, `HELD order ${decision === 'release' ? 'released' : 'closed as duplicate'}`);
    return result.order;
  });

  return app;
}

export type IntakeApp = ReturnType<typeof buildIntake>;
