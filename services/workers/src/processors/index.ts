import type { Job, Queue } from 'bullmq';
import type { Logger } from 'pino';
import { createItem, readItem, readItems, updateItem } from '@directus/sdk';
import {
  QUEUES,
  asCouponPushConnector,
  createEnvConnectorRegistry,
  mockVendorsAllowed,
  isUnknownVendor,
  vendorsFromRows,
  type ConnectorRegistry,
  type VendorRow,
  type VendorIntegrationRow,
  VENDOR_INTEGRATION_READ_FIELDS,
  type QueueName,
  type NotificationJob,
  type SlaJob,
  type AiJob,
  type AutomationJob,
  type ImportJob,
  type ReportJob,
  type RoutingJob,
  type CouponPushJob,
  type CouponRemoveJob,
  COUPON_REMOVE_JOB_NAME,
  COUPON_REPLACE_JOB_NAME,
  COUPON_EDIT_JOB_NAME,
  type CouponEditJob,
  type CustomerPushJob,
  errorText,
  createYijiCouponOrdersReader,
  createYijiOrderGroupReader,
  createYijiCouponReader,
  fetchWithYijiUsage,
  yijiBackupTokenFromEnv,
  type YijiUsageSink,
  LateOrdersEventJob,
  LATE_ORDERS_EVENT_JOB,
  Yiji2CouponEventJob,
  YIJI2_COUPON_EVENT_JOB,
  Yiji2CompensationEventJob,
  YIJI2_COMPENSATION_EVENT_JOB,
  COMPENSATION_CASES_COLLECTION,
  compensationCasesOf,
} from '@yiji/shared-types';
import type { MailTransport } from '../mail/index.js';
import type { YijiDirectusClient } from '@yiji/shared-config';
import { envKey } from '@yiji/shared-config/redis';
import { processSlaJob, type SlaDeps } from './sla.js';
import { processNotificationJob, type NotifDeps } from './notifications.js';
import { processAiJob, type AiDeps } from './ai.js';
import {
  processAutomationJob,
  runInactivitySweep,
  INACTIVITY_SWEEP_NAME,
  type AutomationDeps,
} from './automation.js';
import { processImportJob, type ImportsDeps } from './imports.js';
import { processReportJob, type ReportsDeps } from './reports.js';
import {
  couponLockKey,
  processCouponPushJob,
  setStagingCouponBranch,
  type CouponPushLock,
} from './coupon-push.js';
import {
  COUPON_EDIT_LOCK_MS,
  COUPON_EDIT_RECOVER_JOB,
  isFrozen,
  processCouponEditJob,
  recoverStuckCouponEdits,
} from './coupon-edit.js';
import { readCouponVendor, resolveCouponConnector } from './coupon-vendor.js';
import { processCouponRemoveOrPullBack } from './coupon-pull-back.js';
import { processYiji2CouponEvent } from './coupon-yiji2-events.js';
import {
  COMPENSATION_GRANT_STASH_MS,
  processYiji2CompensationEvent,
  type CompensationGrant,
} from './compensation-yiji2-events.js';
import { createYijiCouponRemover } from '../lib/yiji-coupon-remover.js';
import { purgeYijiUsage, YIJI_USAGE_RETENTION_JOB } from './yiji-usage.js';
import {
  runYijiVolumeCheck,
  yijiVolumeThresholdsFromEnv,
  YIJI_VOLUME_ALERT_JOB,
  type VolumeAlertRedis,
} from './yiji-volume-alert.js';
export { runCouponDeliverySweep } from './coupon-push.js';
import {
  COUPON_MISUSE_CHECK_JOB,
  alertAdministrators,
  runCouponMisuseCheck,
  type MisuseRedis,
} from './coupon-misuse-check.js';
import { COUPON_CUSTOMER_CHECK_JOB, runCouponCustomerCheck } from './coupon-customer-check.js';
import {
  alertGeneralCoupon,
  GENERAL_COUPON_REQUEST_ALERT_JOB,
  loadCompensationFacts,
  loadMarketingFacts,
  runGeneralCouponRequestAlert,
  type GeneralAlertRedis,
  type GeneralCouponAlertDeps,
} from './general-coupon-alert.js';
import {
  STORE_NOTIFY_SEND_JOB,
  runStoreNotifySend,
  saraposConfigFromEnv,
} from './store-notify-send.js';
import {
  MARKETING_COUPON_SEND_JOB,
  marketingYijiConfigFromEnv,
  runMarketingCouponSend,
} from './marketing-coupon-send.js';
import { processCustomerPushJob } from './customer-push.js';
import { handleRouting } from '../routing.js';
import {
  DEFAULT_LATE_ORDERS_POLL_MS,
  runLateOrdersPoll,
  type LateOrdersChange,
  type PollRedis,
} from './late-orders-poll.js';
import { type CustomerMessageDeps } from './compensation-customer-message.js';
import {
  COMPENSATION_RECONCILE_JOB,
  reconcileCompensationCases,
  type CompensationReconcileDeps,
} from './compensation-reconcile.js';
import { applyLateOrdersEvent } from './late-orders-events.js';
import {
  createTicketRepo,
  createConversationRepo,
  createNotificationsRepo,
  createRoutingRepo,
  createTeamRepo,
} from './directus-repos.js';

/**
 * Queue processor registry — every queue (sla, notifications, ai, automation,
 * imports, reports) is backed by a real processor.
 */
export interface ProcessorDeps {
  logger: Logger;
  directus: YijiDirectusClient;
  mail: MailTransport;
  queues: Record<QueueName, Queue>;
  onInAppNotification?: (n: { id: string; recipient: string; type: string }) => void;
  /** AI gateway URL + service token — used by the `ai` processor. */
  ai?: { gatewayUrl: string; gatewayToken: string; workerUserId: string };
  /** Directus URL + service token for the imports processor to download CSVs. */
  imports?: { directusUrl: string; directusToken: string };
  /** Minutes of silence before a conversation is swept as inactive. */
  inactivityMinutes?: number;
  /** Redis for the late-orders snapshot + its lock (the BullMQ connection). */
  redis?: PollRedis;
  /** The socket-gateway's service routes (`/jobs/*`): URL + service token. */
  gatewayJobs?: { url: string; token: string };
  /** Tell every agent's screen the late-orders queue changed (socket-gateway). */
  onLateOrdersChanged?: (change: LateOrdersChange) => void | Promise<void>;
  /** The late-orders poll interval, for its lock's lifetime. */
  lateOrdersPollMs?: number;
}

export type Processor = (job: Job, deps: ProcessorDeps) => Promise<void>;

