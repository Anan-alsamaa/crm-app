/**
 * socket-gateway entrypoint (US2).
 *
 * Stateless Socket.IO server. When REDIS_ENABLED, uses the Redis adapter for
 * cross-instance fanout (horizontal scaling, SC-010) + BullMQ side-effect jobs.
 * When disabled, runs a single in-memory instance so it works locally without
 * Redis. Fastify serves /health + /ready + /metrics; pino logging; graceful
 * shutdown.
 */
import './telemetry.js'; // MUST be first: starts OTel before http/ioredis load.
import { createServer } from 'node:http';
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import type { Redis, Cluster } from 'ioredis';
import { createRedis, envKey } from '@yiji/shared-config/redis';
import { Server as SocketServer } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import pino from 'pino';
import {
  YIJI2_VENDOR_KEY,
  CouponPushJob,
  CouponRemoveJob,
  CouponEditJob,
  ImportJob,
  normalizePhone,
  phoneCustomerId,
  PublishedBuild,
  rooms,
  SOCKET_EVENTS,
  ReportJob,
  WALK_IN_CODE_ALPHABET,
  WALK_IN_CODE_LENGTH,
  WalkInCodeRequest,
  WalkInLinkRequest,
  AgentInitiateRequest,
  isDialablePhone,
  WalkInSessionRequest,
  createEnvConnectorRegistry,
  createEnvVendorSecrets,
  createYijiUsageRecorder,
  errorText,
  installYijiOutboundGuard,
  yijiBackupTokenFromEnv,
  type YijiGuardRedis,
} from '@yiji/shared-types';
import { loadConfig } from './config.js';
import { GatewayDirectus } from './directus.js';
import { createVendorVerifier, DEFAULT_VENDOR_ID } from './auth/customer-jwt.js';
import { createVendorJwtSecrets, registerVendorWebhooks } from './vendor-auth.js';
import { createYijiInboundService, registerYijiInboundApi } from './yiji-inbound.js';
import { YijiInboundDirectus, yijiInboundToken } from './yiji-inbound-directus.js';
import { createServiceClient } from '@yiji/shared-config';
import jwt from 'jsonwebtoken';
import { randomBytes } from 'node:crypto';
import { createTokenBucket } from './rate-limit.js';
import { AuthUnavailableError, validateAgentToken, tokenHasAdminAccess } from './auth/agent-jwt.js';
import {
  parseReleaseTargets,
  readParkedBuild,
  releasePortal,
  releaseSurfaceName,
  taskRoleCredentials,
} from './releases.js';
import { createProducer } from './queue.js';
import { createPresenceStore, PRESENCE_TTL_MS } from './presence-store.js';
import { idleCloseEnabled, runIdleCloseSweep, withSweepLock } from './idle-close.js';
import { installRejectionGuard } from './process-guards.js';
import { registerLateOrdersPushRoute, LATE_ORDERS_PUSH_ROOM } from './late-orders-push.js';
import { registerCompensationMessageRoute } from './compensation-message.js';
import {
  registerConnection,
  getAgentPresenceSnapshot,
  hasAgentSocketElsewhere,
  resolveCustomerClaims,
} from './connection.js';
import { Registry } from './metrics.js';
import { parseAttachmentPolicy, sanitizeFilename } from './attachments.js';
import { notifyAssignment } from './assignment-notify.js';
import { PerformanceQuery, readPerformanceDataset } from './performance-report.js';

/**
 * A link code: ten characters of Crockford base32, from a CSPRNG.
 *
 * `Math.random` is not acceptable here. Opening one of these links opens a chat
 * AS that customer, so a predictable generator is the same enumeration hole a
 * `?phone=` would have been — just harder to notice.
 *
 * Rejection sampling rather than `% 32`: the alphabet is exactly 32 characters
 * so a byte modulo 32 is uniform, but writing it that way invites the next
 * person to change the alphabet length and quietly introduce bias.
 */
function walkInCode(): string {
  const bytes = randomBytes(WALK_IN_CODE_LENGTH * 2);
  let out = '';
  for (const b of bytes) {
    if (out.length === WALK_IN_CODE_LENGTH) break;
    if (b >= 256 - (256 % WALK_IN_CODE_ALPHABET.length)) continue;
    out += WALK_IN_CODE_ALPHABET[b % WALK_IN_CODE_ALPHABET.length];
  }
  return out.padEnd(WALK_IN_CODE_LENGTH, WALK_IN_CODE_ALPHABET[0]);
}

