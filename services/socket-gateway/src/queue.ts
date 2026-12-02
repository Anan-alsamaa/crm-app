import { Queue } from 'bullmq';
import { createRedis, bullPrefix } from '@yiji/shared-config/redis';
import type { Redis, Cluster } from 'ioredis';
import type { Logger } from 'pino';
import {
  QUEUES,
  DEFAULT_JOB_OPTIONS,
  type AutomationJob,
  type ImportJob,
  type NotificationJob,
  type ReportJob,
  type RoutingJob,
  type CustomerPushJob,
  CouponPushJob,
  type CouponRemoveJob,
  COUPON_REMOVE_JOB_NAME,
  type CouponReplaceJob,
  type CouponEditJob,
  type LateOrdersEventJob,
  LATE_ORDERS_EVENT_JOB,
  type Yiji2CouponEventJob,
  YIJI2_COUPON_EVENT_JOB,
  type Yiji2CompensationEventJob,
  YIJI2_COMPENSATION_EVENT_JOB,
  COUPON_REPLACE_JOB_NAME,
  COUPON_EDIT_JOB_NAME,
  ROUTING_RECLAIM_WAIT_MS,
} from '@yiji/shared-types';

/**
 * Side-effect job producer. Emits BullMQ jobs (automation, etc.) for the workers
 * service. When Redis is disabled (local single-instance dev) this is a no-op so
 * the gateway still runs — side effects are simply skipped.
 */
export interface SideEffectProducer {
  conversationCreated(conversationId: string): Promise<void>;
  /** `content` is carried into the automation context so keyword rules
   *  (condition `{field: 'context.message', op: 'contains', ...}`) can match. */
  messageReceived(conversationId: string, content?: string): Promise<void>;
  /** Admin-triggered: enqueue a contact CSV import. Returns the BullMQ job id,
   *  or null when the queue is disabled (no Redis) so callers can surface 503. */
  enqueueImport(job: ImportJob): Promise<string | null>;
  /** Admin-triggered: enqueue a "run now" for a saved report. */
  enqueueReport(job: ReportJob): Promise<string | null>;
  /** Agent-triggered: notify the assignee of a conversation/ticket. `jobId` is
   *  deterministic (assign-<type>-<entity>-<assignee>) so repeat calls collapse. */
  enqueueNotification(job: NotificationJob, jobId: string): Promise<string | null>;
  /**
   * Kick off auto-assignment for a conversation nobody owns yet. The jobId is
   * deterministic per conversation so a burst of customer messages starts ONE
   * ladder rather than racing several against each other.
   */
  enqueueRouting(job: RoutingJob): Promise<string | null>;
  /**
   * Admin-triggered: tell Yiji about an approved coupon. The jobId is the
   * approval's own id, so a supervisor double-clicking Approve, or the page
   * retrying, cannot queue the same coupon twice.
   */
  enqueueCouponPush(job: CouponPushJob): Promise<string | null>;
  /**
   * EMA-80: take a ticket's coupon back (workers: the `remove` job on the
   * coupons queue). Optional so test stubs need not provide it.
   */
  enqueueCouponRemove?(job: CouponRemoveJob): Promise<string | null>;
  /**
   * Owner, 2026-10-27: an approved coupon was edited - swap it for its
   * replacement (workers: the `replace` job on the coupons queue). Optional so
   * test stubs need not provide it.
   */
  enqueueCouponReplace?(job: CouponReplaceJob): Promise<string | null>;
  /** Edit an approved coupon IN PLACE (owner, 2026-11-11). */
  enqueueCouponEdit?(job: CouponEditJob): Promise<string | null>;
  /**
   * ONE ORDER EVENT from the platform (owner, 2026-11-15), for the workers'
   * live orders table. No custom jobId: the receiver already dedupes by event
   * id in Redis, and a BullMQ id blocks the next add. Optional for test stubs.
   */
  enqueueLateOrdersEvent?(job: LateOrdersEventJob): Promise<string | null>;
  /**
   * YIJI V2 (contract 17 Nov 2026): one `coupon.granted` / `customer.created`
   * event for the workers' coupons queue. Optional so test stubs need not
   * provide it.
   */
  enqueueYiji2CouponEvent?(job: Yiji2CouponEventJob): Promise<string | null>;
  /**
   * YIJI V2 (owner, 18 Nov 2026): one `compensation.*` event for the workers'
   * coupons queue. Optional so test stubs need not provide it.
   */
  enqueueYiji2CompensationEvent?(job: Yiji2CompensationEventJob): Promise<string | null>;
  /**
   * Tell a customer's phone an agent replied while they were away. Enqueued
   * only when no customer socket is in the conversation — somebody watching
   * the chat does not need a notification about the message on their screen.
   */
  enqueueCustomerPush(job: CustomerPushJob): Promise<string | null>;
  /**
   * AI auto-reply draft for a customer message (owner, 2026-10-13). Delayed a
   * few seconds so a burst of messages is answered once; no custom jobId (a
   * BullMQ id blocks the next add). Optional: test stubs need not provide it.
   */
  enqueueAiAutoReply?(conversationId: string): Promise<void>;
  close(): Promise<void>;
}