/**
 * One poster for the process, because it CACHES ITS TOKEN.
 *
 * Rebuilt per job it would sign into Yiji again on every coupon — a login per
 * delivery, and a burst of them the moment a supervisor approves a batch.
 */
/**
 * COUPON DELIVERY IS OFF UNTIL SOMEBODY TURNS IT ON.
 *
 * Every other integration in this service is safe to have running: the worst a
 * misconfigured one does is fail. This one hands real money to real customers,
 * and it works from a BACKLOG — the delivery sweep picks up everything approved
 * and undelivered, so the first tick after it goes live sends all of them at
 * once.
 *
 * That must be a decision somebody makes, not a side effect of restarting a
 * worker on a laptop. The credential cannot be the switch, because it is shared
 * with the order status-history integration that has been live for weeks.
 *
 * Off unless `YIJI_COUPON_DELIVERY` is exactly `on`. Everything else still
 * runs: approvals are recorded, jobs are queued, and each one reports
 * `disabled` and stays `approved` — which is the honest state, and exactly what
 * the console now shows as "waiting to be sent to Yiji".
 */
const couponDeliveryEnabled =
  (process.env.YIJI_COUPON_DELIVERY ?? '').trim().toLowerCase() === 'on';

/**
 * STAGING ONLY: send every coupon to one test handset instead of the customer.
 *
 * Staging shares Yiji's PRODUCTION coupon API — there is no sandbox — so a
 * coupon raised while testing reaches a real stranger and CANNOT be revoked
 * from our side. Redirecting them all to the owner's own number makes staging
 * safe to exercise end to end (owner, 2026-09-22).
 *
 * REFUSED IN PRODUCTION, loudly. A redirect that survived into production
 * would divert real customers' compensation to a test phone and look entirely
 * healthy doing it — every push would report `delivered`. So this throws at
 * startup rather than logging a warning nobody reads: a worker that cannot
 * start is a visible failure, and a silently misdirected coupon is not.
 *
 * NOT keyed on `NODE_ENV`. Both environments run `NODE_ENV=production` —
 * verified on the live task definitions, 2026-09-22 — so that test would have
 * refused to start the STAGING worker, which is the one that needs this. The
 * honest discriminator is the Directus each worker talks to: production's own
 * host is the thing that must never carry a redirect.
 */
function stagingOnlyPhone(varName: string): string | undefined {
  const to = (process.env[varName] ?? '').trim();
  if (!to) return undefined;
  const directus = (process.env.DIRECTUS_INTERNAL_URL ?? '').toLowerCase();
  if (directus.includes('prod-directus') || directus.includes('crm-api.anan.sa')) {
    throw new Error(
      `${varName} is set on a worker pointed at PRODUCTION Directus ` +
        `(${process.env.DIRECTUS_INTERNAL_URL}). That would divert every customer's ` +
        'message to one test handset while reporting success. Unset it.',
    );
  }
  return to;
}

const redirectCouponsTo = stagingOnlyPhone('COUPON_REDIRECT_PHONE');
/* Staging's test branch (owner, 2026-12-20): same production guard; only
   meaningful with the phone redirect, so refuse it alone. */
const stagingBranchSpec = stagingOnlyPhone('COUPON_REDIRECT_RESTAURANT');
if (stagingBranchSpec && !redirectCouponsTo)
  throw new Error('COUPON_REDIRECT_RESTAURANT is set without COUPON_REDIRECT_PHONE. Unset it.');
setStagingCouponBranch(stagingBranchSpec);

/* Branch notifications to SaraPOS (owner, 2026-10-29): off unless the three
   SARAPOS_* settings are set. Read once - and a staging redirect on a worker
   pointed at production fails the start, like the coupon redirect above. */
const saraposConfig = saraposConfigFromEnv(process.env);

/**
 * EVERY YIJI CALL THIS PROCESS MAKES IS RECORDED (`yiji_api_usage`, owner
 * 2026-10-21). The clients below are built at module load, before a Directus
 * client exists, so they report to this indirection; `index.ts` points it at
 * the buffered recorder once Directus is up. Until then (and in tests) a call
 * is simply not recorded - recording never gates a call.
 */
let yijiUsageSink: YijiUsageSink | null = null;
export function setYijiUsageSink(sink: YijiUsageSink | null): void {
  yijiUsageSink = sink;
}
const onYijiUsage: YijiUsageSink = (e) => yijiUsageSink?.(e);

/**
 * The owner's admin token: a BACKUP for a call the CRM's own Yiji account was
 * refused (owner, 2026-10-21) - never the first credential tried.
 * `YIJI_BACKUP_TOKEN`, or its old name `YIJI_COUPON_REMOVE_TOKEN`.
 */
const yijiBackupToken = yijiBackupTokenFromEnv(process.env);

/**
 * TAKING A COUPON BACK (EMA-80): built once (it caches its login), and only
 * where coupon DELIVERY is on - a worker that may not grant coupons must not
 * remove them either. The CRM's own Yiji account is tried FIRST; the backup
 * token is used for a call only when that account is refused (its role is 403
 * on RemoveUserCoupon) or cannot sign in. Without a backup, a refusal is
 * recorded on the coupon.
 */
const couponRemover = couponDeliveryEnabled
  ? createYijiCouponRemover({
      adminApiUrl: process.env.YIJI_ADMIN_API_URL,
      apiUrl: process.env.YIJI_API_URL,
      adminEmail: process.env.YIJI_ADMIN_EMAIL,
      adminPassword: process.env.YIJI_ADMIN_PASSWORD,
      ...(yijiBackupToken ? { backupToken: yijiBackupToken } : {}),
      tenantId: process.env.YIJI_TENANT_ID || '1',
      onUsage: onYijiUsage,
    })
  : null;

/**
 * COUPON SAFEGUARDS (owner, 2026-11-02): read a coupon back by id, and list a
 * day's orders that used a coupon - both READ-ONLY, with the CRM's own Yiji
 * account (backup token only on a refusal, as everywhere). Built once: each
 * caches its login. Null without the admin credential.
 */
