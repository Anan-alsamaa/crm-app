/**
 * workers entrypoint.
 *
 * Spins up one BullMQ Worker per queue. Each processor receives a shared
 * Directus client, MailTransport, and Queue map (so processors can re-enqueue
 * cross-queue jobs — e.g. SLA → notification fanout). The SLA reconcile sweep
 * is scheduled at startup as a repeatable job. Fastify serves /health, /ready
 * and /metrics.
 */
import './telemetry.js'; // MUST be first: starts OTel before http/ioredis load.
import Fastify, { type FastifyBaseLogger } from 'fastify';
import { Queue, Worker } from 'bullmq';
import { createRedis, bullPrefix } from '@yiji/shared-config/redis';
import pino from 'pino';
import { createServiceClient } from '@yiji/shared-config';
import {
  QUEUES,
  createYijiUsageRecorder,
  errorText,
  installYijiOutboundGuard,
  type QueueName,
  type YijiGuardRedis,
} from '@yiji/shared-types';
import { loadConfig } from './config.js';
import { createMailTransport } from './mail/index.js';
import {
  processors,
  scheduleReconcile,
  scheduleInactivitySweep,
  runCouponDeliverySweep,
  syncScheduledReports,
  scheduleLateOrdersPoll,
  DEFAULT_LATE_ORDERS_POLL_MS,
  scheduleCompensationReconcile,
  DEFAULT_COMPENSATION_RECONCILE_MS,
  scheduleYijiUsageRetention,
  scheduleYijiVolumeAlert,
  DEFAULT_YIJI_VOLUME_ALERT_MS,
  scheduleCouponMisuseCheck,
  scheduleCouponEditRecovery,
  DEFAULT_COUPON_MISUSE_CHECK_MS,
  scheduleCouponCustomerCheck,
  DEFAULT_COUPON_CUSTOMER_CHECK_MS,
  scheduleGeneralCouponRequestAlert,
  DEFAULT_GENERAL_COUPON_REQUEST_ALERT_MS,
  scheduleStoreNotifySend,
  DEFAULT_STORE_NOTIFY_SEND_MS,
  setYijiUsageSink,
  yijiUsageWriter,
  DEFAULT_YIJI_USAGE_RETENTION_MS,
  type ProcessorDeps,
} from './processors/index.js';
import {
  DEFAULT_MARKETING_COUPON_SEND_MS,
  scheduleMarketingCouponSend,
} from './processors/marketing-coupon-send.js';
import { Registry } from './metrics.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = pino({ level: config.LOG_LEVEL, name: 'workers' });

  // Cluster-aware: a `clustercfg.*` ElastiCache endpoint needs a Cluster client
  // (a standalone one cannot follow MOVED redirects).
  const connection = createRedis(config.REDIS_URL);
  /* On a cluster a queue's keys must hash to ONE shard or BullMQ's Lua scripts
   * fail with CROSSSLOT — hence the hash tag. undefined on standalone, which
   * leaves BullMQ's default keyspace untouched. Producer and consumer MUST
   * agree: socket-gateway/queue.ts derives the same value the same way. */
  const bullPrefixValue = bullPrefix(config.REDIS_URL);
  connection.on('error', (err) => logger.warn({ err: err.message }, 'redis error (retrying)'));

  const directus = createServiceClient({
    url: config.DIRECTUS_INTERNAL_URL,
    token: config.SVC_WORKERS_TOKEN,
  });
  const mail = createMailTransport(config, logger);

  /*
   * EVERY YIJI CALL, RECORDED (`yiji_api_usage`, owner 2026-10-21): buffered
   * and written in batches, best-effort - a Directus hiccup loses rows, never
   * a coupon or a push. Retention keeps 90 days (a daily job, `0` = off).
   */
  const yijiUsage = createYijiUsageRecorder({
    service: 'workers',
    write: yijiUsageWriter(directus),
    onError: (err, droppedRows) =>
      logger.warn({ err: errorText(err), droppedRows }, 'yiji usage rows not recorded'),
  });
  setYijiUsageSink(yijiUsage.record);
  /*
   * THE OUTBOUND YIJI GUARD (incident 2026-10-26): the budget and breaker
   * every service shares. The workers' calls are the critical ones (the
   * late-orders poll, coupons, pushes) and are never refused - only counted,
   * and a 429 they meet stops everyone's non-critical calls. Installed before
   * any job runs; the clients built at module load consult it per call.
   */
  installYijiOutboundGuard({
    service: 'workers',
    redis: connection as unknown as YijiGuardRedis,
    env: process.env,
    log: logger,
    onUsage: yijiUsage.record,
  });

  // One Queue per queue name (used by SLA processor to schedule warning/breach
  // and to enqueue notifications cross-queue).
  const queueNames = Object.values(QUEUES) as QueueName[];
  // Retries (attempts + exponential backoff) are enabled per queue only where the
  // job has been reviewed idempotent under retry:
  //  - notifications: the email block is fully best-effort, so a retry only re-runs
  //    when the in-app row insert failed (no row yet) — never a double send.
  //  - imports: each row is lookup-then-create and contacts carry unique
  //    (vendor, phone|email) constraints, so a re-run finds + skips imported rows.
  //  - automation: processAutomationJob only throws at the rules fetch, BEFORE any
  //    side effect, so a thrown-error retry starts from a clean slate; its
  //    notification enqueues also carry deterministic jobIds so a stalled re-run
  //    can't duplicate them.
  //  - sla: reconcile patches idempotent values + schedules warning/breach via
  //    deterministic jobIds; a warning/breach re-run only re-creates a low-harm
  //    audit event, and its notification enqueue now carries a deterministic jobId.
  //  - reports: generation is a pure read+aggregate; both the email send and the
  //    last_run_at stamp are best-effort (caught), so the job only throws before
  //    the send — a retry re-generates + emails once, never a double report.
  //  - ai: each kind calls the AI gateway (cached per-input at the gateway) then
  //    does a single idempotent updateItem (overwrite of ai_summary / ai_lead_*),
  //    so a retry re-derives + overwrites — never a duplicate side effect.
  // Every queue has now passed an idempotency review, so retries are fleet-wide.
  const RETRY = { attempts: 3, backoff: { type: 'exponential' as const, delay: 2000 } };
  const retryableQueues = new Set<string>([
    QUEUES.notifications,
    QUEUES.imports,
    QUEUES.automation,
    QUEUES.sla,
    QUEUES.reports,
    QUEUES.ai,
  ]);
  const queues = Object.fromEntries(
    queueNames.map((name) => [
      name,
      new Queue(name, {
        connection,
        prefix: bullPrefixValue,
        ...(retryableQueues.has(name) ? { defaultJobOptions: RETRY } : {}),
      }),
    ]),
  ) as Record<QueueName, Queue>;

  // --- Metrics ---
  const metrics = new Registry();
  metrics.collectDefaultMetrics('workers');
  const jobsProcessed = metrics.counter('bullmq_jobs_completed_total', 'BullMQ jobs completed.');
  const jobsFailed = metrics.counter('bullmq_jobs_failed_total', 'BullMQ jobs failed.');
  const queueDepth = metrics.gauge('bullmq_queue_jobs', 'BullMQ jobs by queue and state.');

  // Recurring SLA reconcile sweep every 60s (research D-04).
  await scheduleReconcile(queues[QUEUES.sla], 60_000);
  logger.info('SLA reconcile sweep scheduled (every 60s)');

  // Recurring inactivity sweep — enqueues `inactivity` automation triggers for
  // conversations gone quiet past the threshold (default 120m; swept every sweepMs).
  /*
   * How often the DB-driven safety-net sweeps run.
   *
   * These are what make the system survive losing Redis: the queue holds only
   * SCHEDULING, while the durable state is in Postgres, so each sweep re-derives
   * its own work (open tickets needing SLA dates, coupons approved but not yet
   * delivered, conversations gone quiet). After a Redis outage the queue comes
   * back empty and the next sweep refills it — nothing is permanently lost, and
   * the worst case is a delay of one interval.
   *
   * 60s rather than the previous 300s: each sweep is a single indexed query
   * returning a handful of rows, so the cost is negligible, and it cuts
   * worst-case recovery after an outage by 80%. Tunable per environment; the
   * normal path is still IMMEDIATE (an approval enqueues its job right away),
   * so this interval only bounds recovery, not everyday latency.
   */
  const sweepMs = Number(process.env.SWEEP_INTERVAL_MS ?? 60_000);

  const inactivityMinutes = Number(process.env.INACTIVITY_MINUTES ?? 120);
  await scheduleInactivitySweep(queues[QUEUES.automation], sweepMs);
  logger.info({ inactivityMinutes, sweepMs }, 'inactivity sweep scheduled');

  /*
   * Recurring coupon delivery sweep.
   *
   * The supervisor's Approve click enqueues one job, deliberately
   * fire-and-forget so their decision cannot fail because Redis is down. This
   * is the safety net under that: anything approved and still undelivered gets
   * picked up, including the coupons approved before the integration existed.
   * See runCouponDeliverySweep for why a recorded refusal is left alone.
   */
  const couponSweep = async () => {
    // Nothing to sweep for when delivery is off — the jobs would all report
    // `disabled`, which is just noise in the queue and the log.
    if ((process.env.YIJI_COUPON_DELIVERY ?? '').trim().toLowerCase() !== 'on') return;
    await runCouponDeliverySweep({
      directus,
      logger,
      couponsQueue: queues[QUEUES.coupons],
    }).catch((err) => logger.warn({ err: (err as Error).message }, 'coupon delivery sweep failed'));
  };
  void couponSweep();
  const couponSweepTimer = setInterval(() => void couponSweep(), sweepMs);
  logger.info(
    { enabled: (process.env.YIJI_COUPON_DELIVERY ?? '').trim().toLowerCase() === 'on', sweepMs },
    'coupon delivery sweep scheduled — set YIJI_COUPON_DELIVERY=on to send',
  );

  // Scheduled reports (§16/§18): register a BullMQ Job Scheduler per report that
  // has a `schedule.cron`, so BullMQ fires it and the reports worker generates +
  // emails it. Re-sync every 5 min so admin-created/edited reports are picked up
  // without a restart. Startup sync is best-effort — if Directus is momentarily
  // unreachable the periodic timer retries.
  try {
    const { active } = await syncScheduledReports(queues[QUEUES.reports], { directus, logger });
    logger.info({ active }, 'scheduled reports synced at startup');
  } catch (err) {
    logger.warn(
      { err: (err as Error).message },
      'initial scheduled-reports sync failed (retrying)',
    );
  }
  const reportSyncTimer = setInterval(() => {
    void syncScheduledReports(queues[QUEUES.reports], { directus, logger }).catch((err) =>
      logger.warn({ err: (err as Error).message }, 'scheduled-reports re-sync failed'),
    );
  }, sweepMs);
  reportSyncTimer.unref();

  /*
   * TELL THE AGENT'S SCREEN, not just the database.
   *
   * A notification row is durable and invisible: the portal's bell polls every
   * 30 seconds and the new-chat SOUND never fired at all, because it only
   * listened for message activity. So a chat handed to an agent arrived
   * silently, up to half a minute late (owner, 2026-09-16).
   *
   * Fire-and-forget on purpose. The row is already written and is the source of
   * truth; this only makes it immediate. A gateway that is restarting, or
   * config that is not set, must never fail a notification job — the bell's
   * poll is the backstop, exactly as before.
   */
  const pushToScreen =
    config.SOCKET_GATEWAY_URL && config.SVC_GATEWAY_TOKEN
      ? (n: { id: string; recipient: string; type: string }) => {
          void fetch(`${config.SOCKET_GATEWAY_URL}/jobs/notify-push`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${config.SVC_GATEWAY_TOKEN}`,
            },
            body: JSON.stringify({ recipientId: n.recipient, type: n.type }),
            signal: AbortSignal.timeout(5_000),
          }).catch(() => undefined);
        }
      : undefined;

  /*
   * THE LIVE LATE-ORDERS POLLER (owner, 2026-10-12): Yiji is asked for today's
   * late-orders queue once a minute per vendor a screen is watching, by ONE
   * job however many worker tasks run, instead of once per gateway cache key
   * per minute. `LATE_ORDERS_POLL_MS` (default 60000) tunes it; `0` removes
   * the scheduler, and the gateway then asks Yiji itself, as before.
   */
  const yijiUsageRetentionMs = Number(
    process.env.YIJI_USAGE_RETENTION_MS ?? DEFAULT_YIJI_USAGE_RETENTION_MS,
  );
  try {
    await scheduleYijiUsageRetention(queues[QUEUES.automation], yijiUsageRetentionMs);
    logger.info({ everyMs: yijiUsageRetentionMs }, 'yiji usage retention scheduled (0 = off)');
  } catch (err) {
    /* Not fatal: the log only grows until the next start schedules it. */
    logger.warn({ err: (err as Error).message }, 'yiji usage retention could not be scheduled');
  }

  /* Yiji call volume vs its weekly baseline, every 15 min; the Administrator
     is told in-app on a 429, a breaker opening or a jump (incident
     2026-10-26). `YIJI_VOLUME_ALERT_MS=0` turns it off. */
  const yijiVolumeAlertMs = Number(
    process.env.YIJI_VOLUME_ALERT_MS ?? DEFAULT_YIJI_VOLUME_ALERT_MS,
  );
  try {
    await scheduleYijiVolumeAlert(queues[QUEUES.automation], yijiVolumeAlertMs);
    logger.info({ everyMs: yijiVolumeAlertMs }, 'yiji volume alert scheduled (0 = off)');
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'yiji volume alert could not be scheduled');
  }

  /* CRM coupons used by the wrong customer / more than allowed / not Private on Yiji, once a day;
     the Administrator is told in-app (owner, 2026-11-02).
     `COUPON_MISUSE_CHECK_MS=0` turns it off. */
  const couponMisuseCheckMs = Number(
    process.env.COUPON_MISUSE_CHECK_MS ?? DEFAULT_COUPON_MISUSE_CHECK_MS,
  );
  try {
    await scheduleCouponMisuseCheck(queues[QUEUES.automation], couponMisuseCheckMs);
    logger.info({ everyMs: couponMisuseCheckMs }, 'coupon misuse check scheduled (0 = off)');
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'coupon misuse check could not be scheduled');
  }

  /* Every General coupon requested is told to the Administrators, once per
     coupon, every 2 min (owner, 17 Nov 2026). `GENERAL_COUPON_ALERT_MS=0` off. */
  const generalCouponAlertMs = Number(
    process.env.GENERAL_COUPON_ALERT_MS ?? DEFAULT_GENERAL_COUPON_REQUEST_ALERT_MS,
  );
  try {
    await scheduleGeneralCouponRequestAlert(queues[QUEUES.automation], generalCouponAlertMs);
    logger.info({ everyMs: generalCouponAlertMs }, 'general coupon alert scheduled (0 = off)');
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'general coupon alert could not be scheduled');
  }

  /* An edit of an approved coupon that died mid-way leaves the coupon switched
     off on Yiji: put back and switched on every 5 minutes (owner, 2026-11-12). */
  try {
    await scheduleCouponEditRecovery(queues[QUEUES.coupons]);
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'coupon edit recovery could not be scheduled');
  }

  /* Pending coupons: does the phone have a Yiji account? Looked up ONCE per
     request (<= 10 a run) and stored for the approval card, which must never
     call Yiji itself (incident 2026-10-26). `COUPON_CUSTOMER_CHECK_MS=0` off. */
  const couponCustomerCheckMs = Number(
    process.env.COUPON_CUSTOMER_CHECK_MS ?? DEFAULT_COUPON_CUSTOMER_CHECK_MS,
  );
  try {
    await scheduleCouponCustomerCheck(queues[QUEUES.automation], couponCustomerCheckMs);
    logger.info({ everyMs: couponCustomerCheckMs }, 'coupon customer check scheduled (0 = off)');
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'coupon customer check could not be scheduled');
  }

  /* Branch notifications to SaraPOS, every minute (owner, 2026-10-29). The job
     itself does nothing until the SARAPOS_* settings exist.
     `STORE_NOTIFY_SEND_MS=0` removes it. */
  const storeNotifySendMs = Number(
    process.env.STORE_NOTIFY_SEND_MS ?? DEFAULT_STORE_NOTIFY_SEND_MS,
  );
  try {
    await scheduleStoreNotifySend(queues[QUEUES.automation], storeNotifySendMs);
    logger.info({ everyMs: storeNotifySendMs }, 'branch notification sender scheduled (0 = off)');
  } catch (err) {
    logger.warn(
      { err: (err as Error).message },
      'branch notification sender could not be scheduled',
    );
  }

  /* Approved marketing coupons -> Yiji, every 2 minutes (owner, 2026-11-02).
     Does nothing until YIJI_MARKETING_EMAIL/PASSWORD exist.
     `MARKETING_COUPON_SEND_MS=0` removes it. */
  const marketingSendMs = Number(
    process.env.MARKETING_COUPON_SEND_MS ?? DEFAULT_MARKETING_COUPON_SEND_MS,
  );
  try {
    await scheduleMarketingCouponSend(queues[QUEUES.automation], marketingSendMs);
    logger.info({ everyMs: marketingSendMs }, 'marketing coupon sender scheduled (0 = off)');
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'marketing coupon sender could not be scheduled');
  }

  /* V2 case rows a missed webhook left stale (rows only). Runs only for an
     ACTIVE yiji2 vendor, so it calls nothing until the owner activates one. */
  const compensationReconcileMs = Number(
    process.env.COMPENSATION_RECONCILE_MS ?? DEFAULT_COMPENSATION_RECONCILE_MS,
  );
  try {
    await scheduleCompensationReconcile(queues[QUEUES.coupons], compensationReconcileMs);
    logger.info({ everyMs: compensationReconcileMs }, 'compensation reconcile scheduled (0 = off)');
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'compensation reconcile could not be scheduled');
  }

  const lateOrdersPollMs = Number(process.env.LATE_ORDERS_POLL_MS ?? DEFAULT_LATE_ORDERS_POLL_MS);
  try {
    await scheduleLateOrdersPoll(queues[QUEUES.lateOrders], lateOrdersPollMs);
    logger.info({ everyMs: lateOrdersPollMs }, 'late-orders poll scheduled (0 = off)');
  } catch (err) {
    /* Not fatal: without the poller the gateway answers from Yiji directly. */
    logger.warn({ err: (err as Error).message }, 'late-orders poll could not be scheduled');
  }
  /*
   * ...and when the queue CHANGED, the screens are told at once through the
   * socket-gateway (`late-orders:changed` to every agent), the same service
   * call the notification push makes. Fire-and-forget: the snapshot is already
   * written, and a page that misses the push catches up on its slow poll.
   */
  const lateOrdersChanged =
    config.SOCKET_GATEWAY_URL && config.SVC_GATEWAY_TOKEN
      ? (change: { vendorKey: string; builtAt: string }) => {
          void fetch(`${config.SOCKET_GATEWAY_URL}/jobs/late-orders-changed`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${config.SVC_GATEWAY_TOKEN}`,
            },
            body: JSON.stringify(change),
            signal: AbortSignal.timeout(5_000),
          })
            /* LOGGED, not swallowed (2026-10-13): a broken push used to leave
               no trace at all. Still not retried - screens catch up on their
               2-minute safety poll. */
            .then((res) => {
              if (!res.ok) {
                logger.warn(
                  { status: res.status, vendorKey: change.vendorKey },
                  'late-orders push refused by the socket-gateway',
                );
              }
            })
            .catch((err: unknown) => {
              logger.warn(
                { err: (err as Error)?.message ?? String(err), vendorKey: change.vendorKey },
                'late-orders push failed - screens catch up on their safety poll',
              );
            });
        }
      : undefined;

  const deps: ProcessorDeps = {
    logger,
    directus,
    mail,
    queues,
    onInAppNotification: pushToScreen,
    ai: config.SVC_AI_TOKEN
      ? {
          gatewayUrl: config.AI_GATEWAY_URL,
          gatewayToken: config.SVC_AI_TOKEN,
          workerUserId: config.AI_WORKER_USER_ID,
        }
      : undefined,
    imports: {
      directusUrl: config.DIRECTUS_INTERNAL_URL,
      directusToken: config.SVC_WORKERS_TOKEN,
    },
    inactivityMinutes,
    redis: connection,
    ...(config.SOCKET_GATEWAY_URL && config.SVC_GATEWAY_TOKEN
      ? { gatewayJobs: { url: config.SOCKET_GATEWAY_URL, token: config.SVC_GATEWAY_TOKEN } }
      : {}),
    onLateOrdersChanged: lateOrdersChanged,
    lateOrdersPollMs,
  };
  // Bounded parallelism per queue. Jobs are independent, so concurrency is safe
  // (unlike retries) — it just lets a worker process several jobs at once instead
  // of strictly one at a time (BullMQ's default). Tune via WORKER_CONCURRENCY.
  const workerConcurrency = Number(process.env.WORKER_CONCURRENCY ?? 5);
  /**
   * How long a job may hold its lock before BullMQ calls it stalled.
   *
   * The default is 30 SECONDS, and the SLA reconcile blows straight through it:
   * it walks every open ticket and PATCHes Directus per ticket, sequentially,
   * with a 15s ceiling on each request. When the lock lapses BullMQ re-runs the
   * job as stalled while the original is still working — so the sweep ran twice
   * over the same tickets and then failed to finish either copy
   * ("could not renew lock", "Missing lock … moveToFinished"). That pair filled
   * the error log with a quarter of a million lines and made every genuine
   * failure unfindable.
   *
   * Five minutes is chosen against the work, not the symptom: it is far longer
   * than a healthy sweep and still short enough that a genuinely dead worker is
   * reclaimed promptly.
   */
  const lockDuration = Number(process.env.WORKER_LOCK_MS ?? 300_000);
  const workers = queueNames.map(
    (queue) =>
      new Worker(
        queue,
        async (job) => {
          const processor = processors[queue];
          await processor(job, deps);
        },
        {
          connection,
          concurrency: workerConcurrency,
          prefix: bullPrefixValue,
          lockDuration,
          // Check for stalled jobs on the same cadence rather than the 30s
          // default, so a long healthy job is not repeatedly inspected.
          stalledInterval: lockDuration,
        },
      ),
  );
  for (const w of workers) {
    w.on('completed', () => jobsProcessed.inc({ queue: w.name }));
    w.on('failed', (job, err) => {
      jobsFailed.inc({ queue: w.name });
      /*
       * `err.message` ALONE LOSES THE FAILURE.
       *
       * A Directus SDK rejection is not an Error — it is `{ errors: [...] }` —
       * so `.message` is undefined and pino drops the key entirely. The log
       * then says only "job failed", which is what a real staging failure
       * looked like while it was being diagnosed: five identical lines, no
       * cause, nothing to act on.
       */
      const detail =
        err?.message ||
        (err as unknown as { errors?: Array<{ message?: string }> })?.errors?.[0]?.message ||
        (typeof err === 'object' ? JSON.stringify(err).slice(0, 400) : String(err));
      /*
       * THE SAME LESSON AGAIN, ONE LAYER OUT: a refusal's REASON is not in its
       * message.
       *
       * `YijiRefusedError` is built with Yiji's parsed response as a third
       * constructor argument and keeps it on `.body` — but `.message` is only
       * ever `admin <path> refused (400)`. So for the whole life of the
       * customer-push feature the log said "refused (400)" and nothing else,
       * and the actual cause ("Customer has no registered FCM device token.")
       * had to be discovered by probing Yiji's live endpoint by hand.
       *
       * 630 failure lines over 14 days, none of them stating why. That is the
       * cost of dropping a field that was already on the error object.
       */
      const upstream = (err as unknown as { body?: unknown })?.body;
      logger.error(
        {
          queue: w.name,
          jobId: job?.id,
          err: detail,
          /* Only when it carries something — an absent `body` must not add a
             null key to every unrelated queue's failures. */
          ...(upstream === undefined || upstream === null
            ? {}
            : { upstream: JSON.stringify(upstream).slice(0, 400) }),
          stack: err?.stack?.slice(0, 600),
        },
        'job failed',
      );
    });
  }
  logger.info(`workers started for queues: ${Object.values(QUEUES).join(', ')}`);

  const app = Fastify({ loggerInstance: logger as unknown as FastifyBaseLogger });
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');
    reply.removeHeader('X-Powered-By');
    return payload;
  });
  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/ready', async (_req, reply) => {
    if (connection.status !== 'ready')
      return reply.code(503).send({ status: 'not-ready', checks: { redis: connection.status } });
    try {
      if ((await connection.ping()) !== 'PONG')
        return reply.code(503).send({ status: 'not-ready', checks: { redis: 'no-pong' } });
    } catch {
      return reply.code(503).send({ status: 'not-ready', checks: { redis: 'unreachable' } });
    }
    return { status: 'ready', checks: { redis: 'ok' } };
  });
  app.get('/metrics', async (_req, reply) => {
    // Refresh queue-depth gauges from BullMQ before rendering (async work that
    // can't live in a synchronous onCollect hook).
    await Promise.all(
      queueNames.map(async (name) => {
        try {
          const counts = await queues[name].getJobCounts(
            'waiting',
            'active',
            'delayed',
            'failed',
            'completed',
          );
          for (const [state, value] of Object.entries(counts)) {
            queueDepth.set(value, { queue: name, state });
          }
        } catch {
          // Redis hiccup — leave the last-known gauge values in place.
        }
      }),
    );
    reply.header('content-type', metrics.contentType);
    return metrics.render();
  });
  await app.listen({ port: config.HEALTH_PORT, host: '0.0.0.0' });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, 'shutting down — draining workers');
    clearInterval(reportSyncTimer);
    clearInterval(couponSweepTimer);
    await Promise.all(workers.map((w) => w.close()));
    /* The last buffered Yiji usage rows, after the jobs that made them. */
    await yijiUsage.stop();
    await Promise.all(Object.values(queues).map((q) => q.close()));
    await app.close();
    await connection.quit();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('workers failed to start:', err);
  process.exit(1);
});