/** Coalesces a burst of customer messages into one AI draft. */
const AI_AUTO_REPLY_DELAY_MS = 4_000;

class NoopProducer implements SideEffectProducer {
  constructor(private readonly logger: Logger) {}
  async conversationCreated(): Promise<void> {
    this.logger.debug('side-effect skipped (Redis disabled): conversation_created');
  }
  async messageReceived(): Promise<void> {
    this.logger.debug('side-effect skipped (Redis disabled): message_received');
  }
  async enqueueRouting(): Promise<string | null> {
    this.logger.warn('auto-assignment skipped (Redis disabled)');
    return null;
  }
  async enqueueImport(): Promise<string | null> {
    this.logger.warn('enqueue import skipped (Redis disabled)');
    return null;
  }
  async enqueueReport(): Promise<string | null> {
    this.logger.warn('enqueue report skipped (Redis disabled)');
    return null;
  }
  async enqueueNotification(): Promise<string | null> {
    this.logger.warn('enqueue notification skipped (Redis disabled)');
    return null;
  }
  async enqueueCouponPush(): Promise<string | null> {
    this.logger.warn('coupon push skipped (Redis disabled)');
    return null;
  }
  async enqueueCouponRemove(): Promise<string | null> {
    this.logger.warn('coupon removal skipped (Redis disabled)');
    return null;
  }
  async enqueueCustomerPush(): Promise<string | null> {
    this.logger.warn('customer push skipped (Redis disabled)');
    return null;
  }
  async enqueueLateOrdersEvent(): Promise<string | null> {
    this.logger.warn('order event skipped (Redis disabled)');
    return null;
  }
  async enqueueYiji2CouponEvent(): Promise<string | null> {
    this.logger.warn('yiji2 coupon event skipped (Redis disabled)');
    return null;
  }
  async enqueueYiji2CompensationEvent(): Promise<string | null> {
    this.logger.warn('yiji2 compensation event skipped (Redis disabled)');
    return null;
  }
  async close(): Promise<void> {}
}