const yijiReadEnv = {
  adminApiUrl: process.env.YIJI_ADMIN_API_URL ?? '',
  apiUrl: process.env.YIJI_API_URL ?? '',
  adminEmail: process.env.YIJI_ADMIN_EMAIL ?? '',
  adminPassword: process.env.YIJI_ADMIN_PASSWORD ?? '',
  ...(yijiBackupToken ? { backupToken: yijiBackupToken } : {}),
  onUsage: onYijiUsage,
};
const couponReader = createYijiCouponReader(yijiReadEnv);
const couponOrdersReader = createYijiCouponOrdersReader(yijiReadEnv);
/** A per-coupon push lock on the workers' Redis: SET NX with an expiry. */
function couponPushLock(redis: NonNullable<ProcessorDeps['redis']>) {
  const r = redis as unknown as {
    set(k: string, v: string, px: 'PX', ms: number, nx: 'NX'): Promise<unknown>;
    get(k: string): Promise<string | null>;
    del(k: string): Promise<unknown>;
  };
  /* A token per ACQUIRE (not per process): two jobs in one task never
     release each other's lock. */
  const held = new Map<string, string>();
  return {
    acquire: async (key: string, ttlMs: number) => {
      const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const ok = (await r.set(envKey(key), token, 'PX', ttlMs, 'NX')) === 'OK';
      if (ok) held.set(key, token);
      return ok;
    },
    /* Only our own lock: one that expired and was taken by another is left alone. */
    release: async (key: string) => {
      const token = held.get(key);
      held.delete(key);
      if (token && (await r.get(envKey(key))) === token) await r.del(envKey(key));
    },
  };
}

/**
 * Where a V2 compensation coupon's `coupon.granted` waits for the
 * `compensation.decided` that names its case (V2 sends the grant first).
 */
function compensationGrantStash(redis: NonNullable<ProcessorDeps['redis']>) {
  const r = redis as unknown as {
    set(k: string, v: string, px: 'PX', ms: number): Promise<unknown>;
    get(k: string): Promise<string | null>;
  };
  const key = (vendorKey: string, grantId: string) =>
    envKey(`yiji2:compensation-grant:${vendorKey}:${grantId}`);
  return {
    put: async (vendorKey: string, grantId: string, grant: CompensationGrant) => {
      await r.set(
        key(vendorKey, grantId),
        JSON.stringify(grant),
        'PX',
        COMPENSATION_GRANT_STASH_MS,
      );
    },
    get: async (vendorKey: string, grantId: string): Promise<CompensationGrant | null> => {
      const raw = await r.get(key(vendorKey, grantId));
      if (!raw) return null;
      try {
        const g = JSON.parse(raw) as CompensationGrant;
        return typeof g?.coupon_code === 'string' && g.coupon_code ? g : null;
      } catch {
        return null;
      }
    },
  };
}

/* Group (food-court) orders: one coupon, on the master (owner, 2026-11-11). */
const orderGroupReader = createYijiOrderGroupReader(yijiReadEnv);

/**
 * STAGING ONLY: every customer PUSH to one handset.
 *
 * Same reasoning as the coupon redirect and the same guard: staging shares
 * Yiji's production notification service, so testing otherwise rings a real
 * stranger's phone with an agent's words.
 */
const redirectPushTo = stagingOnlyPhone('PUSH_REDIRECT_PHONE');

/**
 * MV-6: serve `mock` (test) vendors. Read at module load, like the redirects,
 * so ALLOW_MOCK_VENDORS against production Directus stops the worker at
 * startup instead of at its first coupon.
 */
const allowMockVendors = mockVendorsAllowed(process.env);

/**
 * THE COMMERCE CONNECTORS (MV-2), built ONCE for the process.
 *
 * Once, because the connector's admin poster CACHES ITS TOKEN: rebuilt per job
 * it would sign into Yiji again on every coupon - a login per delivery, and a
 * burst of them the moment a supervisor approves a batch. The registry keeps
 * one connector per vendor, so that stays true per vendor.
 *
 * Settings are today's env for every Yiji vendor (`YIJI_VENDOR_ID`, default
 * '1', owns the legacy records) - exactly the env the five Yiji
 * readers/posters were built from before, no order-API token, as before.
 * Since MV-1 the VENDORS come from the `vendors` table (read with the
 * workers' own token, cached), because a coupon row names its vendor by CRM
 * UUID; while that read fails the env vendor still answers, with a warning.
 * Built on the first job, which is the first moment a Directus client exists.
 * Inside the connector each capability is still built by its own
 * `createYiji*` factory, so:
 *  - `readCouponOrderContext` reads Yiji's own record of an order for the
 *    coupon payload (a failure is "less corroboration", never a reason not to
 *    deliver);
 *  - `findCustomerIdByPhone` finds the customer for a coupon with NO order,
 *    null without the admin credential (the coupon then stays `approved`);
 *  - `findCustomerCoupon` reads back whether a customer HOLDS a code before a
 *    refusal is recorded (OPS-54R27RS7, 2026-10-07);
 *  - `adminPost` is the one signed-in poster coupon AND push share.
 */
let registry: ConnectorRegistry | null = null;
/**
 * V2's compensation message to the customer (owner, 17 Dec 2026): the phone
 * from the CRM contact under the v2 vendor, else V2's customer read; one send
 * per V2 event (a Redis claim, 30 days); delivered by the socket-gateway.
 */
function compensationMessageSender(
  deps: ProcessorDeps,
  redis: PollRedis,
  gateway: { url: string; token: string },
): CustomerMessageDeps {
  const key = (eventId: string) => envKey(`compensation-message:sent:${eventId}`);
  return {
    logger: deps.logger,
    async phoneOf(vendorId, customerId) {
      const rows = (await deps.directus.request(
        readItems(
          'contacts' as never,
          {
            filter: { vendor: { _eq: vendorId }, external_customer_id: { _eq: customerId } },
            fields: ['phone'],
            limit: 1,
          } as never,
        ),
      )) as Array<{ phone?: string | null }>;
      const known = rows[0]?.phone?.trim();
      if (known) return known;
      const connector = await connectorsFor(deps).connectorFor(vendorId);
      const profile = await connector.getCustomerProfile?.(customerId);
      return profile?.phone?.trim() || null;
    },
    async claim(eventId) {
      return (await redis.set(key(eventId), '1', 'PX', 30 * 86_400_000, 'NX')) === 'OK';
    },
    async release(eventId) {
      await (redis as unknown as { del(k: string): Promise<unknown> }).del(key(eventId));
    },
    async deliver(m) {
      const res = await fetch(`${gateway.url}/jobs/compensation-message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${gateway.token}` },
        body: JSON.stringify(m),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`gateway answered ${res.status} for the compensation message`);
    },
  };
}