/** Reachability ping to Directus /server/health with a hard timeout. */
async function pingDirectus(url: string, timeoutMs = 2000): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${url}/server/health`, { signal: ctrl.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Standard hardening headers for the (internal) health/metrics endpoints. */
function applySecurityHeaders(app: FastifyInstance): void {
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');
    reply.removeHeader('X-Powered-By');
    return payload;
  });
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = pino({ level: config.LOG_LEVEL, name: 'socket-gateway' });
  // A forgotten .catch() must not kill chat (owner, 2026-10-20) - see process-guards.
  installRejectionGuard(logger);

  const httpServer = createServer();
  // A CORS value may be '*' or a comma-separated allow-list. Socket.IO + our
  // /jobs handler treat a bare string as a single literal origin, so split a
  // list into an array — otherwise every browser Origin is rejected.
  const parseCors = (v: string): '*' | string[] =>
    v.trim() === '*'
      ? '*'
      : v
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean);
  // Two surfaces, two policies: the customer widget socket is embedded on
  // arbitrary vendor sites (defaults to '*', gated by the signed JWT), while the
  // admin/AI REST (e.g. POST /jobs/*) stays pinned to CORS_ORIGIN.
  const corsOrigin = parseCors(config.CORS_ORIGIN);
  const widgetCorsOrigin = parseCors(config.WIDGET_CORS_ORIGIN);
  // `transports` is EXPLICIT because the default (polling, then upgrade) is unsafe
  // behind a load balancer running more than one task: the long-polling handshake
  // spans several HTTP requests, and without sticky sessions each one can land on
  // a different instance, which answers "Session ID unknown". The symptom only
  // appears at 2+ tasks, so it passes every single-instance test.
  //
  // Default keeps the polling fallback (the customer widget is embedded on
  // arbitrary vendor storefronts, some behind WebSocket-blocking proxies) and
  // REQUIRES stickiness on the ALB target group. Set SOCKET_TRANSPORTS=websocket
  // to drop the fallback and remove the stickiness requirement entirely.
  const io = new SocketServer(httpServer, {
    /*
     * CREDENTIALS, OR STICKINESS CANNOT WORK.
     *
     * The polling transport keeps a session on ONE instance, and the ALB keeps
     * the client there with an `AWSALB` cookie. A browser only stores and
     * returns that cookie on a cross-origin request when the response says
     * `access-control-allow-credentials: true` AND names a concrete origin —
     * a `*` wildcard makes it refuse both.
     *
     * The gateway was answering `access-control-allow-origin: *` with no
     * credentials header, so the cookie was dropped on the floor, every poll
     * after the handshake was balanced afresh, and the instance that did not
     * hold the session answered HTTP 400 "Session ID unknown". With two tasks
     * that is a coin toss per request: the widget showed "Reconnecting…" and a
     * red error over and over before it happened to land right (owner,
     * 2026-09-16, and reproduced in a real browser against production).
     *
     * `origin: true` reflects the caller's own origin instead of `*`, which is
     * what makes the credentialed request legal. It does NOT widen who may
     * connect: the widget is embedded on arbitrary vendor storefronts, so the
     * deployed policy is already `*`, and the token is what authorises a
     * session — not the origin it came from. Where `WIDGET_CORS_ORIGIN` names
     * a list, that list is still enforced exactly as before.
     */
    cors: {
      origin: widgetCorsOrigin === '*' ? true : widgetCorsOrigin,
      credentials: true,
    },
    transports: config.SOCKET_TRANSPORTS,
    /*
     * THE ATTACHMENT LIMIT WE ADVERTISE MUST BE THE ONE THE SOCKET ALLOWS.
     *
     * Socket.IO defaults `maxHttpBufferSize` to 1 MB, while
     * ATTACHMENT_MAX_BYTES is 10 MB. Anything between the two was killed at the
     * ENGINE level: the connection is torn down before the handler runs, so no
     * ack is ever sent, no validation error is produced, and the widget waits
     * out its 20-second timeout and shows nothing. Essentially every phone
     * photo lands in that gap — which is what "the file just doesn't attach"
     * turned out to be.
     *
     * Headroom on top of the file itself: the frame carries the filename and
     * mimetype too, and over the polling transport the payload is base64, which
     * inflates it by about a third.
     */
    maxHttpBufferSize: Math.ceil(config.ATTACHMENT_MAX_BYTES * 1.4) + 65536,
  });

  // Say the operational requirement OUT LOUD at boot. Missing stickiness cannot
  // be detected from inside the process — the failure appears only at 2+ tasks,
  // as clients that connect then immediately disconnect — so the one thing this
  // process CAN do is state the dependency where an operator will see it.
  if (config.SOCKET_TRANSPORTS.includes('polling')) {
    logger.warn(
      { transports: config.SOCKET_TRANSPORTS },
      'polling transport enabled: the load balancer target group MUST have ' +
        'stickiness turned on, or handshakes break once more than one task runs. ' +
        'Set SOCKET_TRANSPORTS=websocket to remove that requirement.',
    );
  } else {
    logger.info({ transports: config.SOCKET_TRANSPORTS }, 'websocket-only: no stickiness required');
  }

  // --- Metrics ---
  const metrics = new Registry();
  metrics.collectDefaultMetrics('socket-gateway');
  const connectionsTotal = metrics.counter(
    'socket_connections_total',
    'Total Socket.IO connections accepted since start.',
  );
  const activeConnections = metrics.gauge(
    'socket_active_connections',
    'Currently connected Socket.IO clients on this instance.',
  );
  activeConnections.onCollect(() => activeConnections.set(io.engine.clientsCount ?? 0));
  io.on('connection', () => connectionsTotal.inc());

  let pubClient: Redis | Cluster | undefined;
  let subClient: Redis | Cluster | undefined;
  if (config.REDIS_ENABLED) {
    // maxRetriesPerRequest=null + retry strategy: survive Redis hiccups (e.g.
    // WSL restart) instead of throwing MaxRetriesPerRequestError and exiting.
    const redisOpts = {
      lazyConnect: true,
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
      retryStrategy: (attempts: number) => Math.min(attempts * 200, 5000),
    } as const;
    // createRedis(), NOT `new Redis()`: on a cluster-mode ElastiCache the
    // `clustercfg.` endpoint answers with MOVED redirects that a standalone
    // client cannot follow, so the adapter's pub/sub silently stops working and
    // agents on different instances stop seeing each other's messages. This is
    // the same fix already applied to the BullMQ producer in queue.ts.
    //
    // Two independent clients rather than `.duplicate()` — a Cluster's duplicate
    // does not carry the dnsLookup override the factory installs for
    // ElastiCache's private node addresses.
    pubClient = createRedis(config.REDIS_URL, redisOpts);
    subClient = createRedis(config.REDIS_URL, redisOpts);
    pubClient.on('error', (err) => logger.warn({ err: err.message }, 'redis pub error (retrying)'));
    subClient.on('error', (err) => logger.warn({ err: err.message }, 'redis sub error (retrying)'));
    /* Standalone ioredis is LAZY and must be told to connect; a Cluster
     * connects eagerly in its constructor and THROWS "Redis is already
     * connecting/connected" if you call connect() as well.
     *
     * `createRedis` returns whichever the URL implies, so this branch is the
     * difference between local dev (standalone, needs the call) and
     * ElastiCache in cluster mode (already connecting, must not be called).
     * Without it the gateway dies at boot on AWS only — the failure cannot
     * reproduce locally, which is what makes it expensive to find. Waiting on
     * 'ready' keeps the original guarantee that the adapter is not installed
     * before both clients can actually carry traffic. */
    const ready = (c: NonNullable<typeof pubClient>) =>
      c.status === 'ready'
        ? Promise.resolve()
        : c.status === 'connecting' || c.status === 'connect' || c.status === 'reconnecting'
          ? new Promise<void>((res, rej) => {
              c.once('ready', () => res());
              c.once('error', rej);
            })
          : c.connect();
    await Promise.all([ready(pubClient!), ready(subClient!)]);
    io.adapter(createAdapter(pubClient, subClient));
    logger.info('Redis adapter enabled (multi-instance, auto-reconnect)');
  } else {
    logger.warn('REDIS_ENABLED=false — single in-memory instance, side-effects skipped');
  }

  const directus = new GatewayDirectus(config.DIRECTUS_INTERNAL_URL, config.SVC_GATEWAY_TOKEN);
  /*
   * PER-VENDOR SECRETS (MV-3). Read from service configuration by the naming
   * convention in docs/VENDOR-SECRETS.md: the Yiji vendor keeps YIJI_JWT_SECRET
   * / YIJI_WEBHOOK_SECRET (the validated config values, so nothing about Yiji
   * changes); any other vendor needs VENDOR_<KEY>_JWT_SECRET /
   * VENDOR_<KEY>_WEBHOOK_SECRET or it is refused — never given Yiji's.
   */
  const vendorSecrets = createEnvVendorSecrets({
    ...process.env,
    YIJI_JWT_SECRET: config.YIJI_JWT_SECRET,
    YIJI_WEBHOOK_SECRET: config.YIJI_WEBHOOK_SECRET,
  });
  const vendorJwtSecret = createVendorJwtSecrets({
    secrets: vendorSecrets,
    defaultVendorId: DEFAULT_VENDOR_ID,
    lookupKey: (id) => directus.vendorKeyById(id),
  });
  /* A customer token is verified with the secret of the vendor it CLAIMS. A
     token with no vendor claim (the legacy Yiji app) is the default vendor. */
  const verifier = createVendorVerifier(vendorJwtSecret);
  const producer = createProducer(
    { redisEnabled: config.REDIS_ENABLED, redisUrl: config.REDIS_URL },
    logger,
  );

  // Shared presence for auto-assignment. Reuses the adapter's pub client rather
  // than opening a third connection — it is a plain key/sorted-set writer, and
  // the pub client is not blocked on a subscription the way the sub client is.
  const presenceStore = pubClient ? createPresenceStore(pubClient) : undefined;

  /*
   * HEARTBEAT EVERY CONNECTED AGENT, so "online" cannot go stale in either
   * direction.
   *
   * The shared registry is a sorted set scored by last activity, and the only
   * thing that used to move the score was an agent SENDING a message. That left
   * the count unable to be swept safely, and an unswept count counts ghosts: a
   * task killed or replaced during a deploy never removes its agents, so
   * staging reported 3 agents online while the gateway itself held none, and
   * customers were told help was available when nobody was there.
   *
   * Refreshing from the sockets we actually hold redefines the score as "still
   * connected". `onlineCount` can then sweep, which is what makes a ghost
   * expire on its own — and a quiet agent who is genuinely signed in keeps
   * their entry without having to type.
   *
   * Half the TTL, so an entry is refreshed twice before it could ever expire
   * and one missed tick is harmless. Unref'd: a timer must not hold the process
   * open during shutdown.
   */
  const presenceHeartbeat = presenceStore
    ? setInterval(
        () => {
          const ids = getAgentPresenceSnapshot().agents.map((a) => a.userId);
          void presenceStore.heartbeatAll(ids).catch((err: unknown) => {
            logger.warn({ err }, 'presence heartbeat failed');
          });
        },
        Math.floor(PRESENCE_TTL_MS / 2),
      )
    : undefined;
  presenceHeartbeat?.unref();

  /*
   * CLOSE CHATS THE CUSTOMER HAS GONE QUIET ON (owner, 2026-09-30).
   *
   * Five configurable minutes of idleness where the last message was the
   * AGENT'S. A chat whose last message is the customer's is never closed here —
   * that one is waiting on us.
   *
   * IN THE GATEWAY, not the workers: only this process can write the goodbye AND
   * push it to a widget that is still open. A worker could write the row and
   * leave the customer looking at a chat that had silently ended.
   *
   * Unref'd, like the heartbeat above: a timer must not hold the process open
   * during shutdown. Guarded by a short Redis lock because this runs 2 tasks in
   * production and a double sweep means a double goodbye.
   */
  const IDLE_SWEEP_MS = Number(process.env.IDLE_CLOSE_SWEEP_MS ?? 60_000);
  /*
   * OFF (owner, 2026-10-16): "we want to revert this feature and the inbox
   * chat closes only when the agent closes the chat." The sweep and its rules
   * stay in the code so it can come back without a rewrite: set
   * CHAT_IDLE_CLOSE=on on the gateway's task definition to re-enable it.
   */
  const idleCloseOn = idleCloseEnabled();
  if (!idleCloseOn)
    logger.info('idle-close sweep OFF - chats close only when an agent closes them');
  const idleSweep = setInterval(() => {
    if (!idleCloseOn) return;
    void withSweepLock(pubClient, IDLE_SWEEP_MS + 5_000, async () => {
      await runIdleCloseSweep({
        directus,
        broadcast: (conversationId, message) => {
          io.to(rooms.conversation(conversationId)).emit(SOCKET_EVENTS.messageNew, {
            id: message.id,
            conversationId,
            senderType: 'system',
            content: message.content,
            attachments: [],
            createdAt: message.createdAt,
          });
          /* The inbox too, or an agent's list still shows it open. */
          io.to(rooms.agentsAll()).emit(SOCKET_EVENTS.inboxActivity, { conversationId });
        },
        logger,
      });
    }).catch((err: unknown) => logger.warn({ err }, 'idle-close sweep failed'));
  }, IDLE_SWEEP_MS);
  idleSweep.unref();
  if (idleCloseOn) logger.info({ sweepMs: IDLE_SWEEP_MS }, 'idle-close sweep scheduled');

  /*
   * ONE Yiji user reader, shared by both ways into a chat.
   *
   * The socket path uses it to resolve an app-issued session token; the
   * `/walk-in/session` endpoint now uses the same reader for the same purpose,
   * so an in-app customer is identified identically however they arrive. It
   * was constructed inline inside `registerConnection` before, which put it out
   * of reach of the HTTP route defined further down.
   *
   * Null unless the Yiji service credential is configured, in which case a
   * token issued by the Yiji app resolves to a real customer instead of being
   * refused.
   */
  /*
   * Commerce connectors (MV-2). Today ONE Yiji vendor — `DEFAULT_VENDOR_ID`,
   * the vendor every session is resolved against — built from the same env as
   * before (no order-API token, exactly as the readers were built). Any other
   * vendor id resolves to `UnknownVendorError`, never to Yiji.
   */
  /*
   * EVERY YIJI CALL, RECORDED (`yiji_api_usage`, owner 2026-10-21): buffered
   * and written in batches, best-effort - a Directus hiccup loses rows, never
   * a customer's session. The backup token is the owner's: used only for a
   * call the CRM's own Yiji account was refused.
   */
  const yijiUsage = createYijiUsageRecorder({
    service: 'socket-gateway',
    write: (rows) => directus.logYijiUsage(rows),
    onError: (err, droppedRows) =>
      logger.warn({ err: errorText(err), droppedRows }, 'yiji usage rows not recorded'),
  });
  /* The outbound Yiji guard (incident 2026-10-26): the budget and breaker
     every service shares - see shared-types/yiji-guard.ts. Without Redis the
     budget is this process's own. */
  installYijiOutboundGuard({
    service: 'socket-gateway',
    redis: (pubClient ?? null) as unknown as YijiGuardRedis | null,
    env: process.env,
    log: logger,
    onUsage: yijiUsage.record,
  });
  const yijiBackupToken = yijiBackupTokenFromEnv(process.env);
  const connectors = createEnvConnectorRegistry({
    vendorId: DEFAULT_VENDOR_ID,
    yiji: {
      client: {
        apiUrl: config.YIJI_API_URL,
        adminApiUrl: config.YIJI_ADMIN_API_URL,
        adminEmail: config.YIJI_ADMIN_EMAIL,
        adminPassword: config.YIJI_ADMIN_PASSWORD,
        ...(yijiBackupToken ? { backupToken: yijiBackupToken } : {}),
        onUsage: yijiUsage.record,
      },
    },
  });
  /* An app-issued session token is the Yiji app's own, so the vendor it
     belongs to is the one its claims are stamped with: DEFAULT_VENDOR_ID. */
  const yijiUsers = (await connectors.connectorFor(DEFAULT_VENDOR_ID)).getCustomerProfile;

  /*
   * ONE POLICY OBJECT, shared by both upload paths.
   *
   * The socket handler (`attachment:upload`) and the HTTP endpoint
   * (`POST /chat/attachment`) must enforce the SAME limits — a customer whose
   * webview falls back to one path must not get a different answer about the
   * same photo. Built once here rather than inline, so there is only one list
   * and it cannot drift.
   */
  const attachmentPolicy = parseAttachmentPolicy(
    config.ATTACHMENT_MAX_BYTES,
    config.ATTACHMENT_ALLOWED_MIME,
  );

  registerConnection({
    io,
    directus,
    directusUrl: config.DIRECTUS_INTERNAL_URL,
    verifier,
    presenceStore,
    producer,
    logger,
    attachmentPolicy,
    /* Null unless the Yiji service credential is configured, in which case a
       token issued by the Yiji app resolves to a real customer instead of
       being refused. */
    yijiUsers,
    /* The customer's most recent order id, prefilled into the WhatsApp
       fallback so an offline handover starts with the order already named.
       Asked of the SESSION's vendor's connector; null without YIJI_API_URL,
       in which case the link simply carries no order line. */
    latestOrderLookup: async (vendorKey, externalCustomerId) => {
      const latest = (await connectors.connectorFor(vendorKey)).latestOrderId;
      return latest ? latest(externalCustomerId) : null;
    },
    rateLimit: {
      capacity: config.MSG_RATE_CAPACITY,
      refillPerSec: config.MSG_RATE_REFILL_PER_SEC,
    },
  });

  const app = Fastify({
    loggerInstance: logger as unknown as FastifyBaseLogger,
    // See TRUST_PROXY_CIDRS: without it the walk-in rate limit sees the load
    // balancer address for everybody. Empty means trust nothing, which Fastify
    // spells `false` rather than an empty list.
    trustProxy: config.TRUST_PROXY_CIDRS
      ? config.TRUST_PROXY_CIDRS.split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : false,
  });
  applySecurityHeaders(app);

  // CORS for the admin-triggered enqueue endpoints (POST /jobs/* from the admin
  // portal running in a browser). Every other endpoint here is internal or
  // server-to-server, so CORS stays scoped to /jobs/*. The allow-list is the
  // same CORS_ORIGIN the Socket.IO server uses.
  const allowCorsOrigin = (originHeader: string | string[] | undefined): string | null => {
    const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
    if (corsOrigin === '*') return '*';
    return origin && corsOrigin.includes(origin) ? origin : null;
  };
  /*
   * The walk-in endpoint is called from the customer-facing QR page, which
   * lives on the WIDGET's origin — so it is allow-listed against
   * WIDGET_CORS_ORIGIN, the same list the widget's socket connection uses, and
   * NOT against CORS_ORIGIN, which names the staff portals.
   */
  const allowWidgetOrigin = (originHeader: string | string[] | undefined): string | null => {
    const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
    if (widgetCorsOrigin === '*') return '*';
    return origin && widgetCorsOrigin.includes(origin) ? origin : null;
  };
  /* The customer-facing session endpoint answers on both prefixes — `/chat/*`
     is the name integrators are given, `/walk-in/*` is what the app already
     calls — so CORS must cover both or the new path is blocked in a browser
     while working perfectly from curl. */
  const isWidgetPath = (url: string) => url.startsWith('/walk-in/') || url.startsWith('/chat/');
  /** Request headers a browser may send to the widget's `/chat/*` and
      `/walk-in/*` routes. Must cover every header the widget's own `fetch`
      calls set — `widget-cors-matches-widget.test.ts` enforces that. */
  const WIDGET_CORS_ALLOW_HEADERS = 'content-type, authorization';
  /*
   * A STAFF ENDPOINT THAT HAPPENS TO LIVE UNDER `/chat/`.
   *
   * `/chat/agent-initiate` is here only because that is what the ALB routes to
   * this service — a path outside `/chat/*` would be answered by Directus with
   * "Route doesn't exist". But unlike every other `/chat/` route it is called by
   * the AGENT PORTAL with a Directus bearer token, not by the customer widget.
   *
   * Two consequences, and both were wrong until 2026-10-04:
   *
   *  - the allowed REQUEST HEADERS must include `authorization`. The widget's
   *    endpoints are unauthenticated, so the block below allows `content-type`
   *    alone; a browser asked to send `authorization` is refused at the
   *    PREFLIGHT and reports "Failed to fetch" with no response at all. curl
   *    ignores CORS entirely, which is why every command-line test of this
   *    endpoint passed while the button did not work.
   *  - the allowed ORIGIN is the STAFF portal's, not the widget's.
   *
   * Matched by exact path rather than a prefix: this is the one staff route in
   * the namespace, and a prefix would quietly widen the next widget endpoint
   * somebody adds beside it.
   */
  const isStaffChatPath = (url: string) => url.split('?')[0] === '/chat/agent-initiate';
  app.addHook('onRequest', async (req, reply) => {
    if (!isStaffChatPath(req.url)) return;
    const allow = allowCorsOrigin(req.headers.origin);
    if (allow) {
      reply.header('Access-Control-Allow-Origin', allow);
      reply.header('Vary', 'Origin');
      reply.header('Access-Control-Allow-Methods', 'POST, OPTIONS');
      reply.header('Access-Control-Allow-Headers', 'content-type, authorization');
      reply.header('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') return reply.code(204).send();
  });
  app.addHook('onRequest', async (req, reply) => {
    /* The staff route above has already answered for itself — falling through
       would overwrite its headers with the widget's narrower set. */
    if (!isWidgetPath(req.url) || isStaffChatPath(req.url)) return;
    const allow = allowWidgetOrigin(req.headers.origin);
    if (allow) {
      reply.header('Access-Control-Allow-Origin', allow);
      reply.header('Vary', 'Origin');
      reply.header('Access-Control-Allow-Methods', 'POST, OPTIONS');
      /*
       * `authorization` IS REQUIRED HERE — the photo upload sends it.
       *
       * `POST /chat/attachment` (2026-10-01) carries the customer's widget
       * token as `Authorization: Bearer …`. This block allowed `content-type`
       * ALONE, so every browser refused the upload at the PREFLIGHT and the
       * POST was never sent: production logged only OPTIONS for every attempt
       * (7 in 24 h, 2026-10-05). The upload then fell back to the socket path,
       * which inside the Yiji app (polling, two tasks, no usable stickiness
       * cookie) succeeds about half the time — "customers cannot send a photo",
       * reported twice.
       *
       * It hid because every check of the endpoint was made from the command
       * line, and curl ignores CORS entirely. Kept from recurring three ways:
       * `widget-cors-matches-widget.test.ts` derives the headers the widget
       * actually sends and fails the build if this list lacks one; the deploy's
       * smoke job runs a real browser-style preflight against the live API; and
       * this comment.
       *
       * Allowing the header grants nothing — the endpoint still verifies the
       * token itself; CORS only decides whether a browser may ask.
       */
      reply.header('Access-Control-Allow-Headers', WIDGET_CORS_ALLOW_HEADERS);
      reply.header('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') return reply.code(204).send();
  });
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/jobs/')) return;
    const allow = allowCorsOrigin(req.headers.origin);
    if (allow) {
      reply.header('Access-Control-Allow-Origin', allow);
      reply.header('Vary', 'Origin');
      reply.header('Access-Control-Allow-Methods', 'POST, OPTIONS');
      reply.header('Access-Control-Allow-Headers', 'content-type, authorization, x-producer-token');
      reply.header('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') return reply.code(204).send();
  });
  // The global security onSend sets CORP: same-origin; relax it to cross-origin
  // for /jobs/* so the cross-origin admin portal can read the JSON response.
  app.addHook('onSend', async (req, reply, payload) => {
    if (req.url.startsWith('/jobs/') || isWidgetPath(req.url))
      reply.header('Cross-Origin-Resource-Policy', 'cross-origin');
    return payload;
  });

  // Replace the default JSON parser with one that also retains the raw body, so
  // the webhook HMAC can be computed over the exact bytes the sender signed.
  // Fastify ships a default application/json parser, so we must remove it before
  // registering ours (adding a duplicate throws FST_ERR_CTP_ALREADY_PRESENT and
  // would crash the gateway on boot). Other endpoints are GETs with no body.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body: string, done) => {
    (req as { rawBody?: string }).rawBody = body;
    try {
      done(null, body ? JSON.parse(body) : {});
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  /*
   * RAW BYTES, for the customer attachment upload below.
   *
   * Fastify has no parser for these types, so without this the endpoint would
   * answer 415 before its handler ran. `parseAs: 'buffer'` hands the handler the
   * exact bytes the phone sent — no base64, no multipart envelope, nothing to
   * decode wrongly.
   *
   * `bodyLimit` is the attachment cap plus a little headroom, so an oversized
   * file is refused by Fastify with a 413 instead of being read into memory
   * first.
   */
  app.addContentTypeParser(
    ['application/octet-stream', ...attachmentPolicy.allowedMime],
    { parseAs: 'buffer', bodyLimit: config.ATTACHMENT_MAX_BYTES + 65536 },
    (_req, body: Buffer, done) => done(null, body),
  );

  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/ready', async (_req, reply) => {
    const checks: Record<string, string> = {};
    let ready = true;

    if (config.REDIS_ENABLED) {
      try {
        const pong = pubClient && (await pubClient.ping());
        checks.redis = pong === 'PONG' ? 'ok' : (pubClient?.status ?? 'unknown');
        if (pong !== 'PONG') ready = false;
      } catch {
        checks.redis = 'unreachable';
        ready = false;
      }
    } else {
      checks.redis = 'disabled';
    }

    const directusOk = await pingDirectus(config.DIRECTUS_INTERNAL_URL);
    checks.directus = directusOk ? 'ok' : 'unreachable';
    if (!directusOk) ready = false;

    if (!ready) return reply.code(503).send({ status: 'not-ready', checks });
    return { status: 'ready', checks };
  });
  app.get('/metrics', async (_req, reply) => {
    reply.header('content-type', metrics.contentType);
    return metrics.render();
  });
  // Inbound webhook receivers: `/webhooks/yiji` (unchanged) and one route per
  // vendor, `/webhooks/<webhook_path_key>`, each verified with THAT vendor's
  // secret (MV-3). See vendor-auth.ts.
  registerVendorWebhooks(app, {
    yijiWebhookSecret: config.YIJI_WEBHOOK_SECRET,
    secrets: vendorSecrets,
    findVendorByKey: (key) => directus.vendorByWebhookKey(key),
    toleranceSec: config.WEBHOOK_TOLERANCE_SEC,
    logger,
  });
  /*
   * THE YIJI INBOUND API (owner, 2026-10-27): Yiji raises tickets (and coupon
   * REQUESTS that a WeCare supervisor still approves) and reads them back.
   * Under `/webhooks/yiji/…` so the ALB's existing `/webhooks/*` rule routes
   * it here. Its own secret; 503 until YIJI_INBOUND_API_SECRET is set.
   */
  /* Written as the "Yiji" user only (owner, 2026-11-03): without its token the
     API answers 503 "not configured", like a missing secret. */
  const yijiToken = yijiInboundToken(config);
  if (config.YIJI_INBOUND_API_SECRET && !yijiToken) {
    logger.warn({}, 'Yiji inbound API: SVC_YIJI_TOKEN is not set - the API answers 503');
  }
  registerYijiInboundApi(app, {
    secret: yijiToken ? config.YIJI_INBOUND_API_SECRET : '',
    toleranceSec: config.WEBHOOK_TOLERANCE_SEC,
    rate: { capacity: config.YIJI_INBOUND_RATE_CAPACITY, perSec: config.YIJI_INBOUND_RATE_PER_SEC },
    logger,
    service: createYijiInboundService({
      store: new YijiInboundDirectus(
        /* As the "Yiji" user (owner, 2026-11-03). Without its token the
           routes answer 503 before this client is ever used. */
        createServiceClient({
          url: config.DIRECTUS_INTERNAL_URL,
          token: yijiToken ?? config.SVC_GATEWAY_TOKEN,
        }),
        {
          yijiVendorExternalId: DEFAULT_VENDOR_ID,
          actorUserId: config.YIJI_INBOUND_ACTOR_USER_ID || null,
        },
      ),
      policy: {
        enforce: config.YIJI_INBOUND_POLICY_ENFORCE,
        maxExposureSar: config.YIJI_INBOUND_POLICY_MAX_SAR,
        maxPercent: config.YIJI_INBOUND_POLICY_MAX_PERCENT,
        maxValidityDays: config.YIJI_INBOUND_POLICY_MAX_DAYS,
      },
      teamId: config.YIJI_INBOUND_TEAM_ID || null,
      logger,
    }),
    /* ORDER EVENTS (owner, 2026-11-15): deduped by event id in Redis (a week),
       handed to the workers' late-orders queue. Without Redis the route
       answers 503 and v2 retries later. */
    ...(pubClient
      ? {
          events: {
            vendorKey: `yiji:${DEFAULT_VENDOR_ID}`,
            seen: async (eventId: string) => {
              const client = pubClient!;
              const r = await client.set(
                envKey(`yiji-events:seen:${eventId}`),
                '1',
                'EX',
                7 * 24 * 60 * 60,
                'NX',
              );
              return r !== 'OK';
            },
            enqueue: (job) =>
              producer.enqueueLateOrdersEvent
                ? producer.enqueueLateOrdersEvent(job)
                : Promise.resolve(null),
          },
        }
      : {}),
  });

  /*
   * YIJI V2 - THE SECOND TENANT'S INBOUND API (owner, 2026-11-16). The same
   * three routes + events, mounted at `/webhooks/yiji2/...` (the ALB's
   * `/webhooks/*` rule already routes it), verified with
   * VENDOR_YIJI2_WEBHOOK_SECRET - never v1's secret - and writing under the
   * v2 vendor row (`YIJI2_VENDOR_ID`, active only; 503 while inactive).
   * Events arrive in v2's envelope, are de-duplicated under their own key
   * namespace, and feed the `yiji2:<id>` late-orders table - v1's untouched.
   */
  const yiji2Secret = vendorSecrets.webhookSecret(YIJI2_VENDOR_KEY) ?? '';
  if (!yiji2Secret) {
    logger.info(
      {},
      'Yiji v2 inbound API: VENDOR_YIJI2_WEBHOOK_SECRET is not set - the API answers 503',
    );
  }
  registerYijiInboundApi(app, {
    prefix: `/webhooks/${YIJI2_VENDOR_KEY}`,
    label: 'yiji2',
    secret: yijiToken ? yiji2Secret : '',
    toleranceSec: config.WEBHOOK_TOLERANCE_SEC,
    rate: { capacity: config.YIJI_INBOUND_RATE_CAPACITY, perSec: config.YIJI_INBOUND_RATE_PER_SEC },
    logger,
    service: createYijiInboundService({
      store: new YijiInboundDirectus(
        createServiceClient({
          url: config.DIRECTUS_INTERNAL_URL,
          token: yijiToken ?? config.SVC_GATEWAY_TOKEN,
        }),
        {
          yijiVendorExternalId: config.YIJI2_VENDOR_ID,
          actorUserId: config.YIJI_INBOUND_ACTOR_USER_ID || null,
        },
      ),
      policy: {
        enforce: config.YIJI_INBOUND_POLICY_ENFORCE,
        maxExposureSar: config.YIJI_INBOUND_POLICY_MAX_SAR,
        maxPercent: config.YIJI_INBOUND_POLICY_MAX_PERCENT,
        maxValidityDays: config.YIJI_INBOUND_POLICY_MAX_DAYS,
      },
      teamId: config.YIJI_INBOUND_TEAM_ID || null,
      logger,
    }),
    ...(pubClient
      ? {
          events: {
            format: 'yiji2' as const,
            vendorKey: `yiji2:${config.YIJI2_VENDOR_ID}`,
            seen: async (eventId: string) => {
              const r = await pubClient!.set(
                envKey(`yiji2-events:seen:${eventId}`),
                '1',
                'EX',
                7 * 24 * 60 * 60,
                'NX',
              );
              return r !== 'OK';
            },
            enqueue: (job) =>
              producer.enqueueLateOrdersEvent
                ? producer.enqueueLateOrdersEvent(job)
                : Promise.resolve(null),
            /* coupon.granted (pending grant) / customer.created, 17 Nov 2026. */
            enqueueCouponEvent: (job) =>
              producer.enqueueYiji2CouponEvent
                ? producer.enqueueYiji2CouponEvent(job)
                : Promise.resolve(null),
            /* compensation.proposed / .decided / .escalated, 18 Nov 2026. */
            enqueueCompensationEvent: (job) =>
              producer.enqueueYiji2CompensationEvent
                ? producer.enqueueYiji2CompensationEvent(job)
                : Promise.resolve(null),
          },
        }
      : {}),
  });

  // Admin-triggered job enqueue (admin portal → gateway). "Import CSV" and
  // "Run report now" post here; the gateway enqueues onto the same BullMQ queues
  // the workers consume (job NAME is cosmetic — queue + data shape must match).
  // Auth: the caller's Directus access token must resolve to Admin/Administrator.
  // (Scheduled reports are enqueued by the workers themselves, not this path.)
  const ADMIN_ROLES = new Set(['Admin', 'Administrator']);
  // Assignment notifications are triggered by working agents, so that endpoint
  // also accepts the Agent role (service accounts, which have no app access, are
  // still excluded — they must not be able to drive user-facing notifications).
  const STAFF_ROLES = new Set([...ADMIN_ROLES, 'Agent']);
  const bearerToken = (req: FastifyRequest): string => {
    const raw = req.headers['authorization'];
    const header = Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '');
    return header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  };
  /** Verify the caller's Directus token resolves to one of `roles`. */
  const requireRole = async (
    req: FastifyRequest,
    reply: FastifyReply,
    roles: Set<string>,
    denial: string,
  ): Promise<{ id: string; role: string | null } | null> => {
    const token = bearerToken(req);
    if (!token) {
      await reply.code(401).send({ ok: false, error: 'missing bearer token' });
      return null;
    }
    let identity: Awaited<ReturnType<typeof validateAgentToken>>;
    try {
      identity = await validateAgentToken(config.DIRECTUS_INTERNAL_URL, token);
    } catch (err) {
      // Directus could not say: "try again", never "you may not" (2026-10-11).
      if (err instanceof AuthUnavailableError) {
        await reply.code(503).send({ ok: false, error: err.message });
        return null;
      }
      throw err;
    }
    if (!identity || !identity.role || !roles.has(identity.role)) {
      await reply.code(403).send({ ok: false, error: denial });
      return null;
    }
    return identity;
  };
  const requireAdmin = async (req: FastifyRequest, reply: FastifyReply): Promise<boolean> =>
    (await requireRole(req, reply, ADMIN_ROLES, 'admin role required')) !== null;
  /**
   * BY PERMISSION, NOT BY ROLE NAME (owner, 2026-10-06): the Roles page decides
   * who may import, run a report or start a chat. A role name here meant the
   * page could tick "Import tickets" and this endpoint still answered 403.
   */
  const requirePrivilege = async (
    req: FastifyRequest,
    reply: FastifyReply,
    key: string | readonly string[],
  ): Promise<{ id: string; role: string | null } | null> => {
    const keys = typeof key === 'string' ? [key] : key;
    const token = bearerToken(req);
    if (!token) {
      await reply.code(401).send({ ok: false, error: 'missing bearer token' });
      return null;
    }
    let identity: Awaited<ReturnType<typeof validateAgentToken>>;
    try {
      identity = await validateAgentToken(config.DIRECTUS_INTERNAL_URL, token);
    } catch (err) {
      // Directus could not say: "try again", never "you may not" (2026-10-11).
      if (err instanceof AuthUnavailableError) {
        await reply.code(503).send({ ok: false, error: err.message });
        return null;
      }
      throw err;
    }
    if (!identity || !keys.some((k) => identity.privileges[k] === true)) {
      await reply
        .code(403)
        .send({ ok: false, error: `your role does not include ${keys.join(' or ')}` });
      return null;
    }
    return identity;
  };
  /*
   * Agent performance, read with the SERVICE token (owner, 2026-10-11): anyone
   * who may open the page sees every agent's figures there, while the inbox
   * keeps its own rules. Only fixed, named datasets - see performance-report.ts.
   */
  app.post('/jobs/performance', async (req, reply) => {
    if (!(await requirePrivilege(req, reply, 'use_chat'))) return reply;
    const parsed = PerformanceQuery.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: 'invalid query' });
    try {
      const data = await readPerformanceDataset(
        (collection, query) => directus.readForReport(collection, query),
        parsed.data,
      );
      return reply.send({ ok: true, data });
    } catch (err) {
      logger.warn({ err, dataset: parsed.data.dataset }, 'performance report read failed');
      return reply.code(502).send({ ok: false, error: 'read failed' });
    }
  });
  /*
   * BUSY (owner, 2026-10-11). Signed in, but no new chats: the agent is on
   * other work, or an admin opened the account to monitor. Only the CALLER's
   * own state - the body carries no agent id, so nobody can mark a colleague.
   * Open to whoever receives chats (WeCare Agent / Supervisor by default).
   */
  app.get('/jobs/busy', async (req, reply) => {
    const me = await requirePrivilege(req, reply, 'mark_busy');
    if (!me) return reply;
    const open = await directus.openBusyPeriod(me.id);
    return reply.send({ ok: true, busy: !!open, since: open?.started_at ?? null });
  });
  app.post('/jobs/busy', async (req, reply) => {
    const me = await requirePrivilege(req, reply, 'mark_busy');
    if (!me) return reply;
    const busy = (req.body as { busy?: unknown } | null)?.busy;
    if (typeof busy !== 'boolean')
      return reply.code(400).send({ ok: false, error: 'busy must be true or false' });
    if (busy) {
      const p = await directus.startBusy(me.id, me.id);
      logger.info({ agentId: me.id }, 'agent marked busy');
      return reply.send({ ok: true, busy: true, since: p.started_at });
    }
    await directus.endBusy(me.id);
    logger.info({ agentId: me.id }, 'agent no longer busy');
    return reply.send({ ok: true, busy: false, since: null });
  });
  /* The Agent KPI "Busy time" report (admin portal). */
  app.get('/jobs/busy/report', async (req, reply) => {
    if (!(await requirePrivilege(req, reply, 'view_agent_reports'))) return reply;
    const q = req.query as { from?: string; to?: string; agentId?: string };
    const clean = (v?: string) =>
      typeof v === 'string' && /^[\w:.-]{1,64}$/.test(v) ? v : undefined;
    const filters: { from?: string; to?: string; agentId?: string } = {};
    const from = clean(q.from);
    const to = clean(q.to);
    const agentId = clean(q.agentId);
    if (from) filters.from = from;
    if (to) filters.to = to;
    if (agentId) filters.agentId = agentId;
    return reply.send({ ok: true, data: await directus.busyPeriods(filters) });
  });
  app.post('/jobs/import', async (req, reply) => {
    if (!(await requirePrivilege(req, reply, 'import_data'))) return reply;
    const parsed = ImportJob.safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({ ok: false, error: 'invalid import job payload' });
    const jobId = await producer.enqueueImport(parsed.data);
    if (jobId === null)
      return reply.code(503).send({ ok: false, error: 'queue disabled (no Redis)' });
    logger.info({ jobId }, 'admin enqueued contact import');
    return reply.send({ ok: true, jobId });
  });
  app.post('/jobs/report', async (req, reply) => {
    if (!(await requirePrivilege(req, reply, 'schedule_reports'))) return reply;
    const parsed = ReportJob.safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({ ok: false, error: 'invalid report job payload' });
    const jobId = await producer.enqueueReport(parsed.data);
    if (jobId === null)
      return reply.code(503).send({ ok: false, error: 'queue disabled (no Redis)' });
    logger.info({ jobId }, 'admin enqueued report run');
    return reply.send({ ok: true, jobId });
  });
  /**
   * Admin-triggered: "this coupon is approved — tell Yiji."
   *
   * Admin-only, and the body carries only an id: the worker re-reads the
   * approval with its own service token and refuses anything not actually
   * approved, so this endpoint cannot be used to push a coupon nobody granted
   * or to send terms other than the ones on record.
   */
  app.post('/jobs/coupon-push', async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return reply;
    const parsed = CouponPushJob.safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({ ok: false, error: 'invalid coupon push payload' });
    const jobId = await producer.enqueueCouponPush(parsed.data);
    if (jobId === null)
      return reply.code(503).send({ ok: false, error: 'queue disabled (no Redis)' });
    logger.info({ jobId, couponApprovalId: parsed.data.couponApprovalId }, 'coupon push enqueued');
    return reply.send({ ok: true, jobId });
  });
  /**
   * EMA-80: "Not Compensated" on a ticket takes its coupon back. Gated on the
   * `manage_ticket_compensation` permission (WeCare Admin / Supervisor by
   * default). The body names a coupon and a reason only: WHO removed it comes
   * from the verified token, and the worker re-reads the row with its own
   * service token - a coupon already used is kept, never removed on paper.
   */
  app.post('/jobs/coupon-remove', async (req, reply) => {
    const identity = await requirePrivilege(req, reply, 'manage_ticket_compensation');
    if (!identity) return reply;
    const parsed = CouponRemoveJob.omit({ removedBy: true }).safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({ ok: false, error: 'invalid coupon removal payload' });
    const jobId = producer.enqueueCouponRemove
      ? await producer.enqueueCouponRemove({
          ...parsed.data,
          removedBy: identity.id,
          mode: 'remove',
        })
      : null;
    if (jobId === null)
      return reply.code(503).send({ ok: false, error: 'queue disabled (no Redis)' });
    logger.info(
      { jobId, couponApprovalId: parsed.data.couponApprovalId, by: identity.id },
      'coupon removal enqueued',
    );
    return reply.send({ ok: true, jobId });
  });
  /**
   * Owner, 2026-10-27: an APPROVED coupon was edited. Gated on the
   * `edit_approved_coupons` permission (WeCare Supervisor / WeCare Admin /
   * Administrator by default). The body names the old coupon, its replacement
   * (already created by the caller) and the reason: WHO comes from the verified
   * token. The worker re-reads both rows with its own service token, refuses a
   * coupon already USED, and swaps them - nothing is decided here.
   */
  /*
   * EDIT AN APPROVED COUPON IN PLACE (owner, 2026-11-11): the same coupon, the
   * same code, new terms - on Yiji and on its row. Same privilege as before;
   * WHO comes from the verified token. The worker re-checks everything.
   */
  /* EDIT AN APPROVED COUPON IN PLACE (owner, 2026-11-11; made safe
     2026-11-12). Gated on its own privilege; WHO comes from the verified
     token, never the body. The worker re-checks everything, switches the
     coupon off on Yiji while it changes and reads it back. */
  app.post('/jobs/coupon-edit', async (req, reply) => {
    const identity = await requirePrivilege(req, reply, 'edit_approved_coupons');
    if (!identity) return reply;
    const parsed = CouponEditJob.omit({ editedBy: true }).safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({ ok: false, error: 'invalid coupon edit payload' });
    const jobId = producer.enqueueCouponEdit
      ? await producer.enqueueCouponEdit({ ...parsed.data, editedBy: identity.id })
      : null;
    if (jobId === null)
      return reply.code(503).send({ ok: false, error: 'queue disabled (no Redis)' });
    logger.info(
      { jobId, couponApprovalId: parsed.data.couponApprovalId, by: identity.id },
      'coupon edit (in place) enqueued',
    );
    return reply.send({ ok: true, jobId });
  });
  /* PULL A SENT COUPON BACK (owner, 10 Dec 2026): Edit coupon -> "Send to
     Yiji" No on a coupon already in the customer's app. Same privilege as
     editing an approved coupon; WHO comes from the verified token. The worker
     re-checks everything (used = refused) and keeps the coupon, withheld. */
  app.post('/jobs/coupon-pull-back', async (req, reply) => {
    const identity = await requirePrivilege(req, reply, 'edit_approved_coupons');
    if (!identity) return reply;
    const parsed = CouponRemoveJob.pick({ couponApprovalId: true, reason: true }).safeParse(
      req.body,
    );
    if (!parsed.success)
      return reply.code(400).send({ ok: false, error: 'invalid coupon pull-back payload' });
    const jobId = producer.enqueueCouponRemove
      ? await producer.enqueueCouponRemove({
          ...parsed.data,
          removedBy: identity.id,
          mode: 'pull_back',
        })
      : null;
    if (jobId === null)
      return reply.code(503).send({ ok: false, error: 'queue disabled (no Redis)' });
    logger.info(
      { jobId, couponApprovalId: parsed.data.couponApprovalId, by: identity.id },
      'coupon pull-back enqueued',
    );
    return reply.send({ ok: true, jobId });
  });
  /* REPLACING a coupon (remove + issue a new code) was REMOVED for good
     (owner, 2026-11-12: Yiji's report counted two). Refused for everyone. */
  app.post('/jobs/coupon-replace', async (_req, reply) =>
    reply.code(410).send({ ok: false, error: 'editing an approved coupon was removed' }),
  );
  // Agent-triggered: "I just assigned this conversation/ticket — tell the
  // assignee." Any staff member may call this, so the body carries NO recipient,
  // title or body (that would be a spam/phishing vector). The client may only
  // name an entity; the gateway re-reads that entity with its SERVICE token and
  // derives the recipient (its current assigned_agent) and the copy itself.
  // Self-assignment and unassigned entities enqueue nothing.
  app.post('/jobs/notify-assignment', async (req, reply) => {
    /*
     * BY PERMISSION (owner, 2026-10-07). STAFF_ROLES named only Admin,
     * Administrator and the long-gone `Agent`, so every WeCare user — the
     * people who actually assign work — was refused, and a colleague handed a
     * chat or a ticket by hand was never told. Anyone who may assign a chat or
     * create/edit a ticket may ask for the assignee to be notified; the body
     * still names only an entity, re-read here with the service token.
     */
    const identity = await requirePrivilege(req, reply, [
      'assign_chats',
      'create_tickets',
      'edit_tickets',
      'edit_all_tickets',
    ]);
    if (!identity) return reply;
    const outcome = await notifyAssignment(
      {
        loadEntity: (type, id) => directus.getAssignmentTarget(type, id),
        enqueueNotification: (job, jobId) => producer.enqueueNotification(job, jobId),
        logger,
      },
      req.body,
      identity.id,
    );
    if (outcome.status === 'invalid')
      return reply.code(400).send({ ok: false, error: outcome.error });
    if (outcome.status === 'queue-disabled')
      return reply.code(503).send({ ok: false, error: 'queue disabled (no Redis)' });
    // Skipped cases (missing entity / unassigned / self-assign) answer exactly
    // like a successful no-op: the caller learns nothing about entities it may
    // not read, and the portal treats this as fire-and-forget anyway.
    if (outcome.status === 'skipped') return reply.send({ ok: true, enqueued: false });
    return reply.send({ ok: true, enqueued: true, jobId: outcome.jobId });
  });

  /**
   * "Who on this team should take a handed-over chat?"
   *
   * Answered here rather than in the portal because the answer needs to see
   * other agents' open conversations, which the Agent role deliberately cannot.
   * The portal's own version silently measured everyone as zero and handed the
   * backlog to the lowest uuid. See DirectusGateway.leastLoadedAgentInTeam.
   *
   * Only the chosen id is returned — never the conversations it was counted
   * from — so this leaks nothing the caller could not already ask for.
   */
  app.get('/teams/:teamId/least-loaded', async (req, reply) => {
    /* Whoever may hand a chat to a team (owner, 2026-10-07): STAFF_ROLES
       refused every WeCare user, so the portal fell back to its own estimate,
       which cannot see colleagues' chats. */
    const identity = await requirePrivilege(req, reply, 'assign_chats');
    if (!identity) return reply;
    const { teamId } = req.params as { teamId?: string };
    if (!teamId) return reply.code(400).send({ ok: false, error: 'teamId required' });
    try {
      const agentId = await directus.leastLoadedAgentInTeam(teamId);
      return reply.send({ ok: true, agentId });
    } catch (err) {
      logger.warn({ err, teamId }, 'least-loaded lookup failed');
      return reply.code(503).send({ ok: false, error: 'lookup failed' });
    }
  });

  // Diagnostic: inspect which agents the gateway thinks are currently
  // online (and how many sockets each is holding). Useful for chasing the
  // "host page shows online after logout" class of bugs — if this returns
  // distinctOnline > 0 right after you signed out, the gateway is the
  // source of truth saying you're still online, and the offending sockets
  // are listed in `agents`.
  /**
   * WALK-IN SESSION — the store QR code.
   *
   * A customer standing in a branch scans a printed code, types their phone
   * number, and is handed a widget token. The token is minted HERE, server
   * side, because it is signed with the vendor's chat-login secret (Yiji:
   * YIJI_JWT_SECRET) — the one that authenticates every in-app customer. Shipping that secret to a public page
   * so the browser could sign its own token would let anyone mint a token for
   * any customer, which is the whole game.
   *
   * The phone is NOT verified, and the design accepts that rather than hiding
   * it. What it buys: no SMS provider, no code to retype at a counter, no
   * failed delivery on a weak signal. What it costs is bounded deliberately —
   * the token carries `walk_in`, which gives the session a conversation of its
   * own and replays no history, so a guessed number cannot read a stranger's
   * chat. Compensation is unaffected because it was never self-service: an
   * agent raises it and a supervisor approves it, and both can see the internal
   * note this session opens with.
   *
   * Rate limited per IP. A phone number is six-ish digits of entropy in
   * practice; without a limit this endpoint is an enumeration tool.
   */
  const walkInBuckets = new Map<string, ReturnType<typeof createTokenBucket>>();
  /*
   * ONE HANDLER, THREE PATHS — because the name stopped being true.
   *
   * This endpoint opens a chat session for BOTH doors: a visitor who scanned a
   * branch QR code, and a customer arriving from the app. Only the first is a
   * "walk-in", so `/walk-in/session` described half of what it does and read
   * as a mistake to whoever integrates next.
   *
   * `/chat/session` IS THE NAME. It is what a new integrator is given, and it
   * says what the endpoint does without naming one of its two doors.
   *
   * The `/walk-in/*` spellings stay and are not deprecated on a timetable: the
   * app calls one of them today, and an endpoint a third party depends on is
   * not ours to retire unilaterally. They cost a line each.
   *
   * A PATH ONLY EXISTS IF THE LOAD BALANCER ROUTES IT. `/webhooks/*`,
   * `/jobs/*`, `/walk-in/*`, `/teams/*`, `/debug/*` and now `/chat/*` are the
   * only prefixes sent to this service; everything else goes to Directus,
   * which answers ROUTE_NOT_FOUND — the endpoint would exist, run, and never
   * be reached. That has already happened here once, with the release
   * endpoints. `/chat/*` was added to the ALB (rules 12 and 112) BEFORE this
   * shipped, which is the order that matters: rule first, then code.
   */
  const SESSION_PATHS = ['/chat/session', '/walk-in/session', '/walk-in/chat-session'] as const;
  for (const path of SESSION_PATHS)
    app.post(path, async (req, reply) => {
      const ip = req.ip || 'unknown';
      let bucket = walkInBuckets.get(ip);
      if (!bucket) {
        // 5 immediately, then one every 30s. A real customer needs one.
        bucket = createTokenBucket(5, 1 / 30);
        walkInBuckets.set(ip, bucket);
      }
      if (!bucket.tryRemove()) {
        return reply.code(429).send({ ok: false, error: 'too many attempts, try again shortly' });
      }

      /*
       * TWO WAYS IN, one of which the customer did not type.
       *
       * A personal link carries a short CODE, and the number it stands for is
       * looked up here. That is what stops the link being edited into somebody
       * else's chat: `?phone=05…` would be guessable across a keyspace of eight
       * digits, while a code is ten Crockford base32 characters and means
       * nothing without the row behind it.
       *
       * The lookup also owns expiry and revocation, so a link can be killed by
       * deleting a row — which a signed token could never offer.
       */
      const asCode = WalkInCodeRequest.safeParse(req.body);
      let phone: string;
      let vendorId: string;
      /* The caller's own identifiers, when it HAS them. A QR walk-in does not:
         nobody at a counter knows the Yiji id, so these stay null and the token
         carries a phone-derived handle as before. */
      let yijiCustomerId: string | null = null;
      let displayName: string | null = null;
      let email: string | null = null;
      /*
       * The door. Initialised to `store_qr` for the `code` branch below, which
       * resolves a PERSONAL WALK-IN LINK — minted for one customer at a branch,
       * so the door is known from the link itself and is never in the payload.
       *
       * The phone/customerId branch overrides this and defaults to `app`
       * instead: a caller that omits the field is a backend opening a chat for
       * somebody in their own app, not a person at a counter.
       */
      let entryPoint: 'app' | 'store_qr' = 'store_qr';
      let orderId: string | null = null;
      if (asCode.success) {
        const link = await directus.resolveWalkInLink(asCode.data.code).catch(() => null);
        if (!link) {
          // Unknown, expired or revoked — one message for all three, because
          // telling a caller WHICH is telling them their guess had the right
          // shape.
          return reply.code(401).send({ ok: false, error: 'this link is no longer valid' });
        }
        phone = link.phone;
        vendorId = link.vendorId;
      } else {
        const parsed = WalkInSessionRequest.safeParse(req.body);
        if (!parsed.success) {
          return reply.code(400).send({ ok: false, error: 'a valid phone number is required' });
        }
        phone = parsed.data.phone;
        /* Optional now: the Yiji app knows its customer but not our vendor id,
           and requiring one only invited it to guess. */
        vendorId = parsed.data.vendorId ?? DEFAULT_VENDOR_ID;
        yijiCustomerId = parsed.data.customerId ?? null;
        displayName = parsed.data.name ?? null;
        email = parsed.data.email ?? null;
        /*
         * DEFAULTS TO `app`, AND THE STORE PAGE SAYS SO ITSELF.
         *
         * This defaulted to `store_qr` back when the QR page was the only
         * caller. It is not any more, and the default fell on the wrong side:
         * an integrator who omits the field is by definition NOT standing at a
         * counter — they are a backend opening a chat for somebody in their
         * app. The owner asked for a payload with nothing situational in it
         * (2026-09-21), and this is what makes that safe rather than lossy.
         *
         * The field STAYS in the contract. It is the only way to tell an app
         * customer sitting at home from one standing in a branch, nothing can
         * infer that (a branch visitor may well hold an account, so
         * `customerId` does not answer it), and it is kept so the question
         * stays answerable later.
         *
         * Our own QR page now sends `store_qr` explicitly — see
         * `apps/chat-widget/src/walk-in.ts`. Both halves ship together: flip
         * this alone and every branch visitor is filed as `app`.
         */
        entryPoint = parsed.data.entryPoint ?? 'app';
        /* The order the customer is writing about, when Yiji opened the chat
           from that order's tracking screen. Rides in the token so it survives
           to conversation creation without a second round trip. */
        orderId = parsed.data.orderId ?? null;

        /*
         * THE CALLER IS THE YIJI BACKEND, AND `customerId` IS THEIR WORD FOR IT.
         *
         * THE AGREED FLOW (owner + Yiji developer, 2026-09-15): their server
         * calls this endpoint with phone, user id, name and email; we answer with
         * a token; they open the chat web view with it. They do NOT send a Yiji
         * session token, so nothing here may require one.
         *
         * That makes `customerId` authoritative when it arrives — it decides
         * `walk_in`, which in turn replays the customer's own history and writes
         * their real `external_customer_id` for coupon delivery. The protection
         * is no longer "prove it with a token" but WHO MAY CALL THIS AT ALL: the
         * endpoint is rate-limited per IP and, in production, should be reachable
         * only by Yiji's backend. A phone number alone still opens a walk-in
         * session with no history, exactly as the in-store QR page does.
         *
         * The block below stays as OPTIONAL enrichment: if a session token ever
         * is supplied it is resolved and its answer wins, because Yiji's own
         * record of a customer beats anything typed alongside it.
         *
         * A YIJI SESSION TOKEN IS PROOF; `customerId` IN THE BODY IS NOT.
         *
         * This endpoint is how the app opens a chat now that a token no longer
         * travels in the URL. That makes `customerId` dangerous in a way it was
         * not before: it decides `walk_in`, and `walk_in: false` replays the
         * customer's previous conversations and writes their real
         * `external_customer_id`. Self-asserted, it would let anyone who guessed
         * a phone number read somebody else's chat history by adding a plausible
         * id — an attack that previously needed our signing secret.
         *
         * So when a session token is supplied it WINS, and it is resolved rather
         * than believed: the signature is Yiji's and unverifiable here, so the
         * gateway reads the `Id`, looks the customer up through Yiji's admin API
         * with our own service credential, and takes the identity from the
         * answer. Exactly what the socket path already does — same function, so
         * an in-app customer is identified identically however they arrive.
         *
         * A token that resolves to nothing degrades to a walk-in instead of
         * failing: the customer still reaches an agent, just without history.
         * Losing a chat is worse than losing history.
         */
        if (parsed.data.yijiSessionToken) {
          const resolved = await resolveCustomerClaims(
            parsed.data.yijiSessionToken,
            verifier,
            yijiUsers,
            logger,
          ).catch(() => null);
          if (resolved?.customer_id) {
            yijiCustomerId = resolved.customer_id;
            /* Yiji's record of the person beats anything typed alongside it, but
               a field they leave blank must not erase what the caller supplied. */
            displayName = resolved.name ?? displayName;
            email = resolved.email ?? email;
            /* Their number as Yiji holds it, when we got one: the phone is what
               matches the contact, and the account's own number is better
               evidence than a box on a form. */
            if (resolved.phone) phone = resolved.phone;
          } else {
            logger.warn('walk-in: a Yiji session token did not resolve — continuing as a walk-in');
          }
        }
      }

      const vendor = await directus.resolveVendor(vendorId).catch(() => null);
      if (!vendor) return reply.code(404).send({ ok: false, error: 'unknown or inactive vendor' });
      /*
       * SIGNED WITH THIS VENDOR'S OWN SECRET (MV-3) — the same one the socket
       * verifies it with. Yiji: YIJI_JWT_SECRET, as before. A vendor with no
       * configured secret cannot open chats (never signed with Yiji's).
       */
      const signingSecret = await vendorJwtSecret(vendorId).catch(() => null);
      if (!signingSecret) {
        logger.warn({ vendorId }, 'walk-in refused: vendor has no chat-login secret configured');
        return reply.code(503).send({ ok: false, error: 'chat is not available for this vendor' });
      }

      /*
       * NORMALISE before anything is derived from it.
       *
       * Contacts are matched by exact phone equality, and the Yiji app sends
       * `+9665XXXXXXXX` while somebody at a counter types `05XXXXXXXX`. Signing
       * the raw string produced a SECOND contact for a customer who already
       * existed — so a registered customer arriving by QR code got no order
       * history, which defeats the point of asking for the number. Caught by
       * reading the contacts table after a walk-in, not from the code.
       */
      const normalized = normalizePhone(phone);
      const token = jwt.sign(
        {
          vendor_id: vendorId,
          /*
           * The REAL Yiji id when the caller supplied one.
           *
           * `external_customer_id` is what the coupon push sends to Yiji as
           * `userId`, so a phone-derived handle here means a coupon that cannot
           * be delivered. The handle stays the fallback for a QR walk-in, where
           * the id is genuinely unknown and inventing one would be worse.
           */
          customer_id: yijiCustomerId ?? phoneCustomerId(normalized),
          phone: normalized,
          ...(displayName ? { name: displayName } : {}),
          ...(email ? { email } : {}),
          /* Only a session with no proven identity is a walk-in. One opened by
             the app carries the customer's own id, so it is not. */
          walk_in: !yijiCustomerId,
          /*
           * THE DOOR, recorded separately from the account — and no longer
           * assumed.
           *
           * This was hardcoded to `store_qr` back when the branch QR page was the
           * only caller. Yiji's backend now calls the same endpoint for a
           * customer inside their app, so the constant filed every one of them as
           * `walk_in_app` — "in a branch, holds an account" — when they may be at
           * home. Telling those two apart is the entire reason the door is
           * recorded separately from the account, so it has to be said rather
           * than guessed.
           *
           * Defaults to `store_qr` so the QR page, which sends no such field,
           * behaves exactly as before.
           */
          entry_point: entryPoint,
          /* Pinned to the session so the conversation it opens records WHICH
             order the customer is asking about. Omitted entirely when absent —
             an empty string in the column would be indistinguishable from a
             real id downstream. */
          ...(orderId ? { order_id: orderId } : {}),
        },
        signingSecret,
        /*
         * TWELVE HOURS, NOT TWO — long enough to outlive the visit.
         *
         * This token cannot be refreshed in place: the widget holds no signing
         * secret, and for a QR walk-in there is nothing to re-mint it from
         * either — it was minted once from a phone number typed into
         * `/walk-in`, and it lives in that tab's `sessionStorage`. So when it
         * expires mid-conversation the gateway refuses every reconnect and the
         * customer is simply stuck, however well the widget handles it.
         *
         * Two hours was short enough to hit real people: a customer who writes
         * in at lunch and gets an answer that afternoon is a perfectly ordinary
         * support case, not an edge case. Twelve covers a full branch shift, so
         * the token outlives the visit that created it rather than the other way
         * round.
         *
         * The exposure this buys is small and bounded. A walk-in session is
         * `walk_in: true`, which replays NO history — so the token cannot read
         * past conversations even if it is kept — and it is scoped to one
         * vendor and one phone number. What it permits is writing to that
         * customer's own thread, which is what the customer is there to do.
         * Longer than a day would start to be a credential rather than a visit,
         * which is why this is not simply set to a week.
         */
        { algorithm: 'HS256', expiresIn: '12h' },
      );

      logger.info({ vendorId, walkIn: !yijiCustomerId }, 'walk-in session issued');
      return reply.send({ ok: true, token });
    });

  /**
   * UPLOAD ONE ATTACHMENT OVER PLAIN HTTP. The customer's photo path.
   *
   * WHY THIS EXISTS, and why it is not just a nicer spelling of the socket
   * handler (owner-reported, 2026-09-30: "customer is not able to attach an
   * image while sending photo in the chat" — taken from inside the Yiji app).
   *
   * Inside the Yiji app's webview `window.WebSocket` is ABSENT, so socket.io
   * falls back to POLLING (see `apps/chat-widget/src/socket.ts` — the order is
   * decided at runtime for exactly this reason). A polling session is spread
   * across many HTTP requests and depends on the ALB's stickiness cookie to
   * stay on the task that owns it. That cookie CANNOT be stored by a browser
   * here, and this was measured against production, not assumed:
   *
   *     Set-Cookie: AWSALB=...;     Path=/                 <- no SameSite
   *     Set-Cookie: AWSALBCORS=...; Path=/; SameSite=None  <- and NO Secure
   *
   * `SameSite=None` without `Secure` is rejected outright by every current
   * browser, and bare `AWSALB` with no `SameSite` is treated as Lax and never
   * sent cross-site. The widget is cross-origin to this gateway, so there is no
   * cookie to send and `withCredentials: true` has nothing to work with.
   *
   * With TWO gateway tasks the result is a coin toss per request. Measured over
   * 10 fresh sessions, cookieless, with a valid protocol sequence:
   *
   *     POST: 400 200 200 400 400 200 400 400 200 200   ->  5/10
   *
   * A text message survives that — it is a tiny frame and socket.io's retry
   * gets it through. A photo is ONE LARGE POST: when it lands on the task that
   * does not hold the session it is answered 400, and the widget waits out its
   * full 20-second timeout and shows a failure, or the customer gives up first
   * and sees nothing at all. That is the reported bug exactly.
   *
   * SO THIS PATH HAS NO SESSION TO BE STUCK TO. One request, carrying its own
   * bearer token and its own bytes; any task can serve it completely. The fix
   * is the ABSENCE of affinity rather than a repair of it, which is why it
   * cannot regress when a task restarts, scales, or is replaced.
   *
   * The socket handler stays, unchanged, and remains the path for every client
   * that has a real WebSocket. This is not a migration.
   */
  const attachmentBuckets = new Map<string, ReturnType<typeof createTokenBucket>>();
  /**
   * AN AGENT OPENS A CHAT WITH A CUSTOMER WHO HAS NOT WRITTEN TO US.
   *
   * Until now the customer always spoke first. This is the other direction: a
   * complaint taken by phone, a promised callback, a check on a late order.
   *
   * UNDER `/chat/` BECAUSE THAT IS WHAT THE ALB ROUTES HERE. Rules 12 and 112
   * send `/chat/*` to this service on staging and production; a path outside
   * that set is answered by DIRECTUS with "Route doesn't exist", so the
   * endpoint would exist, run in tests, and be unreachable in both
   * environments. No load-balancer change is needed for this one.
   *
   * IT DOES NOT SEND THE MESSAGE. It resolves the customer and the thread, and
   * the agent's own socket then sends through the ordinary path — which
   * already persists, broadcasts and enqueues the customer push. A second
   * implementation of "send a message" would drift from the first, and the
   * push enqueue is the half this feature depends on.
   */
  app.post('/chat/agent-initiate', async (req, reply) => {
    /* Staff only, and the ROLE is checked rather than the button being hidden:
       an outbound message to a customer is exactly the sort of thing that must
       not be reachable by anyone who can reach the endpoint. */
    /* The `start_chats` permission since 2026-10-06; its default is exactly the
       old role list (WeCare roles + Admin, Administrator, Agent). */
    const identity = await requirePrivilege(req, reply, 'start_chats');
    if (!identity) return reply;

    const parsed = AgentInitiateRequest.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: 'a valid phone number is required' });
    }

    const vendor = await directus.resolveVendor(parsed.data.vendorId).catch(() => null);
    if (!vendor) return reply.code(404).send({ ok: false, error: 'unknown or inactive vendor' });

    /*
     * CANONICAL `05XXXXXXXX` BEFORE ANYTHING LOOKS IT UP.
     *
     * Every stored number is this shape. An agent types `+966 50 123 4567` or
     * `0501234567` for the same person, and an unnormalised lookup would miss
     * the existing contact and create a SECOND one — the duplicate-customer
     * bug that took a migration to clean up last time.
     */
    const phone = normalizePhone(parsed.data.phone);
    if (!isDialablePhone(phone)) {
      return reply.code(400).send({ ok: false, error: 'not a dialable phone number' });
    }

    try {
      const result = await directus.startConversationWithCustomer(vendor.id, phone);
      logger.info(
        {
          conversationId: result.conversationId,
          created: result.created,
          contactIsNew: result.contactIsNew,
          by: identity.id,
        },
        result.created ? 'agent opened a new chat' : 'agent joined an existing chat',
      );
      return reply.send({
        ok: true,
        conversationId: result.conversationId,
        contactId: result.contactId,
        /* The UI says "you have joined their existing chat" rather than
           silently appending to a thread the agent did not know about. */
        created: result.created,
        contactIsNew: result.contactIsNew,
        name: result.name,
        phone,
      });
    } catch (err) {
      logger.error({ err, by: identity.id }, 'agent-initiated chat failed');
      return reply.code(500).send({ ok: false, error: 'could not start the conversation' });
    }
  });

  app.post('/chat/attachment', async (req, reply) => {
    /* Per IP, mirroring the socket handler's own upload budget: generous enough
       that picking a few photos never trips it, bounded because an unauthenticated
       upload path is a denial-of-service vector. Checked BEFORE the token is
       verified so a flood costs no crypto. */
    const ip = req.ip || 'unknown';
    let bucket = attachmentBuckets.get(ip);
    if (!bucket) {
      bucket = createTokenBucket(10, 1);
      attachmentBuckets.set(ip, bucket);
    }
    if (!bucket.tryRemove()) {
      return reply.code(429).send({ ok: false, error: 'too many uploads, wait a moment' });
    }

    /*
     * THE SAME IDENTITY THE SOCKET REQUIRES, via the same resolver — including
     * the Yiji-issued-token path. An upload is a write, so it is not anonymous:
     * without this, anybody could push files into Directus through this host.
     */
    const authHeader = req.headers.authorization;
    const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader;
    const token = raw?.startsWith('Bearer ') ? raw.slice(7).trim() : '';
    if (!token) return reply.code(401).send({ ok: false, error: 'a session token is required' });
    try {
      await resolveCustomerClaims(token, verifier, yijiUsers, logger);
    } catch {
      /* Deliberately vague to the caller, specific in the log: a probe must not
         learn WHY a token was refused. */
      logger.warn({ ip }, 'attachment upload refused: bad token');
      return reply.code(401).send({ ok: false, error: 'session expired, reopen the chat' });
    }

    /*
     * The bytes, and the two things we cannot learn from them. A phone knows
     * its own filename and MIME type; both are validated here and neither is
     * trusted — `sanitizeFilename` strips path traversal and bidi overrides,
     * and the MIME must be on the shared allow-list.
     */
    const body = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      return reply.code(400).send({ ok: false, error: 'no file content' });
    }
    const q = req.query as { filename?: unknown } | undefined;
    const filename = sanitizeFilename(q?.filename ?? 'upload');
    /*
     * The declared type comes from the header, with the query as a fallback.
     * A webview that cannot set `Content-Type` on a binary POST still has to be
     * able to say what it is sending, or the very clients this endpoint exists
     * for would be refused by the check below.
     */
    const headerType = ((req.headers['content-type'] ?? '').split(';')[0] ?? '')
      .trim()
      .toLowerCase();
    const queryType =
      typeof (req.query as { type?: unknown } | undefined)?.type === 'string'
        ? ((req.query as { type?: string }).type ?? '').trim().toLowerCase()
        : '';
    const mimetype =
      headerType && headerType !== 'application/octet-stream' ? headerType : queryType;
    if (!attachmentPolicy.allowedMime.includes(mimetype)) {
      return reply
        .code(415)
        .send({ ok: false, error: `type "${mimetype || 'unknown'}" not allowed` });
    }
    if (body.length > attachmentPolicy.maxBytes) {
      return reply.code(413).send({ ok: false, error: 'file too large' });
    }

    try {
      const file = await directus.uploadFile(body, filename, mimetype);
      /* The same shape the socket ack returns, so the widget has ONE way to read
         the answer regardless of which path carried it. */
      return reply.send({ ok: true, id: file.id, type: file.type, filesize: file.filesize });
    } catch (err) {
      logger.error({ err }, 'attachment upload failed (http)');
      return reply.code(502).send({ ok: false, error: 'upload failed' });
    }
  });

  /**
   * Mint a personal walk-in link for one customer. ADMIN ONLY.
   *
   * The link auto-starts a chat, so minting one is handing out a session for a
   * number nobody proved. That is acceptable when an operator does it
   * deliberately for a customer they are already talking to, and unacceptable
   * as something the internet can do — hence the admin guard, which is the only
   * reason this is not simply a public endpoint taking a phone number.
   *
   * The response is a URL carrying a SIGNED TOKEN, never the number itself.
   * See `WalkInLinkClaims` for the two reasons that matters.
   */
  app.post('/walk-in/link', async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return reply;
    const parsed = WalkInLinkRequest.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: 'a valid phone number is required' });
    }
    const { phone, vendorId } = parsed.data;
    const days = parsed.data.days ?? 7;

    const vendor = await directus.resolveVendor(vendorId).catch(() => null);
    if (!vendor) return reply.code(404).send({ ok: false, error: 'unknown or inactive vendor' });

    // Normalised before storing, so the link and a typed-in session resolve to
    // exactly the same contact rather than two spellings of one customer.
    const normalized = normalizePhone(phone);
    const code = walkInCode();
    const expiresAt = new Date(Date.now() + days * 86_400_000).toISOString();
    await directus.createWalkInLink({
      code,
      phone: normalized,
      vendorUuid: vendor.id,
      expiresAt,
      createdBy: null,
    });
    logger.info({ vendorId, days, code }, 'walk-in link minted');
    return reply.send({
      ok: true,
      code,
      expiresAt,
      /* The path is the caller's to assemble — the gateway does not know which
         public host the widget is served from, and guessing would produce a
         link that works from our network and nowhere else. */
      path: `/walk-in.html?c=${code}`,
    });
  });

  /*
   * ── RELEASES ────────────────────────────────────────────────────────────
   *
   * UNDER `/jobs/` BECAUSE THAT IS WHAT THE ALB ROUTES HERE. The load
   * balancer sends `/webhooks/*`, `/jobs/*` and `/walk-in/*` to this service
   * and EVERYTHING ELSE to Directus, so a route at `/releases` was answered by
   * Directus with "Route /releases doesn't exist" — the endpoint existed, ran,
   * and was unreachable. Verified against production before moving it.
   *
   * Adding an ALB rule would have worked too, and needs an infrastructure
   * change on two environments to gain nothing: `/jobs/` already means "the
   * gateway's HTTP side" to every caller here.
   *
   * A deploy PUBLISHES a build (new hashed assets uploaded, the new entry point
   * parked at `pending/index.html`, the live `index.html` untouched). The
   * administrator RELEASES it from the admin portal. Until they do, nobody sees
   * the change — which is the whole point (owner, 2026-09-16).
   */

  /**
   * The bundle a given surface is currently serving, from `release.live`.
   *
   * `release.live` is keyed BY SURFACE — it used to hold one build, which meant
   * releasing the widget erased the agent portal's record and the bucket
   * fallback re-offered it immediately. Tolerates the old single-object shape
   * so an environment written before this change still reads correctly.
   */
  const liveBundleFor = (live: unknown, app: string): string | null => {
    if (!live || typeof live !== 'object') return null;
    const rec = live as Record<string, unknown>;
    if (typeof rec.bundle === 'string') {
      // Legacy single-build shape: only meaningful for the surface it named.
      return rec.app === app ? rec.bundle : null;
    }
    const entry = rec[app];
    return entry && typeof entry === 'object'
      ? ((entry as { bundle?: string }).bundle ?? null)
      : null;
  };

  /** Whoever is signed in asks: is there anything waiting, and what is live? */
  app.get('/jobs/releases', async (req, reply) => {
    const identity = await requireRole(req, reply, STAFF_ROLES, 'agent role required');
    if (!identity) return reply;
    const [recorded, live] = await Promise.all([
      directus.pendingReleases(),
      directus.liveRelease(),
    ]);
    if (recorded.length > 0) return reply.send({ ok: true, pending: recorded, live });

    /*
     * NOTHING RECORDED — SO ASK THE BUCKET.
     *
     * CI records a published build over HTTP, best effort, so the recorded list
     * and reality can disagree: a missing secret or an unreachable gateway
     * leaves a build genuinely published and completely invisible — no banner,
     * no way to release it, and no error anywhere. That is the silent-empty
     * failure this codebase keeps producing, so the bucket is the tiebreaker.
     *
     * Consulted only when the list is empty, and it answers the one question
     * the banner needs: is a parked build sitting there that is not what we are
     * serving? The version is unknown on this path, and says so.
     */
    const targets = parseReleaseTargets(config.RELEASE_TARGETS, config.RELEASE_REGION);
    if (targets.length === 0) return reply.send({ ok: true, pending: [], live });
    const credentials = await taskRoleCredentials();
    if (!credentials) return reply.send({ ok: true, pending: [], live });

    const found: Array<Record<string, unknown>> = [];
    for (const target of targets) {
      const parked = await readParkedBuild(target, credentials);
      const app = parked?.app ?? releaseSurfaceName(target.bucket);
      /* The same bundle as what THIS surface is serving means the parked file
         is a leftover from its last release, not something new waiting. */
      if (!parked || parked.bundle === liveBundleFor(live, app)) continue;
      found.push({
        /* CI writes these beside the parked page when it can; the placeholder
           is what an older build, or one whose metadata upload failed, looks
           like. The banner omits a placeholder rather than showing it as
           though it were a version. */
        version: parked.version ?? 'unreleased build',
        commit: parked.commit ?? '',
        publishedAt: parked.publishedAt ?? '',
        app: parked.app ?? releaseSurfaceName(target.bucket),
        bundle: parked.bundle,
        /* One line naming what changes. Absent on a staging build (no tag, so
           no annotation to read) and on anything published before this
           existed — the banner falls back to naming the surfaces. */
        ...(parked.summary ? { summary: parked.summary } : {}),
        // Every version this click would release (owner, 2026-10-07).
        ...(parked.changes?.length ? { changes: parked.changes } : {}),
      });
    }
    return reply.send({ ok: true, pending: found, live });
  });

  /**
   * CI says "this build is published". Service-token only — this writes what
   * the administrator will be offered, so an agent must not be able to invent a
   * pending release.
   */
  /*
   * A NOTIFICATION THAT ACTUALLY REACHES THE SCREEN.
   *
   * The workers write notification rows — a chat assigned, an SLA breach — and
   * nothing told the portal. `notification:pushed` was LISTENED FOR by the bell
   * and never emitted by anybody, so a new assignment was silent and invisible
   * until the bell's 30-second poll happened to run. An agent handed a waiting
   * customer learned about it up to half a minute later, with no sound at all
   * (owner, 2026-09-16).
   *
   * The workers hold no socket, so they call this. Service-token only: it makes
   * another user's browser beep, which is not something an agent may do to a
   * colleague.
   *
   * Emitted to the RECIPIENT'S room alone. `notification:pushed` is per person
   * — unlike `inbox:activity`, which is a broadcast to everybody.
   */
  app.post('/jobs/notify-push', async (req, reply) => {
    const token = bearerToken(req);
    if (!token || token !== config.SVC_GATEWAY_TOKEN)
      return reply.code(403).send({ ok: false, error: 'service token required' });
    const body = req.body as { recipientId?: unknown; type?: unknown; conversationId?: unknown };
    const recipientId = typeof body?.recipientId === 'string' ? body.recipientId : '';
    if (!recipientId) return reply.code(400).send({ ok: false, error: 'recipientId is required' });
    io.to(rooms.agent(recipientId)).emit(SOCKET_EVENTS.notificationPushed, {
      type: typeof body.type === 'string' ? body.type : 'notification',
      conversationId: typeof body.conversationId === 'string' ? body.conversationId : null,
    });
    return reply.send({ ok: true });
  });

  /* Yiji V2's compensation message, delivered in the customer's chat by the
     workers (owner, 17 Dec 2026). Service token only. */
  registerCompensationMessageRoute(app, {
    serviceToken: config.SVC_GATEWAY_TOKEN,
    logger,
    startConversation: (vendorId, phone) => directus.startConversationWithCustomer(vendorId, phone),
    persistAutomated: (conversationId, text) =>
      // NO senderUser: an automatic message, never an agent's answer.
      directus.persistMessage({ conversationId, senderType: 'agent', content: text }),
    emitNew: (conversationId, m) => {
      io.to(rooms.conversation(conversationId)).emit(SOCKET_EVENTS.messageNew, {
        id: m.id,
        conversationId,
        senderType: 'agent',
        content: m.content,
        attachments: [],
        createdAt: m.createdAt,
        automated: true,
      });
      io.to(rooms.agentsAll()).emit(SOCKET_EVENTS.inboxActivity, { conversationId, silent: true });
    },
    customerWatching: async (conversationId) =>
      (await io.in(rooms.conversation(conversationId)).fetchSockets()).some(
        (sock) => (sock.data as { kind?: string }).kind === 'customer',
      ),
    platformVendorIdOf: async (conversationId) =>
      (await directus.loadConversationContact(conversationId))?.platformVendorId ?? null,
    enqueueCustomerPush: (job) => producer.enqueueCustomerPush(job),
  });

  /* The workers' late-orders poller found the queue changed (owner,
     2026-10-12): every open Late orders page refetches now. */
  registerLateOrdersPushRoute(app, {
    serviceToken: config.SVC_GATEWAY_TOKEN,
    emitToAgents: (event, payload) => io.to(LATE_ORDERS_PUSH_ROOM).emit(event, payload),
  });

  app.post('/jobs/releases/published', async (req, reply) => {
    const token = bearerToken(req);
    if (!token || token !== config.SVC_GATEWAY_TOKEN)
      return reply.code(403).send({ ok: false, error: 'service token required' });
    const parsed = PublishedBuild.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: 'invalid build payload' });
    await directus.addPendingRelease(parsed.data);
    logger.info({ version: parsed.data.version, app: parsed.data.app }, 'release published');
    return reply.send({ ok: true });
  });

  /**
   * UPDATE NOW. Fenced by `admin_access` rather than a role name: this changes
   * what every agent's browser loads, so it uses the property Directus itself
   * enforces rather than a label anybody with the roles editor can mint.
   */
  app.post('/jobs/releases/apply', async (req, reply) => {
    const token = bearerToken(req);
    if (!token) return reply.code(401).send({ ok: false, error: 'missing bearer token' });
    const identity = await tokenHasAdminAccess(config.DIRECTUS_INTERNAL_URL, token);
    if (!identity)
      return reply.code(403).send({ ok: false, error: 'administrator access required' });

    const targets = parseReleaseTargets(config.RELEASE_TARGETS, config.RELEASE_REGION);
    if (targets.length === 0)
      return reply
        .code(503)
        .send({ ok: false, error: 'releases are not configured for this environment' });

    const credentials = await taskRoleCredentials();
    if (!credentials)
      return reply.code(503).send({ ok: false, error: 'no AWS credentials available' });

    /*
     * THE SAME SOURCE OF TRUTH AS THE READ, which is the BUCKET.
     *
     * This asked `pendingReleases()` alone — the list CI writes over HTTP —
     * and answered `released: false` when it was empty. But GET /jobs/releases
     * falls back to reading the bucket precisely because that list can be
     * empty while a build really is parked (no CI secrets, an unreachable
     * gateway). So the banner offered an update and pressing it did nothing
     * and reported success: the two endpoints disagreed about what "pending"
     * means. Caught on the first real release (2026-09-16).
     *
     * A parked `pending/index.html` whose bundle differs from the live one IS
     * a pending release. The recorded list is a nicety that carries the
     * version number; the file is the fact.
     */
    const recorded = (await directus.pendingReleases()) as Array<{
      version: string;
      commit: string;
      publishedAt: string;
      app: string;
      bundle: string;
    }>;
    const live = (await directus.liveRelease()) as { bundle?: string } | null;
    let pending = recorded;
    if (pending.length === 0) {
      const found: typeof recorded = [];
      for (const target of targets) {
        const parked = await readParkedBuild(target, credentials);
        if (!parked || parked.bundle === (live?.bundle ?? null)) continue;
        found.push({
          version: parked.version ?? 'unreleased build',
          commit: parked.commit ?? '',
          publishedAt: parked.publishedAt ?? '',
          app: parked.app ?? releaseSurfaceName(target.bucket),
          bundle: parked.bundle,
        });
      }
      pending = found;
    }
    if (pending.length === 0) return reply.send({ ok: true, released: false });

    /*
     * Both portals move together, sequentially rather than in parallel.
     *
     * They are built from one commit and expect the same API, so releasing one
     * and not the other is a state nobody asked for. Sequential because a
     * failure then stops before touching the second — a half-release is easier
     * to reason about when it is the FIRST half that succeeded.
     */
    const failures: string[] = [];
    const warnings: string[] = [];
    for (const target of targets) {
      const res = await releasePortal(target, credentials);
      if (!res.ok) {
        failures.push(`${target.bucket}: ${res.error}`);
        break;
      }
      /* The build IS live; only the CDN purge did not happen. Carried through
         so the administrator knows why it is not instant, rather than being
         told everything is fine and wondering. `index.html` is `no-cache`, so
         this resolves itself as browsers revalidate. */
      if (res.warning) warnings.push(`${target.bucket}: ${res.warning}`);
    }
    if (failures.length > 0) {
      logger.error({ failures }, 'release failed');
      return reply.code(502).send({ ok: false, error: failures.join('; ') });
    }

    /*
     * EVERY surface that was waiting is now live, so record them all.
     *
     * This recorded only `pending[0]`, while the loop above had already
     * promoted every target. So the agent portal was released and the widget's
     * record was never written — the fallback re-detected it from the bucket
     * and the banner came straight back, looking exactly like a button that
     * does nothing (owner, 2026-09-16).
     */
    const releasedAt = new Date().toISOString();
    const applied = pending.map((b) => ({ ...b, releasedAt, releasedBy: identity.id }));
    await directus.markReleased(pending, applied);
    logger.info(
      {
        versions: pending.map((b) => b.version),
        apps: pending.map((b) => b.app),
        by: identity.id,
        warnings,
      },
      'release applied',
    );
    return reply.send({
      ok: true,
      released: true,
      version: pending[0]?.version ?? '',
      ...(warnings.length > 0 ? { warning: warnings.join('; ') } : {}),
    });
  });

  app.get('/debug/presence', async () => getAgentPresenceSnapshot());

  httpServer.listen(config.PORT, () => logger.info(`socket-gateway on :${config.PORT}`));
  await app.listen({ port: config.PORT + 1, host: '0.0.0.0' });
  logger.info(`health + metrics endpoints on :${config.PORT + 1}`);

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, 'shutting down');
    if (presenceHeartbeat) clearInterval(presenceHeartbeat);
    /*
     * HAND BACK THIS INSTANCE'S AGENTS BEFORE DYING.
     *
     * The sweep would expire them eventually, but "eventually" is up to 90
     * seconds of telling customers that agents are available while this task is
     * already draining — and a rolling deploy does this on every release.
     * Removing them here makes the common case instant; the sweep stays as the
     * backstop for the kill -9 that never reaches this line.
     */
    if (presenceStore) {
      const leaving = getAgentPresenceSnapshot().agents.map((a) => a.userId);
      // Not the ones also connected to another task: they are still here.
      await Promise.all(
        leaving.map(async (id) => {
          if (await hasAgentSocketElsewhere(io, id, logger)) return;
          await presenceStore.offline(id).catch(() => undefined);
        }),
      );
    }
    io.close();
    await app.close();
    httpServer.close();
    await yijiUsage.stop();
    await producer.close();
    if (pubClient) await pubClient.quit();
    if (subClient) await subClient.quit();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('socket-gateway failed to start:', err);
  process.exit(1);
});