class BullProducer implements SideEffectProducer {
  private readonly automation: Queue;
  private readonly imports: Queue;
  private readonly reports: Queue;
  private readonly notifications: Queue;
  private readonly routing: Queue;
  private readonly coupons: Queue;
  private readonly customerPush: Queue;
  private readonly ai: Queue;
  private readonly lateOrders: Queue;
  private readonly connection: Redis | Cluster;
  /* On a cluster a queue's keys must hash to ONE shard or BullMQ's Lua
   * scripts fail with CROSSSLOT — hence the hash tag. undefined on
   * standalone, which leaves BullMQ's default keyspace untouched. */
  private readonly prefix: string | undefined;
  constructor(redisUrl: string) {
    // Same auto-reconnect posture as the Socket.IO Redis clients.
    // Cluster-aware — see @yiji/shared-config/redis for why.
    this.connection = createRedis(redisUrl);
    this.prefix = bullPrefix(redisUrl);
    this.connection.on('error', () => {
      /* swallow — retried by retryStrategy; logged once by BullMQ */
    });
    this.automation = new Queue(QUEUES.automation, {
      connection: this.connection,
      prefix: this.prefix,
    });
    // Admin-triggered enqueue (imports/reports) lands on the same queues the
    // workers consume — the job NAME is cosmetic; the queue + data shape match.
    this.imports = new Queue(QUEUES.imports, { connection: this.connection, prefix: this.prefix });
    this.reports = new Queue(QUEUES.reports, { connection: this.connection, prefix: this.prefix });
    // Agent-triggered assignment notifications land on the same `notifications`
    // queue the workers' notifications processor consumes (per-type user
    // preferences + email fanout live there — we do NOT notify from here).
    this.notifications = new Queue(QUEUES.notifications, {
      connection: this.connection,
      prefix: this.prefix,
    });
    this.routing = new Queue(QUEUES.routing, { connection: this.connection, prefix: this.prefix });
    this.coupons = new Queue(QUEUES.coupons, { connection: this.connection, prefix: this.prefix });
    this.customerPush = new Queue(QUEUES.customerPush, {
      connection: this.connection,
      prefix: this.prefix,
    });
    this.ai = new Queue(QUEUES.ai, { connection: this.connection, prefix: this.prefix });
    this.lateOrders = new Queue(QUEUES.lateOrders, {
      connection: this.connection,
      prefix: this.prefix,
    });
  }
  async enqueueLateOrdersEvent(job: LateOrdersEventJob): Promise<string | null> {
    const added = await this.lateOrders.add(LATE_ORDERS_EVENT_JOB, job, {
      ...DEFAULT_JOB_OPTIONS,
      /* Transport, not the record: the live table is the record. */
      removeOnComplete: true,
      removeOnFail: true,
    });
    return added.id ?? null;
  }
  async enqueueYiji2CouponEvent(job: Yiji2CouponEventJob): Promise<string | null> {
    const added = await this.coupons.add(YIJI2_COUPON_EVENT_JOB, job, {
      ...DEFAULT_JOB_OPTIONS,
      /* No custom id (a kept id swallows retries); the event id is deduped
         by the receiver, and the job is idempotent on the row's receipt. */
      removeOnComplete: true,
      removeOnFail: true,
    });
    return added.id ?? null;
  }
  async enqueueYiji2CompensationEvent(job: Yiji2CompensationEventJob): Promise<string | null> {
    const added = await this.coupons.add(YIJI2_COMPENSATION_EVENT_JOB, job, {
      ...DEFAULT_JOB_OPTIONS,
      /* Same as the coupon events: no custom id; the receiver dedupes the
         event id and the job is idempotent on the case row. */
      removeOnComplete: true,
      removeOnFail: true,
    });
    return added.id ?? null;
  }
  async enqueueAiAutoReply(conversationId: string): Promise<void> {
    /* Parked (owner, 2026-10-14): nothing is queued unless this environment
       sets AI_AUTO_REPLY=on. Without it every customer message would queue a
       job that can only be refused - and on production, where the worker
       cannot reach the AI gateway, fail and retry into the logs. */
    if (process.env.AI_AUTO_REPLY !== 'on') return;
    await this.ai.add(
      'auto_reply',
      { job: 'auto_reply', conversationId },
      { ...DEFAULT_JOB_OPTIONS, delay: AI_AUTO_REPLY_DELAY_MS },
    );
  }
  async enqueueImport(job: ImportJob): Promise<string | null> {
    const added = await this.imports.add('import', job, DEFAULT_JOB_OPTIONS);
    return added.id ?? null;
  }
  async enqueueReport(job: ReportJob): Promise<string | null> {
    const added = await this.reports.add('run-now', job, DEFAULT_JOB_OPTIONS);
    return added.id ?? null;
  }
  async enqueueNotification(job: NotificationJob, jobId: string): Promise<string | null> {
    const added = await this.notifications.add(job.type, job, { ...DEFAULT_JOB_OPTIONS, jobId });
    return added.id ?? null;
  }
  async enqueueCouponPush(job: CouponPushJob): Promise<string | null> {
    const added = await this.coupons.add('push', job, {
      ...DEFAULT_JOB_OPTIONS,
      /*
       * The id dedupes two rapid clicks on Approve. It must NOT outlive the
       * job, and this is where that went wrong: the default keeps the last
       * thousand COMPLETED jobs, and BullMQ silently ignores an `add` whose id
       * already exists. So the first push — which completed as `disabled`
       * because delivery was switched off — permanently blocked every later
       * attempt for that coupon. The sweep reported "queued: 1" and nothing
       * was queued; the Retry button was dead for the same reason.
       *
       * Removing on completion frees the id the moment the work is done. The
       * real double-send guard was never this: it is the RECEIPT, re-read
       * inside the processor, which no queue trick can substitute for.
       */
      removeOnComplete: true,
      /*
       * And on FAILURE too, for exactly the same reason.
       *
       * `DEFAULT_JOB_OPTIONS` sets `removeOnFail: false`, which keeps a failed
       * job — and therefore its id — for ever. That is the completed-job bug
       * again wearing different clothes: a coupon whose push genuinely failed
       * would keep its id, and the Retry button would silently enqueue nothing.
       * An orphan of exactly this shape was found in Redis, outliving the
       * approval row it belonged to.
       *
       * Nothing is lost by dropping it: the FAILURE is recorded on the approval
       * row as `yiji_push_error`, which is what the console reads and what a
       * supervisor acts on. The queue is transport, not the record.
       */
      removeOnFail: true,
      jobId: `coupon-push-${job.couponApprovalId}`,
    });
    return added.id ?? null;
  }
  async enqueueCouponRemove(job: CouponRemoveJob): Promise<string | null> {
    /* NO custom jobId: BullMQ ignores an add whose id still exists, which has
       swallowed retries three times in this codebase. The worker is
       idempotent instead - it re-reads the row and stops if it is removed. */
    const added = await this.coupons.add(COUPON_REMOVE_JOB_NAME, job, {
      ...DEFAULT_JOB_OPTIONS,
      removeOnComplete: true,
      removeOnFail: true,
    });
    return added.id ?? null;
  }
  async enqueueCouponReplace(job: CouponReplaceJob): Promise<string | null> {
    /* NO custom jobId, for the same reason as the removal: the worker re-reads
       both rows and resumes or stops on what it finds there. */
    const added = await this.coupons.add(COUPON_REPLACE_JOB_NAME, job, {
      ...DEFAULT_JOB_OPTIONS,
      removeOnComplete: true,
      removeOnFail: true,
    });
    return added.id ?? null;
  }
  async enqueueCouponEdit(job: CouponEditJob): Promise<string | null> {
    /* No custom jobId: the worker re-reads the row; the screen reads its own
       outcome by editRequestId. */
    const added = await this.coupons.add(COUPON_EDIT_JOB_NAME, job, {
      ...DEFAULT_JOB_OPTIONS,
      removeOnComplete: true,
      removeOnFail: true,
    });
    return added.id ?? null;
  }
  async enqueueCustomerPush(job: CustomerPushJob): Promise<string | null> {
    /*
     * Deduped per MESSAGE, not per conversation: an agent sending three lines
     * in a row while the customer is away is one conversation but three
     * distinct things they have not seen. The job id keys on the send time so
     * a retry of the same send cannot double-notify, while a genuinely new
     * message still gets through.
     */
    const added = await this.customerPush.add('reply', job, {
      ...DEFAULT_JOB_OPTIONS,
      jobId: `customer-push-${job.conversationId}-${job.sentAt}`,
    });
    return added.id ?? null;
  }
  async enqueueRouting(job: RoutingJob): Promise<string | null> {
    // Deterministic id per conversation+stage: a burst of customer messages must
    // start ONE ladder, not race several that fight over the same assignee.
    /*
     * A reclaim runs LATE on purpose — it is a grace period for an agent whose
     * connection dropped, not an immediate handover. Every other stage is
     * scheduled by the ladder itself with its own delay; this one is enqueued
     * by the gateway at the moment of the disconnect, so the wait belongs here.
     *
     * The deterministic jobId does double duty for it: an agent whose network
     * flaps three times in a minute produces one pending reclaim per
     * conversation, not three.
     */
    /*
     * A COMPLETED JOB'S ID STILL BLOCKS THE NEXT ONE.
     *
     * `route-assign-<conversation>` was fixed for the life of a conversation,
     * and BullMQ IGNORES an add() whose id already exists — completed or not.
     * So the ladder could be armed exactly once per chat, ever. Measured in
     * production: conversation aa581e1a ran its ladder at 06:16:50, the
     * customer wrote again at 12:32:15, and the worker logged NOTHING at all —
     * not even "standing down". The job never existed; the enqueue was
     * swallowed as a duplicate of one that had finished six hours earlier.
     *
     * The same shape as the coupon bug already on record here: a custom jobId
     * outliving its completed job, and the producer reporting success while
     * queueing nothing.
     *
     * `assign` now carries the moment it was raised, so every time a customer
     * is left waiting the ladder can start again. Idempotency inside one
     * wake-up still holds — the worker stands down when somebody is already
     * being given the chat, and a burst of messages in the same millisecond
     * collapses to one job.
     *
     * RECLAIM KEEPS ITS FIXED ID on purpose: it is a delayed grace period, and
     * an agent whose network flaps three times in a minute must produce one
     * pending reclaim per conversation, not three.
     */
    /*
     * A SIGN-OUT HANDOVER RUNS NOW (owner, 29 Nov 2026): the agent chose to
     * hand their chats on, so there is nothing to wait for. Its own id, so a
     * grace-period reclaim already waiting for the same chat cannot swallow it
     * (that one then finds the chat moved and stands down).
     */
    const reclaimId =
      job.stage === 'reclaim'
        ? `route-reclaim-${job.conversationId}${job.immediate ? '-now' : ''}`
        : null;
    /*
     * ...AND A FINISHED RECLAIM MUST NOT BLOCK THE NEXT ONE (29 Nov 2026).
     * Completed jobs are kept (removeOnComplete: 1000), and BullMQ ignores an
     * add() whose id exists - so a chat reclaimed once could not be reclaimed
     * again until that record aged out, and the next sign-out would leave the
     * chat with an agent who had gone. A WAITING one is kept on purpose: that
     * is the "one pending reclaim per chat" a flapping network relies on.
     */
    if (reclaimId) {
      try {
        const existing = await this.routing.getJob(reclaimId);
        if (existing) {
          const state = await existing.getState();
          if (state === 'completed' || state === 'failed') await existing.remove();
        }
      } catch {
        /* Best effort: a lookup that fails must never stop the enqueue below. */
      }
    }
    const added = await this.routing.add(job.stage, job, {
      ...DEFAULT_JOB_OPTIONS,
      ...(job.stage === 'reclaim' && !job.immediate ? { delay: ROUTING_RECLAIM_WAIT_MS } : {}),
      jobId: reclaimId ?? `route-${job.stage}-${job.conversationId}-${Date.now()}`,
    });
    return added.id ?? null;
  }
  async conversationCreated(conversationId: string): Promise<void> {
    const job: AutomationJob = {
      triggerEvent: 'conversation_created',
      entity: { type: 'conversation', id: conversationId },
      context: {},
      _depth: 0,
    };
    await this.automation.add('conversation_created', job);
  }
  async messageReceived(conversationId: string, content?: string): Promise<void> {
    const job: AutomationJob = {
      triggerEvent: 'message_received',
      entity: { type: 'conversation', id: conversationId },
      context: content ? { message: content } : {},
      _depth: 0,
    };
    await this.automation.add('message_received', job);
  }
  async close(): Promise<void> {
    await this.automation.close();
    await this.ai.close();
    await this.lateOrders.close();
    await this.imports.close();
    await this.reports.close();
    await this.notifications.close();
    await this.connection.quit();
  }
}

export function createProducer(
  opts: { redisEnabled: boolean; redisUrl: string },
  logger: Logger,
): SideEffectProducer {
  return opts.redisEnabled ? new BullProducer(opts.redisUrl) : new NoopProducer(logger);
}