/** The reconcile job's reads and writes (rows only; no message, no notice). */
function compensationReconcileDeps(
  deps: ProcessorDeps,
  redis: NonNullable<ProcessorDeps['redis']>,
): CompensationReconcileDeps {
  const r = redis as unknown as {
    set(k: string, v: string): Promise<unknown>;
    get(k: string): Promise<string | null>;
  };
  const windowKey = (vendorId: string) => envKey(`compensation-reconcile:since:${vendorId}`);
  return {
    logger: deps.logger,
    async vendors() {
      return (await deps.directus.request(
        readItems(
          'vendors' as never,
          {
            filter: { platform: { _eq: 'yiji2' }, status: { _eq: 'active' } },
            fields: ['id'],
            limit: 20,
          } as never,
        ),
      )) as unknown as Array<{ id: string }>;
    },
    async listFor(vendorId) {
      const api = compensationCasesOf(await connectorsFor(deps).connectorFor(vendorId));
      return api ? (q) => api.list(q) : null;
    },
    async caseById(caseId) {
      const rows = (await deps.directus.request(
        readItems(
          COMPENSATION_CASES_COLLECTION as never,
          { filter: { case_id: { _eq: caseId } }, limit: 1 } as never,
        ),
      )) as unknown as Array<Record<string, unknown> & { id: string; case_id: string }>;
      return rows[0] ?? null;
    },
    async createCase(row) {
      await deps.directus.request(createItem(COMPENSATION_CASES_COLLECTION as never, row as never));
    },
    async updateCase(id, patch) {
      await deps.directus.request(
        updateItem(COMPENSATION_CASES_COLLECTION as never, id, patch as never),
      );
    },
    window: {
      get: (vendorId) => r.get(windowKey(vendorId)),
      set: async (vendorId, since) => void (await r.set(windowKey(vendorId), since)),
    },
  };
}

function connectorsFor(deps: Pick<ProcessorDeps, 'directus' | 'logger'>): ConnectorRegistry {
  registry ??= buildConnectors(deps);
  return registry;
}

/**
 * The platform of a coupon row's vendor, or null when the row has no vendor
 * (a pre-MV-1 row: v1's) or the vendor cannot be resolved (logged by the
 * registry's caller later; here it only means "not provably another platform").
 */
/**
 * The CRM vendor of an inbound v2 event's `yiji2:<platform id>` key: the
 * `yiji2` row with that `yiji_vendor_id`, active or not (the receiver already
 * refused events while it was inactive). Null when there is none.
 */
async function yiji2VendorOf(
  deps: Pick<ProcessorDeps, 'directus'>,
  vendorKey: string,
): Promise<{ id: string } | null> {
  const [platform, platformId] = vendorKey.split(':');
  if (platform !== 'yiji2' || !platformId) return null;
  const rows = (await deps.directus.request(
    readItems(
      'vendors' as never,
      {
        filter: { platform: { _eq: 'yiji2' }, yiji_vendor_id: { _eq: platformId } },
        fields: ['id'],
        limit: 2,
      } as never,
    ),
  )) as unknown as Array<{ id: string }>;
  return rows?.length === 1 ? { id: rows[0]!.id } : null;
}

async function couponPlatform(
  deps: Pick<ProcessorDeps, 'directus' | 'logger'>,
  couponApprovalId: string,
): Promise<string | null> {
  if (!couponApprovalId) return null;
  const vendor = await readCouponVendor(deps.directus, couponApprovalId, deps.logger);
  if (!vendor) return null;
  /* The ROW, not the registry: an inactive v2 vendor (the morning state) is
     invisible to the registry, and its coupon must still never reach v1. */
  try {
    const row = (await deps.directus.request(
      readItem('vendors' as never, vendor, { fields: ['platform'] } as never),
    )) as unknown as { platform?: string | null };
    return row?.platform?.trim() || 'yiji';
  } catch (err) {
    /* FAIL CLOSED: an unknown platform must never fall through to v1's
       admin API (a v2 grant id would delete some v1 customer's coupon).
       Throwing lets BullMQ retry when Directus answers again. */
    deps.logger.warn(
      { id: couponApprovalId, vendor, err: errorText(err) },
      'could not read the coupon vendor platform - not sent anywhere, retried',
    );
    throw new Error(`coupon vendor platform unreadable: ${errorText(err)}`);
  }
}
const buildConnectors = (deps: Pick<ProcessorDeps, 'directus' | 'logger'>) =>
  createEnvConnectorRegistry({
    vendorId: process.env.YIJI_VENDOR_ID,
    /* MV-6: the test vendor's `mock` platform, only with ALLOW_MOCK_VENDORS=true
       (throws if that flag meets production Directus). */
    allowMockVendors,
    loadVendors: async () =>
      vendorsFromRows(
        (await deps.directus.request(
          readItems(
            'vendors' as never,
            {
              /* `platform` picks the connector (MV-6): without it a mock
                 vendor would read as Yiji. Granted in roles.ts. */
              fields: ['id', 'yiji_vendor_id', 'status', 'name', 'platform'],
              limit: -1,
            } as never,
          ),
        )) as unknown as VendorRow[],
      ),
    onDirectoryFallback: (err) =>
      deps.logger.warn(
        { err: errorText(err) },
        'vendors read failed - commerce connectors fall back to the env vendor',
      ),
    /* MV-7: each vendor's NON-SECRET settings (URLs, tenant, brand, notify
       settings) from its record, env per field behind it; credentials stay env
       (YIJI_* for Yiji, VENDOR_<KEY>_* for others). Read separately from the
       vendors list, so a missing grant only degrades settings to env (logged). */
    loadIntegration: async () =>
      (await deps.directus.request(
        readItems(
          'vendors' as never,
          { fields: [...VENDOR_INTEGRATION_READ_FIELDS], limit: -1 } as never,
        ),
      )) as unknown as VendorIntegrationRow[],
    credentialEnv: process.env,
    onSettingsFallback: (err) =>
      deps.logger.warn(
        { err: errorText(err) },
        'vendor integration settings read failed - commerce connectors use the env settings',
      ),
    yiji: {
      client: {
        apiUrl: process.env.YIJI_API_URL ?? '',
        adminApiUrl: process.env.YIJI_ADMIN_API_URL ?? '',
        adminEmail: process.env.YIJI_ADMIN_EMAIL ?? '',
        adminPassword: process.env.YIJI_ADMIN_PASSWORD ?? '',
        /* Backup only, for a call the CRM account was refused; usage recorded. */
        ...(yijiBackupToken ? { backupToken: yijiBackupToken } : {}),
        onUsage: onYijiUsage,
      },
      tenantId: process.env.YIJI_TENANT_ID,
      brandId: process.env.YIJI_BRAND_ID,
      push: {
        notifyUrl: process.env.YIJI_NOTIFY_URL,
        notifyTopic: process.env.YIJI_NOTIFY_TOPIC,
        notifyTitle: process.env.YIJI_NOTIFY_TITLE,
        openChatAction: process.env.YIJI_OPEN_CHAT_ACTION,
        apiKey: process.env.YIJI_API_KEY,
      },
    },
  });

/** Every General coupon alerts the Administrators, once per stage (owner, 17 Nov 2026). */
function generalAlertDeps(deps: ProcessorDeps): GeneralCouponAlertDeps {
  return {
    directus: deps.directus,
    notificationsQueue: deps.queues[QUEUES.notifications],
    logger: deps.logger,
    ...(deps.redis ? { redis: deps.redis as unknown as GeneralAlertRedis } : {}),
  };
}

export const processors: Record<QueueName, Processor> = {
  [QUEUES.sla]: async (job, deps) => {
    const slaDeps: SlaDeps = {
      tickets: createTicketRepo(deps.directus),
      conversations: createConversationRepo(deps.directus),
      teams: createTeamRepo(deps.directus),
      /* Last resort when a breached chat has neither an owner nor a team —
         which, in this deployment, is every unowned chat. Same resolver the
         routing ladder alerts with, so "who is a supervisor" has one answer. */
      supervisorIds: () => createRoutingRepo(deps.directus).supervisorIds!(),
      slaQueue: deps.queues[QUEUES.sla],
      notificationsQueue: deps.queues[QUEUES.notifications],
      logger: deps.logger,
    };
    await processSlaJob(
      job as Job<SlaJob & { deadline?: 'first_response' | 'resolution' }>,
      slaDeps,
    );
  },
  [QUEUES.notifications]: async (job, deps) => {
    const notifDeps: NotifDeps = {
      notifications: createNotificationsRepo(deps.directus),
      mail: deps.mail,
      logger: deps.logger,
      onInAppCreated: deps.onInAppNotification,
    };
    await processNotificationJob(job as Job<NotificationJob>, notifDeps);
  },
  [QUEUES.ai]: async (job, deps) => {
    if (!deps.ai) {
      deps.logger.warn({ jobId: job.id }, 'ai processor invoked without AI deps configured');
      return;
    }
    const aiDeps: AiDeps = {
      directus: deps.directus,
      gatewayUrl: deps.ai.gatewayUrl,
      gatewayToken: deps.ai.gatewayToken,
      workerUserId: deps.ai.workerUserId,
      logger: deps.logger,
    };
    await processAiJob(job as Job<AiJob>, aiDeps);
  },
  [QUEUES.automation]: async (job, deps) => {
    // The recurring inactivity sweep shares the automation queue but isn't a
    // per-entity trigger — it fans out one inactivity job per stale conversation.
    /* `yiji_api_usage` retention (90 days), a daily job on this queue. */
    if (job.name === YIJI_USAGE_RETENTION_JOB) {
      await purgeYijiUsage({ directus: deps.directus, logger: deps.logger });
      return;
    }
    /* Yiji call volume vs its baseline, every 15 min (incident 2026-10-26). */
    if (job.name === YIJI_VOLUME_ALERT_JOB) {
      await runYijiVolumeCheck({
        directus: deps.directus,
        notificationsQueue: deps.queues[QUEUES.notifications],
        ...(deps.redis ? { redis: deps.redis as unknown as VolumeAlertRedis } : {}),
        logger: deps.logger,
        thresholds: yijiVolumeThresholdsFromEnv(process.env),
      });
      return;
    }
    /* CRM coupons used by the wrong customer, or not Private on Yiji - the
       Administrator is told in-app (owner, 2026-11-02). Read-only. */
    if (job.name === COUPON_MISUSE_CHECK_JOB) {
      await runCouponMisuseCheck({
        directus: deps.directus,
        notificationsQueue: deps.queues[QUEUES.notifications],
        logger: deps.logger,
        readOrders: couponOrdersReader,
        readCoupon: couponReader,
        ...(deps.redis ? { redis: deps.redis as unknown as MisuseRedis } : {}),
      });
      return;
    }
    /* "Has this customer a Yiji account?" for pending coupons, checked ONCE
       and stored, so the approval page never asks Yiji (incident 2026-10-26). */
    /* Queued branch notifications, posted to the branch's SaraPOS outlet. */
    /* Approved marketing coupons, created on Yiji once - off until the
       marketing Yiji account is configured (owner, 2026-11-02). */
    if (job.name === MARKETING_COUPON_SEND_JOB) {
      await runMarketingCouponSend({
        directus: deps.directus,
        config: marketingYijiConfigFromEnv(),
        logger: deps.logger,
        /* A code coupon is General on Yiji: told when approved and created
           (owner, 17 Nov 2026). */
        alertGeneral: async (stage, row) => {
          await alertGeneralCoupon(
            generalAlertDeps(deps),
            { source: 'marketing', id: row.id, stage },
            loadMarketingFacts(deps.directus, row.id),
          );
        },
      });
      return;
    }
    if (job.name === STORE_NOTIFY_SEND_JOB) {
      await runStoreNotifySend({
        directus: deps.directus,
        sarapos: saraposConfig,
        logger: deps.logger,
      });
      return;
    }
    /* A General coupon requested (row created or changed to General): the
       Administrators are told, once per coupon (owner, 17 Nov 2026). */
    if (job.name === GENERAL_COUPON_REQUEST_ALERT_JOB) {
      await runGeneralCouponRequestAlert(generalAlertDeps(deps));
      return;
    }
    if (job.name === COUPON_CUSTOMER_CHECK_JOB) {
      await runCouponCustomerCheck({
        directus: deps.directus,
        connectors: connectorsFor(deps),
        logger: deps.logger,
      });
      return;
    }
    if (job.name === INACTIVITY_SWEEP_NAME) {
      await runInactivitySweep({
        directus: deps.directus,
        automationQueue: deps.queues[QUEUES.automation],
        logger: deps.logger,
        thresholdMinutes: deps.inactivityMinutes ?? 120,
      });
      return;
    }
    const autoDeps: AutomationDeps = {
      directus: deps.directus,
      logger: deps.logger,
      notificationsQueue: deps.queues[QUEUES.notifications],
      automationQueue: deps.queues[QUEUES.automation],
    };
    await processAutomationJob(job as Job<AutomationJob>, autoDeps);
  },
  [QUEUES.imports]: async (job, deps) => {
    if (!deps.imports) {
      deps.logger.warn(
        { jobId: job.id },
        'imports processor invoked without imports deps configured',
      );
      return;
    }
    const importDeps: ImportsDeps = {
      directus: deps.directus,
      directusUrl: deps.imports.directusUrl,
      directusToken: deps.imports.directusToken,
      logger: deps.logger,
    };
    await processImportJob(job as Job<ImportJob>, importDeps);
  },
  [QUEUES.reports]: async (job, deps) => {
    const reportDeps: ReportsDeps = {
      directus: deps.directus,
      mail: deps.mail,
      logger: deps.logger,
    };
    await processReportJob(job as Job<ReportJob>, reportDeps);
  },
  [QUEUES.routing]: async (job, deps) => {
    const routingJob = job.data as RoutingJob;
    await handleRouting(routingJob, {
      // The queue's own Redis connection doubles as the presence reader — the
      // gateway writes the online set to the same instance.
      redis: (deps.queues[QUEUES.routing].opts.connection ?? {}) as never,
      directus: createRoutingRepo(deps.directus),
      schedule: async (next, delayMs) => {
        await deps.queues[QUEUES.routing].add(next.stage, next, {
          delay: delayMs,
          jobId: `route-${next.stage}-${next.conversationId}-${Date.now()}`,
        });
      },
      /*
       * Two notifications, two keyings — and the difference matters.
       *
       * Both go through the existing notifications queue rather than writing a
       * row directly, so they inherit the in-app + email delivery both channels
       * already do.
       *
       * `no_agent` (the supervisor alert) is once per conversation+recipient,
       * so a deterministic job id is exactly right: a ladder that runs twice
       * for the same chat must not alert twice.
       *
       * `assigned` (telling an agent a chat is now theirs) must NOT be keyed
       * that way. BullMQ IGNORES an add whose job id already exists, completed
       * or not, so a deterministic id would deliver the first handover to an
       * agent and silently swallow every later one — including a chat passed
       * back to them an hour later, which would arrive in precisely the
       * silence this notification exists to end. Timestamped instead.
       */
      notify: async ({ recipientId, conversationId, title, body, kind }) => {
        const assigned = kind === 'assigned';
        /* Every hand-over is its own notice (see `assigned` below). */
        const timestamped = assigned || kind === 'moved_away';
        await deps.queues[QUEUES.notifications].add(
          'send',
          {
            recipientId,
            type: 'escalation',
            title,
            body,
            link: `/inbox/${conversationId}`,
            payload: {
              conversationId,
              reason: assigned
                ? 'assigned_to_you'
                : kind === 'moved_away'
                  ? 'moved_away'
                  : 'no_agent_available',
            },
          },
          {
            jobId: timestamped
              ? `route-${kind}-${conversationId}-${recipientId}-${Date.now()}`
              : `route-noagent-${conversationId}-${recipientId}`,
          },
        );
      },
      log: (msg, extra) => deps.logger.info(extra ?? {}, msg),
    });
  },
  [QUEUES.coupons]: async (job, deps) => {
    /* EMA-80: the same queue carries removals, by job NAME. */
    const lock: CouponPushLock | undefined = deps.redis ? couponPushLock(deps.redis) : undefined;
    /*
     * YIJI V2 COUPON / CUSTOMER EVENTS (contract 17 Nov 2026): v2 assigned a
     * pending grant at sign-up (`coupon.granted`) or an account was created
     * (`customer.created`). Writes the CRM row only - no Yiji call.
     */
    /*
     * YIJI V2 COMPENSATION CASES (owner, 18 Nov 2026): compensation.proposed /
     * .decided / .escalated. Writes the case row (no ticket, owner 17 Dec), tells the mapped roles
     * of an escalation, and sends V2's message to the customer's chat. No Yiji call.
     */
    if (job.name === COMPENSATION_RECONCILE_JOB) {
      if (!deps.redis) {
        deps.logger.warn('compensation reconcile: no Redis to keep its window - skipped');
        return;
      }
      await reconcileCompensationCases(compensationReconcileDeps(deps, deps.redis));
      return;
    }
    if (job.name === YIJI2_COMPENSATION_EVENT_JOB) {
      const parsed = Yiji2CompensationEventJob.safeParse(job.data);
      if (!parsed.success) {
        deps.logger.warn({ jobId: job.id }, 'yiji2 compensation event: invalid payload dropped');
        return;
      }
      await processYiji2CompensationEvent(parsed.data, {
        directus: deps.directus,
        logger: deps.logger,
        notificationsQueue: deps.queues[QUEUES.notifications],
        vendorOf: (key) => yiji2VendorOf(deps, key),
        /* Up to three tries (about 14 s) for the gateway to record an
           agent-logged case on the agent's ticket before one is opened. */
        mayWaitForGateway: (job.attemptsMade ?? 0) < 3,
        ...(deps.redis ? { grantStash: compensationGrantStash(deps.redis) } : {}),
        ...(deps.redis && deps.gatewayJobs
          ? { customerMessage: compensationMessageSender(deps, deps.redis, deps.gatewayJobs) }
          : {}),
      });
      return;
    }
    if (job.name === YIJI2_COUPON_EVENT_JOB) {
      const parsed = Yiji2CouponEventJob.safeParse(job.data);
      if (!parsed.success) {
        deps.logger.warn({ jobId: job.id }, 'yiji2 coupon event: invalid payload dropped');
        return;
      }
      await processYiji2CouponEvent(parsed.data, {
        directus: deps.directus,
        logger: deps.logger,
        couponsQueue: deps.queues[QUEUES.coupons],
        ...(lock ? { lock } : {}),
        platformOf: (id) => couponPlatform(deps, id),
      });
      return;
    }
    /*
     * YIJI V2 (owner, 2026-11-16): the removal and the edit processors talk to
     * Yiji v1's admin API through the workers' own v1 client, not through the
     * row's connector. A coupon that belongs to another platform must never
     * reach v1's API, so it is refused here, logged, and left as it is until
     * the v2 removal/edit path is wired (docs/YIJI-V2-TENANT.md, open items).
     */
    if (job.name === COUPON_REMOVE_JOB_NAME || job.name === COUPON_EDIT_JOB_NAME) {
      const id = (job.data as { couponApprovalId?: string })?.couponApprovalId ?? '';
      const platform = await couponPlatform(deps, id);
      if (platform && platform !== 'yiji' && platform !== 'mock') {
        deps.logger.error(
          { id, platform, job: job.name },
          'coupon change for a non-v1 platform - not sent to Yiji v1 (v2 removal/edit not wired)',
        );
        return;
      }
    }
    if (job.name === COUPON_REMOVE_JOB_NAME) {
      /* One change per coupon at a time (owner, 2026-11-12): a removal waits
         for a send or an edit of the same coupon (BullMQ retries). */
      const key = couponLockKey((job.data as CouponRemoveJob).couponApprovalId);
      if (lock && !(await lock.acquire(key, COUPON_EDIT_LOCK_MS))) {
        throw new Error('another change to this coupon is running');
      }
      try {
        /* An edit of this coupon is mid-way (switched off on Yiji): the removal
           waits for it to finish or be recovered (review 2026-11-12). */
        if (await isFrozen(deps, (job.data as CouponRemoveJob).couponApprovalId)) {
          throw new Error('an edit of this coupon is still finishing');
        }
        await processCouponRemoveOrPullBack(job as Job<CouponRemoveJob>, {
          directus: deps.directus,
          logger: deps.logger,
          remover: couponRemover,
          ...(redirectCouponsTo ? { redirectCouponsTo } : {}),
        });
      } finally {
        if (lock) await lock.release(key).catch(() => undefined);
      }
      return;
    }
    /* Edit an approved coupon IN PLACE (owner, 2026-11-11; made safe
       2026-11-12): switched off on Yiji while it changes, read back, then
       back on. See coupon-edit.ts. */
    if (job.name === COUPON_EDIT_JOB_NAME) {
      await processCouponEditJob(job as Job<CouponEditJob>, {
        directus: deps.directus,
        logger: deps.logger,
        remover: couponRemover,
        ...(lock ? { lock } : {}),
        ...(redirectCouponsTo ? { redirectCouponsTo } : {}),
      });
      return;
    }
    /* An edit whose job died for good: put Yiji back to the CRM's terms and
       switch the coupon back on (every 5 minutes). */
    if (job.name === COUPON_EDIT_RECOVER_JOB) {
      await recoverStuckCouponEdits({
        directus: deps.directus,
        logger: deps.logger,
        remover: couponRemover,
        ...(lock ? { lock } : {}),
        ...(redirectCouponsTo ? { redirectCouponsTo } : {}),
      });
      return;
    }
    /* Owner, 2026-10-27: an APPROVED coupon edited = replaced. Same queue, by
       job NAME; reuses the removal's credentials (admin token for
       RemoveUserCoupon) and queues the replacement's push itself. */
    /* The remove-and-reissue REPLACE was removed for good (owner, 2026-11-12:
       Yiji's report would count two coupons): a queued one is dropped. */
    if (job.name === COUPON_REPLACE_JOB_NAME) {
      deps.logger.warn(
        { id: (job.data as { couponApprovalId?: string })?.couponApprovalId },
        'coupon replace job dropped - replacing a coupon was removed',
      );
      return;
    }
    /*
     * The ROW's vendor picks the connector (MV-1) - for the coupon and the
     * signup watch that rides on this job. A row with no vendor is a pre-MV-1
     * row and goes to the legacy Yiji vendor, logged; a vendor with no
     * connector gets nothing and the coupon stays `approved`. See
     * `resolveCouponConnector`.
     */
    const couponApprovalId = (job.data as CouponPushJob).couponApprovalId;
    const connector = await resolveCouponConnector({
      connectors: connectorsFor(deps),
      couponApprovalId,
      vendor: await readCouponVendor(deps.directus, couponApprovalId, deps.logger),
      logger: deps.logger,
    });
    if (!connector) return;
    /* Yiji, or the mock (answers Yiji's shapes in memory, MV-6). */
    const yiji = asCouponPushConnector(connector);
    /* The coupon reader and the group-order reader are v1's admin API, built
       from the workers' v1 env: only a v1 (or mock) job may use them. A v2
       coupon id or order number read on v1 is a stranger's row. */
    const v1Readers = yiji.platform !== 'yiji2';
    await processCouponPushJob(job as Job<CouponPushJob>, {
      directus: deps.directus,
      logger: deps.logger,
      /* v2's tenant id is not '1': the platform picks the endpoint. */
      platform: yiji.platform,
      /*
       * Signed in as the service account, with the SAME credential the
       * status-history integration already uses against this host — the coupon
       * endpoint lives on the Yiji admin API too.
       *
       * Not a bearer token in an env file. That is a secret with no expiry, no
       * rotation and no owner, copied between machines every time the stack is
       * deployed; this signs in, holds the token in memory, and re-signs when
       * it expires. `null` when the credential is absent, which leaves the
       * request `approved` rather than pretending it was delivered.
       */
      postCoupon: (couponDeliveryEnabled ? yiji.adminPost : null) ?? undefined,
      readOrder: yiji.readCouponOrderContext ?? undefined,
      /* Group orders (owner, 2026-11-11): read only when coupons are delivered. */
      readOrderGroup: (couponDeliveryEnabled && v1Readers ? orderGroupReader : null) ?? undefined,
      /* One push per coupon at a time (2026-11-11): two at once gave one
         coupon two grants on staging. Per environment - Redis is shared. */
      ...(lock ? { lock } : {}),
      /* Only consulted for a coupon with NO order, and gated on the same
         delivery switch as the poster: a deployment with coupon delivery off
         must not start resolving customers either. */
      findCustomer: (couponDeliveryEnabled ? yiji.findCustomerIdByPhone : null) ?? undefined,
      findUserCoupon: (couponDeliveryEnabled ? yiji.findCustomerCoupon : null) ?? undefined,
      /* The Private check on every new coupon (owner, 2026-11-02). The reader
         is v1's admin API: handed ONLY to a v1 job (a v2 coupon id read on v1
         would park the coupon on a stranger's coupon type). */
      readCoupon: (couponDeliveryEnabled && v1Readers ? couponReader : null) ?? undefined,
      alertNotPrivate: async (code, detail) => {
        await alertAdministrators(
          {
            directus: deps.directus,
            notificationsQueue: deps.queues[QUEUES.notifications],
            logger: deps.logger,
          },
          {
            title: 'Coupon blocked: not Private on Yiji',
            body: `${code}: ${detail}`,
            codes: [code],
            stamp: `blocked-${code}`,
          },
        );
      },
      /* Every General coupon, approved and created on Yiji (owner, 17 Nov 2026). */
      alertGeneralCoupon: async (stage, couponApprovalId) => {
        await alertGeneralCoupon(
          generalAlertDeps(deps),
          { source: 'compensation', id: couponApprovalId, stage },
          loadCompensationFacts(deps.directus, couponApprovalId),
        );
      },
      // Yiji's API is multi-tenant and routes on this header. Defaulted to the
      // tenant the captured request used rather than left blank: a missing
      // tenant is a refusal Yiji reports as a 200, which is the hardest kind
      // of failure to read.
      yijiTenantId: yiji.settings.tenantId ?? '1',
      // Staging only; refused outright in production — see above.
      ...(redirectCouponsTo ? { redirectCouponsTo } : {}),
    });
  },
  [QUEUES.customerPush]: async (job, deps) => {
    /*
     * The CONVERSATION's vendor picks the connector. A job queued before the
     * gateway stamped it (or a conversation with no vendor) is the legacy
     * vendor's. LEGACY: the gateway stamps the vendor on every job since MV-2,
     * so this fallback serves only older jobs and vendor-less conversations -
     * remove it together with `defaultVendorForLegacyRecords`.
     *
     * An unknown vendor is NOT retried and NOT sent through Yiji: retrying
     * cannot make the vendor known, and another vendor's customer must never
     * be pushed through this one's credential.
     */
    const pushJob = job as Job<CustomerPushJob>;
    const connectors = connectorsFor(deps);
    let yiji: ReturnType<typeof asCouponPushConnector>;
    try {
      yiji = asCouponPushConnector(
        await connectors.connectorFor(
          pushJob.data.vendorId ?? (await connectors.defaultVendorForLegacyRecords()),
        ),
      );
    } catch (err) {
      if (!isUnknownVendor(err)) throw err;
      deps.logger.error(
        { jobId: job.id, vendorId: pushJob.data.vendorId, reason: err.reason },
        'customer push for a vendor with no connector - not sent',
      );
      return;
    }
    const push = yiji.settings.push ?? {};
    await processCustomerPushJob(pushJob, {
      logger: deps.logger,
      // Blank disables delivery and logs the payload — the concrete thing to
      // hand the mobile developer when agreeing the contract.
      yijiNotifyUrl: push.notifyUrl ?? '',
      /* The `prop1` action the app matches on to open CRM chat. Defaults to
         the agreed `crm.openchat`; an env var so a change on their side costs
         a config edit, not a release. */
      ...(push.openChatAction?.trim() ? { openChatAction: push.openChatAction.trim() } : {}),
      // Staging only; refused outright against production Directus.
      ...(redirectPushTo ? { redirectPushTo } : {}),
      yijiApiKey: push.apiKey ?? '',
      // Which of Yiji's notification templates means "a support agent replied".
      // Unset until they name it; see the note on CustomerPushDeps.
      yijiNotifyTopic: push.notifyTopic ? Number(push.notifyTopic) : null,
      // Yiji's tenant. 1 for Yiji; configurable so a second platform is a
      // setting rather than an edit.
      yijiTenantId: yiji.settings.tenantId ? Number(yiji.settings.tenantId) : 1,
      // Yiji resolves the Firebase credential from the brand, so it is required.
      yijiBrandId: yiji.settings.brandId ? Number(yiji.settings.brandId) : 1,
      /* The brand of the customer's LATEST ORDER picks the credential; the
         default above is only for a customer with no order history. */
      latestBrandName: yiji.latestOrderBrandName
        ? (_vendorId, externalCustomerId) => yiji.latestOrderBrandName!(externalCustomerId)
        : undefined,
      yijiVendorId: yiji.vendor.platformVendorId,
      // The notification's heading. The agent's words are the body, so this
      // names who is speaking rather than repeating the message.
      yijiNotifyTitle: push.notifyTitle || 'Yiji Support',
      /* Where the tap lands: the CRM chat, opened from inside the Yiji app.
         Falls back to the production chat host so a missing setting does not
         send a notification nobody can act on. */
      crmChatUrl: process.env.CRM_CHAT_URL || 'https://crm.anan.sa',
      /* The direct path (a non-CRM notify URL) is a Yiji call too: recorded. */
      fetchImpl: fetchWithYijiUsage(onYijiUsage),
      /* Signed in as the service, the same way the coupon push is — no pasted
         bearer token to rotate, and nothing goes silent when one lapses. */
      postNotification: yiji.adminPost ?? undefined,
      /*
       * Records "this handset cannot be rung" where an AGENT can see it.
       *
       * Yiji's refusal is a fact about the customer, and the person who needs
       * it is the agent waiting for a reply — so it goes on the conversation,
       * not only into CloudWatch. Cleared on a later success, because the
       * condition is not permanent for the person, only for the attempt.
       */
      markUnreachable: async (conversationId, reason) => {
        await createConversationRepo(deps.directus).patchConversation(conversationId, {
          push_unreachable_at: reason ? new Date().toISOString() : null,
          push_unreachable_reason: reason,
        });
      },
    });
  },
  /*
   * THE LIVE LATE-ORDERS POLL (owner, 2026-10-12): one Yiji call a minute per
   * watched vendor, stored for the gateway and pushed to the screens. See
   * late-orders-poll.ts. Without Redis there is nothing to store it in, and
   * the gateway keeps asking Yiji itself, exactly as before.
   */
  [QUEUES.lateOrders]: async (job, deps) => {
    if (!deps.redis) return;
    /* ONE ORDER EVENT from the platform (owner, 2026-11-15): update the live
       table and rebuild the board. The poll job keeps its name. */
    if (job.name === LATE_ORDERS_EVENT_JOB) {
      const parsed = LateOrdersEventJob.safeParse(job.data);
      if (!parsed.success) {
        deps.logger.warn({ jobId: job.id }, 'late-orders event: invalid payload dropped');
        return;
      }
      await applyLateOrdersEvent(
        { redis: deps.redis, logger: deps.logger, notify: deps.onLateOrdersChanged },
        parsed.data,
      );
      return;
    }
    await runLateOrdersPoll({
      redis: deps.redis,
      connectors: connectorsFor(deps),
      logger: deps.logger,
      notify: deps.onLateOrdersChanged,
      intervalMs: deps.lateOrdersPollMs ?? DEFAULT_LATE_ORDERS_POLL_MS,
    });
  },
};

export { scheduleReconcile } from './sla.js';
export { scheduleLateOrdersPoll, DEFAULT_LATE_ORDERS_POLL_MS } from './late-orders-poll.js';
export {
  scheduleCompensationReconcile,
  DEFAULT_COMPENSATION_RECONCILE_MS,
} from './compensation-reconcile.js';
export { scheduleInactivitySweep } from './automation.js';
export { scheduleYijiVolumeAlert, DEFAULT_YIJI_VOLUME_ALERT_MS } from './yiji-volume-alert.js';
export {
  scheduleCouponMisuseCheck,
  DEFAULT_COUPON_MISUSE_CHECK_MS,
} from './coupon-misuse-check.js';
export {
  scheduleCouponCustomerCheck,
  DEFAULT_COUPON_CUSTOMER_CHECK_MS,
} from './coupon-customer-check.js';
export {
  scheduleGeneralCouponRequestAlert,
  DEFAULT_GENERAL_COUPON_REQUEST_ALERT_MS,
} from './general-coupon-alert.js';
export { scheduleStoreNotifySend, DEFAULT_STORE_NOTIFY_SEND_MS } from './store-notify-send.js';
export {
  scheduleYijiUsageRetention,
  yijiUsageWriter,
  DEFAULT_YIJI_USAGE_RETENTION_MS,
} from './yiji-usage.js';
export { syncScheduledReports } from './reports.js';
export { scheduleCouponEditRecovery } from './coupon-edit.js';
