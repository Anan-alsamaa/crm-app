import type { Server, Socket } from 'socket.io';
import type { Logger } from 'pino';
import {
  SOCKET_EVENTS,
  rooms,
  MessageSend,
  NoteAdd,
  NoteDelete,
  MessageEdit,
  MessageDelete,
  messageEditRefusal,
  type MessageEditor,
  originalContentPatch,
  type MessageEdited,
  type MessageDeleted,
  TypingSignal,
  ReadAck,
  CsatSubmit,
  type MessageNew,
  type YijiUserReader,
  normalizePhone,
  cleanContactName,
  detectLocale,
  pickWelcomeTemplate,
  renderWelcomeTemplate,
  effectivePrivileges,
} from '@yiji/shared-types';
import type { GatewayDirectus } from './directus.js';
import type { CustomerVerifier } from './auth/customer-jwt.js';
import { CustomerClaims, DEFAULT_VENDOR_ID } from './auth/customer-jwt.js';
import { CustomerTokenError } from './auth/customer-jwt.js';
import { tokenHasAdminAccess, validateAgentToken } from './auth/agent-jwt.js';
import type { SideEffectProducer } from './queue.js';
import { createAgentPresence } from './agent-presence.js';
import {
  validateAttachments,
  sanitizeFilename,
  decodeUploadContent,
  type AttachmentPolicy,
} from './attachments.js';
import { createTokenBucket } from './rate-limit.js';
import { notifyNoteMentions } from './mention-notify.js';
import { replyRefusedBy } from './reply-claim.js';

/**
 * Whether this agent may be handed a customer chat — and therefore is worth
 * publishing to the shared presence registry.
 *
 * The `receive_chats` permission since 2026-10-06 (owner): the Roles page
 * decides it. Its default is exactly the old PRESENCE_ROLES list (WeCare Agent,
 * WeCare Supervisor), and the workers' router reads the same permission, so
 * presence and routing still agree.
 *
 * An identity without a privilege map (a test double) is judged on the
 * defaults for its role name — the same answer the old list gave.
 */
function isRoutable(data: {
  agentRole?: string | null;
  agentPrivileges?: Record<string, boolean>;
}): boolean {
  const privileges = data.agentPrivileges ?? effectivePrivileges(null, data.agentRole);
  return privileges.receive_chats === true;
}

interface SocketData {
  kind: 'customer' | 'agent';
  vendorId?: string; // CRM vendor UUID
  /** The vendor's id on its commerce platform (`yiji_vendor_id`), from the claims. */
  platformVendorId?: string;
  vendorColors?: unknown;
  vendorName?: string | null;
  contactId?: string;
  contactName?: string | null;
  contactPhone?: string | null;
  contactIsNew?: boolean;
  /**
   * The Yiji customer id we hold for this contact, or null if unknown there.
   *
   * Drives whether a walk-in resumes an existing thread: a KNOWN customer is
   * no longer a guess, so a later walk-in by the same number is the same
   * person continuing the same conversation.
   */
  contactExternalId?: string | null;
  /** Yiji's order id, when the chat was opened from that order's tracking screen. */
  orderId?: string | null;
  /**
   * Set once the conversation EXISTS. Undefined until the customer actually
   * sends something — see `ensureConversation`.
   */
  conversationId?: string;
  conversationCreated?: boolean;
  /**
   * `'agent'` when an agent opened this conversation rather than the customer.
   *
   * Sent to the widget on `ready` so it can SUPPRESS its automatic greeting
   * (owner, 2026-10-05). The greeting is inserted on `ready`, which fires
   * before `messages:history`, so without this a customer tapping an agent's
   * notification sees "Hey there, how can we help?" sitting above the real
   * message a person wrote them — the chat answering itself.
   */
  conversationInitiatedBy?: string | null;
  /**
   * This socket CREATED its conversation and has not yet sent the automatic
   * welcome (owner, 2026-10-06). Consumed by the first customer message, so
   * the welcome goes once — never per message. A reconnect is a new socket
   * that resumes the thread rather than creating it, so it never sees this
   * set and cannot greet twice.
   */
  welcomePending?: boolean;
  /** Session came from the store QR code; the phone was typed, not proven. */
  walkIn?: boolean;
  /**
   * An unverified walk-in resumed the thread its OWN device opened (the widget
   * offered the id back and the gateway confirmed it is this contact's). The
   * one case where such a session may be shown history; see the rule in
   * onCustomerConnect.
   */
  resumedByDevice?: boolean;
  agentId?: string;
  /**
   * The agent's Directus role name, kept so presence can be limited to roles a
   * chat may actually be routed to. See `isRoutable`.
   */
  agentRole?: string | null;
  /** What the agent's role may do (see `isRoutable`, message edits). */
  agentPrivileges?: Record<string, boolean>;
  /** Directus admin access - the Administrator (owner, 2026-10-22). */
  agentSuperuser?: boolean;
  /**
   * Serialises conversation creation for THIS socket.
   *
   * Two messages sent in the same instant both find no conversation and both
   * create one. Holding the in-flight promise means the second awaits the
   * first instead of racing it.
   */
  conversationPromise?: Promise<string>;
}

export interface ConnectionDeps {
  io: Server;
  directus: GatewayDirectus;
  directusUrl: string;
  verifier: CustomerVerifier;
  producer: SideEffectProducer;
  logger: Logger;
  // Optional with safe defaults so callers/tests that don't supply them still
  // work; index.ts always passes them from config.
  attachmentPolicy?: AttachmentPolicy;
  rateLimit?: { capacity: number; refillPerSec: number };
  /**
   * Resolves a Yiji user id to their phone, so the chat can be opened straight
   * from the Yiji app with the app's OWN session token and no changes on their
   * side. Null when no Yiji service credential is configured, and then a
   * foreign token is simply refused as before.
   */
  yijiUsers?: YijiUserReader | null;
  /**
   * The customer's most recent order id, for the WhatsApp fallback — asked of
   * the connector of the session's vendor (`vendorKey` = its platform id).
   *
   * Answers null when the vendor's connector has no order API configured, in
   * which case the prefilled message simply carries no order line — the link
   * still works.
   */
  latestOrderLookup?:
    | ((vendorKey: string, externalCustomerId: string) => Promise<string | null>)
    | null;
  /**
   * Cross-instance presence, used by auto-assignment. Optional: without Redis
   * there is no shared presence and no routing, and the gateway still works as a
   * single in-memory instance.
   */
  presenceStore?: {
    online(userId: string): Promise<void>;
    offline(userId: string): Promise<void>;
    touch(userId: string): Promise<void>;
    /** Cross-instance count; optional so older callers/tests still satisfy this. */
    onlineCount?(): Promise<number>;
    /** Present on any instance; optional like onlineCount. */
    isOnline?(userId: string): Promise<boolean>;
    /** An agent is typing in a chat - routing holds it for them (owner, 2 Dec 2026). */
    markTyping?(conversationId: string, agentId: string): Promise<void>;
    /** First replier wins a waiting chat (owner, 6 Dec 2026 - see reply-claim). */
    claimReply?(conversationId: string, agentId: string): Promise<string>;
    peekReplyClaim?(conversationId: string): Promise<string | null>;
  };
}

const DEFAULT_ATTACHMENT_POLICY: AttachmentPolicy = {
  maxBytes: 10 * 1024 * 1024,
  allowedMime: [
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'application/pdf',
    'text/plain',
  ],
};
const DEFAULT_RATE_LIMIT = { capacity: 20, refillPerSec: 5 };

/** Extract a human message from an Error or a Directus SDK error object. */
function extractAuthError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object' && 'errors' in err) {
    const errors = (err as { errors?: Array<{ message?: string }> }).errors;
    if (Array.isArray(errors) && errors[0]?.message) return `directus: ${errors[0].message}`;
  }
  return 'unauthorized';
}

/** In-memory presence per vendor room (per gateway instance). */
const presence = new Map<string, Set<string>>();
function addPresence(vendorId: string, id: string): string[] {
  const set = presence.get(vendorId) ?? new Set<string>();
  set.add(id);
  presence.set(vendorId, set);
  return [...set];
}
function removePresence(vendorId: string, id: string): string[] {
  const set = presence.get(vendorId);
  if (set) set.delete(id);
  return set ? [...set] : [];
}

/**
 * Singleton agent-presence tracker. Module-level so all handlers share state.
 * The full state machine + invariants are documented in ./agent-presence.ts.
 */
const agentPresence = createAgentPresence();

/**
 * Hand on the conversations of an agent who has gone offline.
 *
 * Schedules one `reclaim` per open conversation they own. Nothing is decided
 * here: the job re-reads ownership and presence when it runs, so an agent who
 * reconnects inside the window keeps everything. This function only says "look
 * at these again in 90 seconds".
 *
 * Best-effort by design. A failure to schedule must never break a disconnect —
 * the socket is already gone, and throwing here would only lose the log line.
 */
export async function reclaimConversationsOf(
  agentId: string,
  deps: Pick<ConnectionDeps, 'directus' | 'producer' | 'logger'>,
  /** `true` = the agent chose to hand over on sign-out: move them now (owner, 29 Nov 2026). */
  opts: { immediate?: boolean } = {},
): Promise<number> {
  const ids = await deps.directus.listAgentOwnedOpenConversationIds(agentId);
  if (ids.length === 0) return 0;
  for (const conversationId of ids) {
    await deps.producer.enqueueRouting({
      conversationId,
      stage: 'reclaim',
      previousAgentId: agentId,
      ...(opts.immediate ? { immediate: true } : {}),
      attemptedAgentIds: [],
      outboundCountAtSchedule: 0,
    });
  }
  deps.logger.info(
    { agentId, count: ids.length, immediate: opts.immediate === true },
    opts.immediate ? 'handing over on sign-out' : 'scheduled reclaim for an offline agent',
  );
  return ids.length;
}

/** How far back a waiting chat still counts as waiting for the next agent. */
const POOL_CLAIM_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Offer ONE chat waiting in the shared pool to an online agent (owner, 15 Dec
 * 2026: "could be assigned to the first agent online, but one by one, the time
 * shouldn't start all at once").
 *
 * Routing only assigns online agents, so a chat that arrives while nobody is
 * online waits unowned. Called when an agent signs in, replies, or solves or
 * moves a chat: each is a moment they may be free for the next one. Queues a
 * `claim` for the OLDEST waiting chat with customer activity in the last 24 h;
 * the job decides - it stands down while the agent still owes a first reply
 * elsewhere, or the chat was taken. Best-effort: never blocks the agent.
 */
export async function offerNextWaiting(
  agentId: string,
  deps: Pick<ConnectionDeps, 'directus' | 'producer' | 'logger'>,
  now: Date = new Date(),
): Promise<boolean> {
  const since = new Date(now.getTime() - POOL_CLAIM_WINDOW_MS).toISOString();
  const [conversationId] = await deps.directus.listWaitingPoolConversationIds(since, 1);
  if (!conversationId) return false;
  await deps.producer.enqueueRouting({
    conversationId,
    stage: 'claim',
    claimAgentId: agentId,
    attemptedAgentIds: [],
    outboundCountAtSchedule: 0,
  });
  deps.logger.info({ agentId, conversationId }, 'offering the oldest waiting chat');
  return true;
}

/**
 * Tell every customer how many agents are available.
 *
 * COUNTS ACROSS INSTANCES, not just this one. `agentPresence` is per-process:
 * with two gateway tasks and a single agent, every customer served by the OTHER
 * task saw `0` and was shown "our agents are offline right now" plus the phone
 * fallback — while that agent sat idle. Production runs one task today, so this
 * is a bug that would appear the moment it is scaled, silently.
 *
 * The Redis set is the shared truth (`online` on connect, `offline` on
 * disconnect and sign-out). Falls back to the local count when Redis is not
 * configured, which is the single-instance dev setup where the two agree.
 */
function broadcastAgentPresence(io: import('socket.io').Server, deps?: ConnectionDeps): void {
  const local = agentPresence.distinctOnline();
  const store = deps?.presenceStore;
  if (!store?.onlineCount) {
    io.emit(SOCKET_EVENTS.agentsPresence, { count: local });
    return;
  }
  void store
    .onlineCount()
    .then((shared) => {
      // Never report FEWER than this instance can see: a Redis hiccup must not
      // tell a customer nobody is there when somebody demonstrably is.
      io.emit(SOCKET_EVENTS.agentsPresence, { count: Math.max(shared, local) });
    })
    .catch(() => io.emit(SOCKET_EVENTS.agentsPresence, { count: local }));
}

/** Diagnostic snapshot — wired to GET /debug/presence in index.ts. */
export function getAgentPresenceSnapshot() {
  return agentPresence.snapshot();
}

/**
 * The `Id` claim in a Yiji-issued session token, and nothing else we trust.
 *
 * Their token is `{ Id, role[], Brand, Restaurant, exp, iss: 'SecureApi' }`,
 * signed with THEIR secret. We cannot verify that signature and do not try:
 * the id is treated as a lookup key, never as proof of anything.
 */
interface YijiSessionClaims {
  Id?: unknown;
  iss?: unknown;
  exp?: unknown;
}

/** Read a JWT payload without verifying it. Null if it is not a JWT at all. */
function peekPayload(token: string): YijiSessionClaims | null {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as YijiSessionClaims;
  } catch {
    return null;
  }
}

/**
 * Turn whatever the widget was opened with into customer claims.
 *
 * TWO KINDS OF TOKEN ARRIVE HERE, and the difference is not the customer's
 * problem:
 *
 *   1. OURS — minted by `/walk-in/session` or by an integrator holding the
 *      shared secret. Verified cryptographically; carries `phone` directly.
 *   2. YIJI'S — the customer's own app session token, forwarded unchanged when
 *      they open the chat from inside the Yiji app. Signed with Yiji's secret,
 *      carries a user `Id` and NO phone number.
 *
 * The second used to be a dead end: the signature is unverifiable here and the
 * phone is absent, so the chat sat on "Connecting…" for ever while the gateway
 * logged `invalid signature`. The fix is not to trust their token — it is to
 * stop needing to. `GET /api/User/GetUserById/{id}` answers with the phone,
 * name and email, called with OUR service credential.
 *
 * WHY THAT IS SOUND. The id is an opaque lookup key, and the lookup is
 * authenticated as us. A forged `Id` therefore resolves to whichever real
 * customer owns it — the same exposure the QR walk-in already accepts by
 * design, where anyone may type any phone number. It grants no more than that:
 * `walk_in: true` on the resulting session means no history is replayed, so a
 * guessed id cannot read a stranger's past conversations.
 *
 * Ours is tried FIRST so the common path costs nothing, and so a token that is
 * ours-but-expired reports that honestly instead of being re-read as a Yiji id.
 */
export async function resolveCustomerClaims(
  token: string,
  verifier: CustomerVerifier,
  yijiUsers: YijiUserReader | null,
  logger: Logger,
): Promise<CustomerClaims> {
  try {
    return await verifier.verify(token);
  } catch (ourError) {
    /* Only a SIGNATURE failure is worth a second look. A malformed token, an
       expired one of ours, or a missing phone are all answered correctly by the
       first attempt, and re-reading them as Yiji ids would replace a precise
       message with a vague one. */
    const looksForeign =
      ourError instanceof CustomerTokenError && /invalid signature/i.test(ourError.message);
    const peeked = looksForeign ? peekPayload(token) : null;
    const yijiId = typeof peeked?.Id === 'string' ? peeked.Id.trim() : '';
    if (!yijiId || !yijiUsers) throw ourError;

    /* Their own expiry still applies. We cannot verify the signature, but an
       expired session is expired whoever issued it, and honouring `exp` costs
       one comparison. */
    if (typeof peeked?.exp === 'number' && peeked.exp * 1000 < Date.now()) {
      throw new CustomerTokenError('token invalid: jwt expired');
    }

    const profile = await yijiUsers(yijiId).catch((err: unknown) => {
      // Yiji being down must not read as "your token is bad" — those need
      // opposite responses from whoever is looking at the log.
      logger.warn({ yijiId, err: String(err) }, 'yiji user lookup failed');
      return null;
    });
    if (!profile) throw ourError;

    logger.info({ yijiId }, 'resolved a Yiji app session by user lookup');
    return CustomerClaims.parse({
      vendor_id: DEFAULT_VENDOR_ID,
      customer_id: profile.id,
      /*
       * `05…`, not the `+9665…` Yiji returns.
       *
       * Contacts are matched by exact phone equality and every stored number is
       * `05…`, so signing the raw E.164 string creates a SECOND contact for a
       * customer who already exists — losing their order history, which is the
       * whole point of identifying them. Caught by reading the contacts table
       * after the first end-to-end run, not from the code.
       */
      phone: normalizePhone(profile.phone),
      /*
       * AND THE NAME IN THE SAME SHAPE, when the name IS the number.
       *
       * Yiji's `fullName` is frequently the customer's own number — often
       * `+966564490993 - +966564490993` — so the name column filled up with a
       * spelling the phone column beside it had already been fixed to avoid.
       * On live production 44 of 77 contacts read that way, disagreeing with
       * their own phone on the same row (owner, 2026-10-01).
       *
       * NOT EVEN IN THE CANONICAL SHAPE (owner, 2026-10-07): a name that is
       * only a number is no name at all, because the number is already in
       * `phone`. `cleanContactName` drops it (and a trailing ` - +966…` after a
       * real name), so the contact is created nameless and an agent can type
       * the real one. `upsertContact` applies the same rule to every claim.
       */
      ...(cleanContactName(profile.name) ? { name: cleanContactName(profile.name) } : {}),
      ...(profile.email ? { email: profile.email } : {}),
      /*
       * NOT a walk-in. This customer arrived through the Yiji app and their id
       * was confirmed by Yiji's own user lookup, which is stronger proof than
       * a number typed at a counter.
       *
       * It matters twice over: `acquisition_channel` records `app` rather than
       * `walk_in`, and the session resumes the customer's existing thread. The
       * history guard that `walk_in: true` would buy is redundant here — the
       * contact always carries an `external_customer_id`, and the resume rule
       * (`!walkIn || contactExternalId`) already admits it on that basis.
       */
      walk_in: false,
    });
  }
}

export function registerConnection(deps: ConnectionDeps): void {
  const { io, directus, directusUrl, verifier, logger } = deps;
  const yijiUsers = deps.yijiUsers ?? null;

  // --- Auth middleware: validate token, onboard, attach socket.data ---
  io.use(async (socket, next) => {
    const auth = socket.handshake.auth as {
      kind?: string;
      token?: string;
      /**
       * Set by a widget that knows conversations are created on first message
       * (see ensureConversation). A widget WITHOUT it is an older bundle whose
       * send() refuses to fire until it holds a conversation id — so for that
       * client the conversation is still created here at handshake, exactly as
       * before, or a fresh visitor could never send anything.
       *
       * The widget bundle is not part of the ECS deploy: it is served from a
       * host of its own (locally, or a CDN in production) and updates on its
       * own schedule. The gateway therefore cannot assume the two roll out
       * together, and this flag is how it tells which widget it is talking to.
       */
      lazyConversation?: boolean;
      /**
       * The conversation this device opened earlier, offered back by the
       * widget. Honoured only for an unverified walk-in, and only after the
       * database confirms it is this contact's live thread.
       */
      resumeConversationId?: unknown;
    };
    const data = socket.data as SocketData;
    try {
      if (auth.kind === 'agent') {
        if (!auth.token) throw new Error('missing token');
        const agent = await validateAgentToken(directusUrl, auth.token);
        if (!agent) throw new Error('invalid agent token');
        data.kind = 'agent';
        data.agentId = agent.id;
        data.agentRole = agent.role;
        data.agentPrivileges = agent.privileges;
        /* Read from admin access, never the role name; fails closed. */
        data.agentSuperuser = !!(await tokenHasAdminAccess(directusUrl, auth.token));
        return next();
      }
      // Default: customer (widget)
      if (!auth.token) throw new CustomerTokenError('missing token');
      const claims = await resolveCustomerClaims(auth.token, verifier, yijiUsers, logger);
      const vendor = await directus.resolveVendor(claims.vendor_id);
      if (!vendor) throw new CustomerTokenError('unknown or inactive vendor');
      const contact = await directus.upsertContact(vendor.id, claims);
      data.kind = 'customer';
      data.vendorId = vendor.id;
      data.platformVendorId = claims.vendor_id;
      data.vendorColors = vendor.colors;
      data.vendorName = vendor.name;
      data.contactId = contact.id;
      data.contactName = contact.name;
      data.contactPhone = contact.phone;
      data.contactIsNew = contact.isNew;
      data.contactExternalId = contact.externalCustomerId;
      /* Carried from the token so a conversation created later in the handshake
         still records which order the customer is asking about. */
      data.orderId = claims.order_id ?? null;
      if (contact.promoted) {
        // Worth a line in the log: this is the moment an anonymous walk-in
        // became a named customer, and it is otherwise invisible.
        logger.info(
          { contactId: contact.id, externalCustomerId: contact.externalCustomerId },
          'walk-in contact promoted to a registered Yiji customer',
        );
      }
      data.walkIn = claims.walk_in === true;

      /*
       * NO conversation is created here.
       *
       * This used to create one during the handshake, so merely OPENING the
       * widget wrote a row — whether or not the visitor ever typed anything.
       * For a walk-in that is doubly bad, because `createWalkInConversation`
       * always creates rather than reusing: one customer scanning a QR code
       * twice, or reloading the page, produced two threads bearing the same
       * phone number and no messages. The agent inbox then shows the same
       * person twice, one of them empty, and there is no way to tell which is
       * the real conversation.
       *
       * A conversation now begins when the customer says something. See
       * `ensureConversation`. A returning, non-walk-in customer still resumes
       * their existing thread, so their history is attached to the first
       * message — resolved BELOW for the seed, without creating anything.
       */
      if (auth.lazyConversation === true) {
        if (!data.walkIn || data.contactExternalId) {
          // An identified customer, through the app or a walk-in by a number
          // the app has since claimed, resumes their live thread for the seed;
          // nothing is created. The known walk-in used to skip this, so the
          // history rule below (which already allowed it) never had an id to
          // act on, and a returning customer saw an empty panel.
          const existing = await directus.findLiveConversation(vendor.id, contact.id);
          if (existing) {
            data.conversationId = existing.id;
            data.conversationCreated = false;
            /* Carried so `ready` can tell the widget NOT to greet a customer an
               agent has already written to (owner, 2026-10-05). */
            data.conversationInitiatedBy = existing.initiatedBy;
          }
        } else {
          /*
           * An UNVERIFIED walk-in never resumes by phone: a typed number is
           * not proof, and the thread that number owns may be somebody else's.
           * What it may resume is the thread THIS DEVICE opened. The widget
           * keeps the id it was handed and offers it back, and the gateway
           * accepts it only once the database confirms it is this very
           * contact's live thread. Nobody else was ever given that id, so
           * holding it is the proof the phone number is not.
           *
           * Without this, reloading the page or scanning the code a second
           * time opened another empty thread for the same person: the
           * duplicate the lazy path was meant to end, surviving in exactly
           * this case.
           */
          const offered = deviceConversationId(auth.resumeConversationId);
          if (offered) {
            const own = await directus.findResumableConversation(vendor.id, contact.id, offered);
            if (own) {
              data.conversationId = own;
              data.conversationCreated = false;
              data.resumedByDevice = true;
            }
          }
        }
      } else {
        // Old widget: it cannot send without an id, so give it one now. This
        // keeps a stale bundle working; it also keeps the duplicate-thread
        // behaviour for walk-ins on that bundle, which is why updating the
        // widget host is part of finishing this fix, not optional.
        const conv = data.walkIn
          ? await directus.createWalkInConversation(
              vendor.id,
              contact.id,
              claims.phone ?? '',
              !!contact.externalCustomerId,
              claims.order_id ?? null,
            )
          : await directus.findOrCreateConversation(vendor.id, contact.id, claims.order_id ?? null);
        data.conversationId = conv.id;
        data.conversationCreated = conv.created;
        /* A fresh thread made for an old widget is a new session too; the
           welcome follows its first message (owner, 2026-10-06). */
        if (conv.created) data.welcomePending = true;
      }
      return next();
    } catch (err) {
      // Surface the REAL cause. Directus SDK rejects with a non-Error object
      // ({ errors: [{ message }] }), which the old `instanceof Error` check
      // swallowed into a useless "unauthorized" — hiding e.g. a failing vendor
      // lookup (bad svc token / Directus unreachable) behind a generic message.
      const msg = extractAuthError(err);
      logger.warn({ kind: auth.kind, err: msg }, 'connection rejected');
      return next(new Error(msg));
    }
  });

  io.on('connection', (socket) => {
    const data = socket.data as SocketData;
    if (data.kind === 'customer') void onCustomerConnect(socket, deps);
    else if (data.agentId) {
      void onAgentConnect(socket, deps);
      /*
       * The LOCAL map takes the same role gate as the shared registry below.
       *
       * Gating only the Redis set left this half of presence wrong: the count
       * broadcast to customers is `max(shared, local)`, and `/debug/presence`
       * reports this map alone — so an Administrator with the agent portal open
       * still made the widget promise somebody was available, and still showed
       * up as online to anyone diagnosing it. Verified against production after
       * v1.15.7: the shared set correctly omitted them, this map did not.
       *
       * Removal needs no matching gate: `agentPresence.remove` returns false
       * for a socket it never mapped, so a non-routable account disconnects
       * without a grace timer or a stray broadcast.
       *
       * add() returns true only for a brand-new agent (not a tab dup or a
       * reconnect inside the grace window) — that's the only case worth
       * broadcasting.
       */
      if (isRoutable(data) && agentPresence.add(socket.id, data.agentId)) {
        broadcastAgentPresence(io, deps);
        /* A brand-new arrival (not a reload or a second tab): the oldest chat
           waiting in the pool, if any, goes to them - one at a time. */
        const arrivingAgentId = data.agentId;
        void offerNextWaiting(arrivingAgentId, deps).catch((err: unknown) =>
          deps.logger.warn({ err, agentId: arrivingAgentId }, 'pool offer failed'),
        );
      }
      /*
       * Publish to the shared registry so the workers service can route to this
       * agent — but ONLY for a role that may actually be handed a chat.
       *
       * "Idle" has to mean idle ON THE FLOOR (owner, 2026-09-14). This used to
       * record every valid Directus token that completed the handshake, so an
       * Administrator or WeCare Admin reading the agent portal was published as
       * an available agent. Routing itself never picked them — `agentsByLoad`
       * filters by role — but the shared set is also what tells a CUSTOMER how
       * many agents are available, so a manager with the tab open made the
       * widget claim somebody was there to answer when nobody was.
       *
       * The handshake stays open to them on purpose: a WeCare Admin still needs
       * realtime in the agent portal to watch the queue. They are simply not
       * counted as staff waiting for a chat.
       *
       * Fire-and-forget: presence is a routing hint, and failing to record it
       * must never stop an agent connecting.
       */
      if (isRoutable(data)) {
        void deps.presenceStore?.online(data.agentId).catch(() => undefined);
      }
    }

    registerHandlers(socket, deps);

    socket.on('disconnect', () => {
      if (data.kind === 'customer' && data.vendorId) {
        const online = removePresence(data.vendorId, socket.id);
        io.to(rooms.vendor(data.vendorId)).emit(SOCKET_EVENTS.presenceUpdate, {
          vendorId: data.vendorId,
          online,
        });
      } else if (data.kind === 'agent') {
        // Transport-level disconnect: schedule a grace timer. If a reload
        // reconnects within OFFLINE_GRACE_MS, the timer is cancelled and we
        // never broadcast offline → no flicker.
        const leavingAgentId = data.agentId;
        agentPresence.remove(socket.id, false, () => {
          if (leavingAgentId) {
            /* Ordering, reclaim and Busy rules live in `agentLeftThisGateway`;
               it also refuses to mark them offline while another gateway task
               still holds one of their sockets. */
            void agentLeftThisGateway(leavingAgentId, deps).catch((err: unknown) =>
              logger.warn({ err, agentId: leavingAgentId }, 'agent offline handling failed'),
            );
          } else {
            // No agentId to remove from the shared registry, but the local count
            // still changed, so the announcement must still go out. Moving the
            // broadcast inside the branch above without this would have left
            // that case silent.
            broadcastAgentPresence(io, deps);
          }
        });
      }
    });
  });
  logger.info('connection handlers registered');
}

/**
 * IS THIS AGENT STILL CONNECTED TO ANOTHER GATEWAY TASK? (owner, 15 Dec 2026)
 *
 * Prod runs two socket-gateway tasks. A tab that drops and reconnects can land
 * on the OTHER task. The first task's local count then hits zero and, after
 * the grace, it removed the agent from the SHARED presence set - although the
 * agent was connected and working. The other task re-added them only at its
 * next heartbeat (up to 45 s), and routing skipped a working agent in that
 * window: a chat at 10:10:39 went to an offline agent while Nada was replying.
 *
 * `fetchSockets` asks every task through the Redis adapter. Only REMOTE
 * sockets count: the caller has already decided about its own. If the
 * question fails (adapter timeout), we answer false - the old behaviour - and
 * the other task's heartbeat still restores the truth.
 */
export async function hasAgentSocketElsewhere(
  io: Server,
  agentId: string,
  logger?: Pick<Logger, 'warn'>,
): Promise<boolean> {
  try {
    const sockets = await io.in(rooms.agent(agentId)).fetchSockets();
    return sockets.some((s) => !io.sockets.sockets.has(s.id));
  } catch (err) {
    logger?.warn({ err, agentId }, 'could not ask the other gateway tasks about an agent');
    return false;
  }
}

/**
 * The agent's last socket on THIS task is gone (grace expired). Offline for
 * everyone - unless another task still holds one of their sockets.
 *
 * Order: leave the shared registry FIRST, announce SECOND (broadcasting first
 * re-announced them, as `broadcastAgentPresence` floors at the local count).
 * Their open chats get a delayed `reclaim` (the job re-checks presence when it
 * runs, so a reload costs nobody a chat), and a Busy stretch is closed if they
 * stay gone. Returns true when the agent was marked offline.
 */
export async function agentLeftThisGateway(
  agentId: string,
  deps: ConnectionDeps,
): Promise<boolean> {
  const { io, logger } = deps;
  if (await hasAgentSocketElsewhere(io, agentId, logger)) {
    // Refresh their score too, so the shared set is right NOW, not at the
    // other task's next heartbeat.
    await deps.presenceStore?.online(agentId).catch(() => undefined);
    logger.info({ agentId }, 'agent still connected on another gateway task - kept online');
    broadcastAgentPresence(io, deps);
    return false;
  }
  // They may have come back to THIS task while the question was in flight.
  if (agentPresence.socketsForUser(agentId).length > 0) return false;
  await (deps.presenceStore?.offline(agentId) ?? Promise.resolve()).catch(() => undefined);
  broadcastAgentPresence(io, deps);
  void reclaimConversationsOf(agentId, deps).catch((err: unknown) =>
    logger.warn({ err, agentId }, 'reclaim scheduling failed'),
  );
  endBusyIfStillGone(agentId, deps);
  return true;
}

/** How long a gone agent may stay Busy before the stretch is closed. */
export const BUSY_OFFLINE_WAIT_MS = 2 * 60_000;

/**
 * A SIGNED-OUT AGENT IS NOT BUSY (owner, 2026-10-13).
 *
 * Pressing Log out already ends a Busy stretch. Closing the browser, shutting
 * the PC or losing the network did not, so the report counted the whole time
 * the agent was away - overnight included - as busy time.
 *
 * Called once the agent's last socket has been gone for the presence grace.
 * Waits BUSY_OFFLINE_WAIT_MS more (a reload or a short Wi-Fi drop must not end
 * it), then - if they are back on NO gateway instance - closes the stretch AT
 * THE MOMENT THEY LEFT, so none of the away time counts.
 */
export function endBusyIfStillGone(
  agentId: string,
  deps: Pick<ConnectionDeps, 'directus' | 'logger' | 'presenceStore'>,
  waitMs: number = BUSY_OFFLINE_WAIT_MS,
): void {
  const leftAt = new Date().toISOString();
  const timer = setTimeout(() => {
    void (async () => {
      if (agentPresence.socketsForUser(agentId).length > 0) return;
      if (await deps.presenceStore?.isOnline?.(agentId)) return;
      const closed = await deps.directus.endBusy(agentId, leftAt);
      if (closed > 0) {
        deps.logger.info({ agentId, leftAt }, 'busy ended - the agent went offline');
      }
    })().catch((err: unknown) =>
      deps.logger.warn({ err, agentId }, 'ending busy for an offline agent failed'),
    );
  }, waitMs);
  timer.unref?.();
}

/**
 * The conversation for this customer socket, created on FIRST USE.
 *
 * Creating it at handshake meant opening the widget was enough to produce a
 * row. A walk-in visitor who scanned the QR code twice — or simply reloaded —
 * got two threads under one phone number, one of them holding nothing but its
 * own system note, and the agent inbox showed the customer twice with no way
 * to tell which thread was real.
 *
 * Called from the first write a customer makes, so an empty conversation is
 * never persisted at all. Idempotent per socket: the in-flight promise is
 * cached, so two messages sent in the same tick share one creation instead of
 * racing to make two.
 */
/**
 * The conversation id a widget offers back, or null if it is not even shaped
 * like one. The shape check only keeps junk off the query. OWNERSHIP is
 * decided by the database, see `findResumableConversation`.
 */
function deviceConversationId(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(value) ? value : null;
}

async function ensureConversation(socket: Socket, deps: ConnectionDeps): Promise<string> {
  const data = socket.data as SocketData;
  if (data.conversationId) return data.conversationId;
  if (data.conversationPromise) return data.conversationPromise;
  if (!data.vendorId || !data.contactId) throw new Error('socket is not onboarded');

  const { directus, io, producer, logger } = deps;
  const vendorId = data.vendorId;
  const contactId = data.contactId;

  data.conversationPromise = (async () => {
    // A walk-in gets its OWN thread rather than reusing one: the phone was
    // typed by somebody standing in a store, not proven, so it must not open a
    // thread that number already owns.
    const conv = data.walkIn
      ? await directus.createWalkInConversation(
          vendorId,
          contactId,
          data.contactPhone ?? '',
          !!data.contactExternalId,
          data.orderId ?? null,
        )
      : await directus.findOrCreateConversation(vendorId, contactId, data.orderId ?? null);

    data.conversationId = conv.id;
    data.conversationCreated = conv.created;
    /* The customer's first message just CREATED this chat: a new session,
       owed the automatic welcome once that message is in (owner, 2026-10-06).
       A resumed thread (`created: false`) is not — unless the message reopens
       a solved one, which `persistMessage` reports as `sessionStarted`. */
    if (conv.created) data.welcomePending = true;
    await socket.join(rooms.conversation(conv.id));
    // The widget learns its id here rather than at handshake, because until
    // now there was nothing to name.
    socket.emit('conversation:ready', { conversationId: conv.id });

    if (conv.created) {
      // Fires the conversation_created automation trigger (assignment /
      // keyword rules) exactly once, now that the conversation is real.
      await producer
        .conversationCreated(conv.id)
        .catch((err) => logger.warn({ err }, 'conversationCreated enqueue failed'));
      // Agents' inboxes only learn about a conversation once it exists.
      io.to(rooms.agentsAll()).emit(SOCKET_EVENTS.inboxActivity, { conversationId: conv.id });
    }
    return conv.id;
  })();

  try {
    return await data.conversationPromise;
  } catch (err) {
    // Clear the cache so a transient failure does not wedge the socket into
    // never being able to open a conversation again.
    data.conversationPromise = undefined;
    throw err;
  }
}

/**
 * The welcome wording, read once and reused.
 *
 * EVERY new chat session asks for this (since 2026-10-06 the automatic welcome
 * message, `sendAutoWelcome`; before that the `ready` handshake), and the
 * answer changes only when operations edit the row — so reading it each time
 * would add a Directus round-trip to the send path, for a string that is the
 * same all day.
 *
 * TTL rather than forever: an edit has to reach customers without a deploy,
 * which is the whole reason the wording moved out of the widget. Five minutes
 * is the same staleness the portal already accepts for the reply library.
 *
 * A FAILED READ IS CACHED TOO, deliberately — as `{ar: null, en: null}`, which
 * means "use the built-in wording". Retrying on every connection while Directus
 * is unhealthy would turn a missing greeting into a thundering herd against the
 * service the chat itself depends on.
 */
const WELCOME_TTL_MS = 5 * 60_000;
let welcomeCache: { at: number; value: { ar: string | null; en: string | null } } | null = null;

async function cachedWelcome(
  deps: ConnectionDeps,
): Promise<{ ar: string | null; en: string | null }> {
  const now = Date.now();
  if (welcomeCache && now - welcomeCache.at < WELCOME_TTL_MS) return welcomeCache.value;
  /*
   * GUARDED AT THE CALL SITE, not only inside the method.
   *
   * `welcomeTemplates` catches its own query failures, but it is reached
   * through an INJECTED client — and a client that does not have the method at
   * all would throw a TypeError here, before `ready` is ever emitted. That is
   * not hypothetical: it is what the gateway's own test doubles look like, and
   * a partial client in production would mean a chat that never opens because
   * a greeting could not be read.
   *
   * A greeting is never worth failing a handshake over, so anything that goes
   * wrong resolves to "no template" and the widget uses its built-in wording.
   */
  let value: { ar: string | null; en: string | null } = { ar: null, en: null };
  let failed = false;
  try {
    const got = await deps.directus.welcomeTemplates?.();
    if (got) {
      failed = got.failed === true;
      value = { ar: got.ar, en: got.en };
    }
  } catch {
    failed = true;
  }
  /*
   * ONLY A SUCCESSFUL READ IS REMEMBERED (2026-11-03). A failed read used to be
   * cached as "no welcome" for the whole TTL, so one database blip silently
   * skipped the welcome on every new chat for 5 minutes. Now the next chat
   * simply asks again, and the miss is logged.
   */
  if (failed) {
    deps.logger.warn(
      {},
      'welcome template could not be read - this chat gets no welcome; retrying on the next',
    );
    return value;
  }
  welcomeCache = { at: now, value };
  return value;
}

/** Testing seam: drop the cache so a test is not served another test's answer. */
export function resetWelcomeCache(): void {
  welcomeCache = null;
}

/**
 * SEND OPERATIONS' WELCOME AS A REAL MESSAGE (owner, 2026-10-06).
 *
 * After the customer's first message of a session, the "رسالة ترحيب" template
 * goes into the thread looking exactly as if an agent had typed it: an agent
 * bubble for the customer (live and in history) and in the agent portal.
 *
 * STORED AS `sender_type 'agent'` WITH NO `sender_user` — the shared
 * convention (`isAutomatedAgentMessage`) that tells every consumer nobody
 * actually answered: no first-response stamp, no unread reset, no ladder
 * cancel, no idle-close "last word". No new column, so no manual schema step.
 *
 * Called AFTER the customer's message is persisted and broadcast, so the order
 * on every screen is question, then welcome.
 *
 * Best-effort through and through: no template, an inactive row, a failed read
 * or a failed write all end the same way — nothing is sent, the customer still
 * has the widget's built-in opening greeting, and their own message (already
 * delivered) is untouched. A welcome is never worth failing a send over.
 */
async function sendAutoWelcome(
  deps: ConnectionDeps,
  convId: string,
  customer: { name: string | null; firstText: string },
): Promise<void> {
  const { io, directus, logger } = deps;
  try {
    /* The customer's language, from what they just wrote — the same evidence
       idle-close uses. The production row is one bilingual `ar` row, which
       `pickWelcomeTemplate` falls back to for an English writer. */
    const template = pickWelcomeTemplate(
      await cachedWelcome(deps),
      detectLocale([customer.firstText]),
    );
    if (!template) return;
    const content = renderWelcomeTemplate(template, customer.name);
    if (!content) return;
    const saved = await directus.persistMessage({
      conversationId: convId,
      senderType: 'agent',
      // NO senderUser — that absence IS the "automated" marker.
      content,
    });
    const payload: MessageNew = {
      id: saved.id,
      conversationId: convId,
      senderType: 'agent',
      content,
      attachments: [],
      createdAt: saved.createdAt,
      automated: true,
    };
    io.to(rooms.conversation(convId)).emit(SOCKET_EVENTS.messageNew, payload);
    /* `silent`: the customer's message already rang every inbox a moment ago;
       the welcome is not news to an agent and must not beep a second time. */
    io.to(rooms.agentsAll()).emit(SOCKET_EVENTS.inboxActivity, {
      conversationId: convId,
      silent: true,
    });
  } catch (err) {
    logger.warn({ err, convId }, 'auto welcome not sent');
  }
}

async function onCustomerConnect(socket: Socket, deps: ConnectionDeps): Promise<void> {
  const { io, directus, logger } = deps;
  const data = socket.data as SocketData;
  // No conversation is required to connect any more — one is created on the
  // customer's first message (see ensureConversation). A returning customer
  // already has theirs resolved at handshake, so join it for live delivery.
  if (!data.vendorId) return;
  if (data.conversationId) await socket.join(rooms.conversation(data.conversationId));
  await socket.join(rooms.vendor(data.vendorId));
  const online = addPresence(data.vendorId, socket.id);
  io.to(rooms.vendor(data.vendorId)).emit(SOCKET_EVENTS.presenceUpdate, {
    vendorId: data.vendorId,
    online,
  });
  // Tell the widget which conversation it is attached to + vendor branding,
  // the current agent-online count (so it can render the offline fallback on
  // connect without waiting for the next agents:presence pulse), and the
  // contact identity so a returning, named customer is greeted by name.
  socket.emit('ready', {
    // null until the customer sends something. The widget receives the real id
    // on `conversation:ready`, emitted the moment the conversation is created.
    conversationId: data.conversationId ?? null,
    branding: data.vendorColors ?? null,
    // The vendor the customer is actually talking to — the widget's
    // "Powered by" line names them, not the CRM.
    vendorName: data.vendorName ?? null,
    agentsOnline: agentPresence.distinctOnline(),
    contact: { name: data.contactName ?? null, phone: data.contactPhone ?? null },
    isNew: data.contactIsNew ?? true,
    /*
     * NO `welcome` TEMPLATE ON `ready` ANY MORE (owner, 2026-10-06).
     *
     * The opening bubble is the widget's own built-in greeting again, "exactly
     * as we had before". Operations' template is now SENT as a real message
     * after the customer's first message (`sendAutoWelcome`). Leaving it here
     * too would make a not-yet-updated widget bundle — it is hosted apart from
     * this deploy — show the same template twice: once as its opening bubble,
     * once as the message.
     */
    /*
     * DO NOT GREET A CUSTOMER AN AGENT HAS ALREADY WRITTEN TO (owner,
     * 2026-10-05).
     *
     * Sent as a fact about the conversation rather than as an instruction,
     * because the widget already owns every other decision about which
     * greeting a customer gets; moving this one into the gateway would split
     * that rule across two services.
     *
     * Undefined on a fresh session — there is no conversation yet, so nobody
     * has written anything, and the greeting is exactly right.
     */
    agentInitiated: data.conversationInitiatedBy === 'agent',
  });

  /*
   * The customer's most recent order id, for the WhatsApp fallback.
   *
   * SENT AFTER `ready`, DELIBERATELY. Yiji answers `GetOrderByUser` with every
   * order the customer has ever placed — 2.1 MB and 792 rows for a real
   * customer measured on production — and awaiting that before `ready` would
   * put a slow third-party call in front of the handshake. That is exactly how
   * this widget came to sit on "Connecting…" before; the chat must open first
   * and the prefill catch up.
   *
   * Best-effort in every direction: no Yiji id, no reader, an error or no
   * orders all end the same way — the WhatsApp link simply carries no order
   * line, which is what it does today.
   */
  const externalId = data.contactExternalId;
  const platformVendorId = data.platformVendorId;
  if (externalId && platformVendorId && deps.latestOrderLookup) {
    void (async () => {
      try {
        const orderId = await deps.latestOrderLookup!(platformVendorId, externalId);
        if (orderId) socket.emit(SOCKET_EVENTS.customerLatestOrder, { orderId });
      } catch (err) {
        logger.warn({ err, externalId }, 'latest order lookup failed');
      }
    })();
  }
  // Seed the existing thread so a returning customer (or a reconnect) sees their
  // history instead of a blank panel. Best-effort: a failure just means no seed.
  // CUSTOMER-side view is capped to the last 7 days by request: a months-long
  // relationship stays in the system and fully visible to agents, but the
  // widget only replays the recent week.
  //
  // A WALK-IN session replays nothing, and the conversation it was just given
  // is empty anyway — this is belt and braces. The phone was typed by somebody
  // in a store, not proven, so history is not theirs to be shown even if a
  // future change made this conversation resumable.
  /*
   * History replay: withheld from an UNVERIFIED walk-in, allowed once known.
   *
   * The rule was "never for a walk-in", because a typed phone is not proof and
   * replaying a stranger's chat to whoever guessed a number is the worst case.
   * That still holds for an unknown contact. But a contact we have identified
   * through the Yiji app is not a guess any more, and withholding their own
   * history from them is just a worse product.
   *
   * The third case is the thread this device itself opened (`resumedByDevice`):
   * the messages replayed are the ones this device sent, to the device that
   * sent them.
   */
  if ((!data.walkIn || data.contactExternalId || data.resumedByDevice) && data.conversationId) {
    try {
      /*
       * NO TIME WINDOW.
       *
       * This used to replay only the last 7 days, which quietly broke the one
       * recovery path a customer has. Nothing notifies a customer that an agent
       * replied while they were away (`customer-push` is built but has no Yiji
       * endpoint to call yet), so reopening the widget is how they find the
       * answer — and a reply to a question asked eight days ago was hidden from
       * them by this line while the agent could still see it in the same
       * thread. The reported symptom is exactly that shape.
       *
       * Only a LIVE thread ever reaches here: both resume paths above go
       * through `findLiveConversation` / `findResumableConversation`, and a
       * closed thread is forgotten by the widget (`onClosed`). So this cannot
       * drag a finished conversation back into view.
       *
       * Unbounded in time is not unbounded in size — `loadConversationMessages`
       * still caps at 200 messages.
       */
      const history = await directus.loadConversationMessages(data.conversationId);
      if (history.length > 0) {
        socket.emit('messages:history', { conversationId: data.conversationId, messages: history });
      }
    } catch (err) {
      logger.warn({ err }, 'failed to load conversation history');
    }
  }
  // A conversation created at HANDSHAKE (old-widget path) fires its automation
  // trigger here; one created lazily fires it inside ensureConversation. Both
  // paths fire it exactly once, at the moment the conversation comes to exist.
  if (data.conversationCreated && data.conversationId) {
    await deps.producer
      .conversationCreated(data.conversationId)
      .catch((err) => logger.warn({ err }, 'conversationCreated enqueue failed'));
  }
}

async function onAgentConnect(socket: Socket, { directus }: ConnectionDeps): Promise<void> {
  const data = socket.data as SocketData;
  if (!data.agentId) return;
  await socket.join(rooms.agent(data.agentId));
  await socket.join(rooms.agentsAll());
  const ids = await directus.listAgentConversationIds(data.agentId);
  for (const id of ids) await socket.join(rooms.conversation(id));
}

function registerHandlers(socket: Socket, deps: ConnectionDeps): void {
  const { io, directus, producer, logger } = deps;
  const attachmentPolicy = deps.attachmentPolicy ?? DEFAULT_ATTACHMENT_POLICY;
  const rateLimit = deps.rateLimit ?? DEFAULT_RATE_LIMIT;
  const data = socket.data as SocketData;
  // One token bucket per socket — throttles inbound write events (message:send,
  // note:add) to a burst + sustained rate.
  const writeBucket = createTokenBucket(rateLimit.capacity, rateLimit.refillPerSec);
  // Attachments get their own, smaller-but-independent budget — see the note in
  // the `attachment:upload` handler.
  const uploadBucket = createTokenBucket(10, 1);

  // Explicit logout signal from an agent. We mirror the disconnect cleanup
  // up-front so the host-page "agents online" pill flips immediately —
  // before the transport close even reaches us (which on some networks is
  // delayed by tens of seconds, especially if the browser is in the middle
  // of navigating away from the route). Then we close the socket ourselves
  // so further events from this socket are dropped.
  socket.on(SOCKET_EVENTS.agentLogout, async (payload?: { handover?: unknown }) => {
    if (data.kind !== 'agent' || !data.agentId) return;
    const userId = data.agentId;
    /* "Hand them over and sign out" (owner, 29 Nov 2026). Absent - an older
       portal, or Sign out with no open chats - keeps the 90 s grace period. */
    const handover = payload?.handover === true;
    // Disconnect every socket we hold for this user, not just the one
    // that emitted the event. Reasoning: development HMR (and an
    // occasional flaky network) can leave orphan sockets registered to
    // the same agentId — the agent's most recent tab logs out, but
    // refCount stays > 0 because an orphan still holds a slot, so the
    // customer page would keep showing "online" until the orphan times
    // out via Engine.IO ping (~25–45s). Production note: signing out of
    // one device also ends sessions for that same agent's other devices.
    // That's intentional — a logout is "this agent is leaving" rather
    // than "this tab is leaving" — but if you ever want per-device
    // logout you'd narrow this loop to `[socket.id]`.
    /*
     * SIGN-OUT CLOSES THIS TAB ONLY (owner, 29 Nov 2026: Nada's messages "not
     * getting sent", then sent twice later).
     *
     * This closed EVERY socket of the user, on the old idea that a sign-out is
     * "this agent is leaving". Sessions are per TAB now (sessionStorage), so
     * the other tabs were still signed in - but their sockets had been closed
     * by the SERVER, and Socket.IO does not reconnect after a server-side
     * disconnect. Those tabs looked alive, queued every reply they were given,
     * and flushed them (twice, after a re-send) whenever they reconnected.
     *
     * Now only the socket that signed out goes. The agent is offline - reclaim,
     * Busy ended, presence broadcast - only when that was their LAST socket,
     * which `remove` reports.
     */
    const sidsForUser = [socket.id];
    logger.info(
      { userId, sockets: agentPresence.socketsForUser(userId).length },
      'agent:logout - closing the signing-out tab',
    );
    let presenceWasDropped = false;
    for (const sid of sidsForUser) {
      if (agentPresence.remove(sid, true, () => undefined)) presenceWasDropped = true;
      io.sockets.sockets.get(sid)?.disconnect(true);
    }
    /* A tab of theirs still open on ANOTHER gateway task means they have not
       left: no Busy end, no offline, no reclaim (see hasAgentSocketElsewhere). */
    if (presenceWasDropped && (await hasAgentSocketElsewhere(io, userId, logger))) {
      presenceWasDropped = false;
      logger.info({ userId }, 'agent:logout - still signed in on another gateway task');
    }
    /* Signing out ends a Busy stretch - when the person has actually left,
       i.e. this was their last tab. */
    if (presenceWasDropped) {
      void Promise.resolve()
        .then(() => directus.endBusy(userId))
        .catch(() => undefined);
    }
    if (presenceWasDropped) {
      /*
       * CLEAR THE SHARED REGISTRY *BEFORE* ANNOUNCING, or the announcement is
       * wrong.
       *
       * `broadcastAgentPresence` reads the Redis set (so the count is right
       * across gateway instances) and floors it at this process's own count.
       * Removing the agent afterwards meant the broadcast still saw them
       * present: a customer watching the chat was told agents were online for
       * as long as the panel stayed open, and only saw "offline" after closing
       * and reopening it — which is exactly what was reported.
       *
       * Awaited, not fire-and-forget: the ORDER is the fix.
       */
      await deps.presenceStore?.offline(userId).catch(() => undefined);
      broadcastAgentPresence(io, deps);
      /*
       * SCHEDULE THE RECLAIM HERE TOO — the disconnect path cannot.
       *
       * This handler removes the presence itself (`immediate = true`) and then
       * closes the sockets. By the time the transport `disconnect` fires,
       * `agentPresence.remove` finds no mapping for that socket and returns
       * false WITHOUT running its callback — which is where the reclaim is
       * scheduled. So an agent who signed out properly, the exact case the
       * owner asked about, was the one case that never handed its chats on.
       *
       * Proven by an end-to-end probe on staging: the logout was logged, no
       * reclaim was scheduled, and the conversation was still owned by the
       * signed-out agent 105 seconds later.
       */
      void reclaimConversationsOf(userId, deps, { immediate: handover }).catch((err: unknown) =>
        logger.warn({ err, agentId: userId }, 'reclaim scheduling failed after logout'),
      );
      /*
       * A SIGN-OUT MUST LEAVE THE SHARED REGISTRY TOO.
       *
       * This path only ever cleared the in-process tracker, so an agent who
       * clicked "sign out" stayed in Redis until the TTL swept them — up to 90
       * seconds during which routing could still hand them a new chat, and
       * during which a reclaim would conclude they were still signed in and
       * leave their conversations with them.
       *
       * The transport close that follows `disconnect(true)` also schedules the
       * reclaim for their open chats; doing it here as well would be redundant.
       */
    }
  });

  socket.on(SOCKET_EVENTS.messageSend, async (raw: unknown) => {
    if (!writeBucket.tryRemove())
      return socket.emit(SOCKET_EVENTS.error, {
        code: 'rate_limited',
        message: 'too many messages, slow down',
      });
    const parsed = MessageSend.safeParse(raw);
    if (!parsed.success)
      return socket.emit(SOCKET_EVENTS.error, { code: 'bad_payload', message: 'invalid message' });
    const { conversationId: requestedId, content, attachments, clientMsgId } = parsed.data;
    let conversationId = requestedId;

    if (data.kind === 'customer') {
      /*
       * A customer's FIRST message is what brings the conversation into
       * existence, so at this point there may be nothing to compare against.
       * The widget sends whatever id it was given — null on a fresh session —
       * and the server decides. That keeps the IDOR guard below meaningful
       * while allowing the id to be unknown to the client.
       */
      try {
        conversationId = await ensureConversation(socket, deps);
      } catch (err) {
        logger.error({ err }, 'could not open a conversation');
        return socket.emit(SOCKET_EVENTS.error, {
          code: 'conversation_unavailable',
          message: 'could not open a conversation',
        });
      }
      // IDOR guard: a customer socket is bound to exactly ONE conversation.
      // Never let a client-supplied id target another customer's conversation —
      // that would be cross-tenant message injection. A client that names a
      // DIFFERENT conversation than the one it owns is refused; one that names
      // none (a fresh session) simply gets its own.
      if (requestedId && requestedId !== conversationId) {
        return socket.emit(SOCKET_EVENTS.error, {
          code: 'forbidden',
          message: 'conversation not accessible',
        });
      }
    }

    // An AGENT always names the conversation: they act on the shared inbox and
    // nothing else can resolve which thread they mean. Only a customer's first
    // message is allowed to arrive without one.
    if (!conversationId) {
      return socket.emit(SOCKET_EVENTS.error, {
        code: 'bad_payload',
        message: 'conversationId is required',
      });
    }
    const convId: string = conversationId;
    try {
      /*
       * THE CONVERSATION MUST EXIST BEFORE WE WRITE TO IT.
       *
       * A customer socket is pinned to one thread and guarded above. An agent
       * names the thread — they work a shared inbox — and that id went straight
       * to `persistMessage` with the gateway's own unscoped service token, with
       * nothing checking it resolved to anything real. A stale id in a client's
       * state, or a crafted payload from any of the many people holding an agent
       * token, wrote into whatever it named.
       *
       * Existence is the check the service token can honestly make. WHO may
       * reply is enforced by Directus on the agent's own token everywhere else;
       * this closes the gap where the gateway's token was doing the writing.
       */
      if (data.kind === 'agent') {
        const exists = await directus.getConversationStatus(convId);
        if (exists === null) {
          logger.warn({ convId, agentId: data.agentId }, 'agent named an unknown conversation');
          return socket.emit(SOCKET_EVENTS.error, {
            code: 'conversation_unavailable',
            message: 'that conversation no longer exists',
          });
        }
        /* FIRST REPLY WINS A WAITING CHAT (owner, 6 Dec 2026) - see reply-claim.ts. */
        const store = deps.presenceStore;
        if (data.agentId && isRoutable(data) && store?.claimReply && store.peekReplyClaim) {
          const owner = await directus.getConversationOwner(convId).catch(() => undefined);
          const takenBy = await replyRefusedBy(
            {
              claimReply: store.claimReply.bind(store),
              peekReplyClaim: store.peekReplyClaim.bind(store),
            },
            convId,
            data.agentId,
            owner,
          );
          if (takenBy) {
            const name =
              (await directus
                .activeStaffUsers([takenBy])
                .then((u) => u[0]?.name)
                .catch(() => null)) ?? 'Another agent';
            logger.info(
              { convId, agentId: data.agentId, takenBy },
              'reply refused: chat already taken',
            );
            return socket.emit(SOCKET_EVENTS.error, {
              code: 'conversation_taken',
              message: `${name} already took this chat. Your reply was not sent.`,
            });
          }
        }
      }
      // Attachment validation (MIME allow-list + size cap) before persisting.
      if (attachments && attachments.length > 0) {
        const metas = await directus.getFilesMeta(attachments);
        const check = validateAttachments(attachments, metas, attachmentPolicy);
        if (!check.ok) {
          logger.warn({ conversationId, reason: check.reason }, 'attachment rejected');
          return socket.emit(SOCKET_EVENTS.error, {
            code: 'attachment_rejected',
            message: check.reason ?? 'attachment not allowed',
          });
        }
      }
      const senderType = data.kind === 'agent' ? 'agent' : 'customer';
      const saved = await directus.persistMessage({
        conversationId: convId,
        senderType,
        senderUser: data.kind === 'agent' ? data.agentId : undefined,
        senderContact: data.kind === 'customer' ? data.contactId : undefined,
        content,
        attachments,
        ...(data.kind === 'agent' && parsed.data.origin ? { origin: parsed.data.origin } : {}),
      });
      const payload: MessageNew = {
        id: saved.id,
        conversationId: convId,
        senderType,
        content,
        attachments: attachments ?? [],
        createdAt: saved.createdAt,
        clientMsgId,
        // Lets the portal offer Edit/Delete on the agent's OWN live replies (EMA-33).
        ...(data.kind === 'agent' && data.agentId ? { senderUserId: data.agentId } : {}),
      };
      io.to(rooms.conversation(convId)).emit(SOCKET_EVENTS.messageNew, payload);
      // Signal every agent inbox to refresh (covers conversations they haven't joined).
      /* `senderType` lets the portal raise its new-chat alert for a CUSTOMER
         message only, never an agent's own reply (owner, 2026-10-13). No
         content travels here: this room reaches every agent, including ones
         who may not read this chat - the portal reads the preview itself. */
      io.to(rooms.agentsAll()).emit(SOCKET_EVENTS.inboxActivity, {
        conversationId: convId,
        senderType,
      });

      /*
       * THE AUTOMATIC WELCOME, ONCE PER SESSION (owner, 2026-10-06).
       *
       * Two ways a session starts: this socket's first message CREATED the
       * chat (`welcomePending`), or it reopened a solved one
       * (`sessionStarted`, reported by `persistMessage`, which already
       * excludes agent-initiated chats). Read and cleared in one synchronous
       * step after the await, so two messages racing on one socket greet
       * once. Awaited so the welcome lands after THIS message and before the
       * customer's next one is handled further down the queue.
       */
      /*
       * DID THIS MESSAGE START A SESSION? Decided before `welcomePending` is
       * cleared below, because the routing ladder further down needs the same
       * answer: a chat this socket just created, a solved chat the customer
       * reopened, or a return after hours of silence (`persistMessage`).
       */
      const sessionStarted = data.welcomePending === true || saved.newSession === true;
      if (data.kind === 'customer') {
        const greet = data.welcomePending === true || saved.sessionStarted === true;
        data.welcomePending = false;
        if (greet) {
          await sendAutoWelcome(deps, convId, {
            name: data.contactName ?? null,
            firstText: content,
          });
        }
      }
      /*
       * ANSWERING A CHAT NOBODY OWNS CLAIMS IT.
       *
       * An agent could answer and solve a chat that stayed `assigned_agent:
       * null` — routine now that an unanswered chat is released to the pool for
       * anyone to take. Everything keyed on the assignee then had nobody to
       * credit: a customer's rating counted for no one (reported 2026-09-13,
       * a 4-star that read as "no ratings yet"), and the agent's own
       * performance row missed a chat they had actually handled.
       *
       * Only ever null -> this agent, so replying on a colleague's thread never
       * takes it from them. Fire-and-forget: a failed claim must not fail a
       * reply that has already been delivered.
       */
      /*
       * ONLY A ROUTABLE ROLE MAY BECOME THE OWNER.
       *
       * A WeCare Admin or Administrator may read any chat and reply to it —
       * that is their job — but the chat must never become theirs (owner,
       * 2026-09-14). This claimed for whoever replied, checking only that
       * nobody owned it yet, so a manager answering an unassigned chat took it
       * out of the queue: it stopped being unassigned, so no agent saw it in
       * the pool, and the ladder's own "already assigned" path skipped it.
       *
       * Same predicate as presence, for the same reason: assignment follows the
       * roles that actually work the queue.
       */
      if (data.kind === 'agent' && data.agentId && isRoutable(data)) {
        const agentId = data.agentId;
        void directus
          .claimConversationIfUnassigned(convId, agentId)
          .then((claimed) => {
            if (claimed) {
              io.to(rooms.agentsAll()).emit(SOCKET_EVENTS.inboxActivity, {
                conversationId: convId,
              });
              logger.info(
                { convId, agentId },
                'agent claimed an unassigned conversation by replying',
              );
            }
          })
          .catch(() => undefined)
          /* They just answered: if a chat is waiting in the pool, it may be
             theirs next (the claim job checks nothing else is owed). */
          .then(() => offerNextWaiting(agentId, deps))
          .catch(() => undefined);
      }

      /*
       * FIRE AND FORGET, like every other side effect here.
       *
       * This was awaited inside the handler's try, so a degraded Redis — the
       * exact condition the client's retry strategy exists to survive — threw
       * AFTER the message was persisted and already broadcast to the agent, and
       * the catch below told the customer `persist_failed`. They then retry a
       * message that did land, and the agent gets the same complaint twice.
       *
       * Automation matching is worth a log line, never worth telling somebody
       * their message failed when it did not.
       */
      void producer
        .messageReceived(convId, content)
        .catch((err: unknown) => logger.warn({ err, convId }, 'automation enqueue failed'));

      // Auto-assignment: only a CUSTOMER message starts the ladder. An agent
      // typing is the opposite signal — the conversation is already being
      // handled. The worker stands down when somebody already owns the chat
      // UNLESS this message started a session (owner, 2026-11-16: the ladder
      // belongs to the first message of a session, never to the ones after).
      if (senderType === 'customer') {
        void producer
          .enqueueRouting({
            conversationId: convId,
            stage: 'assign',
            attemptedAgentIds: [],
            outboundCountAtSchedule: 0,
            sessionStarted,
            ...(saved.resumedWithinGap === true ? { resumedWithinGap: true } : {}),
          })
          .catch((err: unknown) => logger.warn({ err }, 'auto-assign enqueue failed'));
        /* AI auto-reply draft (shadow, owner 2026-10-13). The worker asks the
           AI gateway, which says no when the feature is off for this vendor. */
        void producer
          .enqueueAiAutoReply?.(convId)
          .catch((err: unknown) => logger.warn({ err, convId }, 'ai auto-reply enqueue failed'));
      }
      // Agent activity pushes them to the back of the idle queue, so the next
      // conversation goes to whoever has been waiting longest.
      if (senderType === 'agent' && data.agentId) {
        void deps.presenceStore?.touch(data.agentId).catch(() => undefined);
      }

      /*
       * An agent replied — does the customer have any way of knowing?
       *
       * The widget already promises "we will get back to you" when nobody is
       * online. The other half of that promise is this: the reply lands hours
       * later in a chat the customer closed, and only their phone can tell
       * them. Enqueued for the mobile app to deliver.
       *
       * ONLY when no customer socket is in the conversation. Somebody watching
       * the thread is already reading the message; notifying them as well is
       * how a chat app becomes something people mute. `fetchSockets` is
       * adapter-aware, so this stays correct across multiple gateway instances
       * rather than only seeing the sockets on this one.
       */
      if (senderType === 'agent') {
        void (async () => {
          try {
            const inRoom = await io.in(rooms.conversation(convId)).fetchSockets();
            const customerWatching = inRoom.some(
              (sock) => (sock.data as SocketData).kind === 'customer',
            );
            if (customerWatching) return;
            const contact = await directus.loadConversationContact(convId);
            await producer.enqueueCustomerPush({
              conversationId: convId,
              phone: contact?.phone ?? null,
              externalCustomerId: contact?.externalCustomerId ?? null,
              // One line, not the thread — see CustomerPushJob.
              preview: content.replace(/\s+/g, ' ').trim().slice(0, 140),
              sentAt: saved.createdAt,
              // The conversation's own vendor picks the connector (MV-2).
              ...(contact?.platformVendorId ? { vendorId: contact.platformVendorId } : {}),
            });
          } catch (err) {
            // A missed notification must never fail the send. The message is
            // already persisted and delivered to every agent surface.
            logger.warn({ err, conversationId }, 'customer push enqueue failed');
          }
        })();
      }
    } catch (err) {
      logger.error({ err }, 'message:send failed');
      socket.emit(SOCKET_EVENTS.error, {
        code: 'persist_failed',
        message: 'could not send message',
      });
    }
  });

  // Attachment upload (esp. the customer widget, which has no Directus account):
  // the client sends bytes, the gateway validates MIME/size, uploads via the
  // service token, and acks the Directus file id to reference in message:send.
  //   emit('attachment:upload', { filename, mimetype, content }, (res) => ...)
  //   content: ArrayBuffer | typed array | base64 string
  //   ack res: { ok:true, id, type, filesize } | { ok:false, error }
  socket.on('attachment:upload', async (raw: unknown, ack?: (res: unknown) => void) => {
    const respond = typeof ack === 'function' ? ack : () => undefined;
    /*
     * ITS OWN BUDGET, NOT THE MESSAGE BUDGET.
     *
     * Uploads used to draw on the same token bucket as `message:send`, so a
     * customer who had been typing could pick a photo and have it refused with
     * a bare `rate_limited` — which the widget rendered as a generic failure,
     * or as nothing at all. Attaching three photos at once could exhaust it by
     * itself.
     *
     * Still limited, because an unbounded upload path is a denial-of-service
     * vector: just limited on its own terms, and generously enough that picking
     * a handful of files never trips it.
     */
    if (!uploadBucket.tryRemove())
      return respond({ ok: false, error: 'too many uploads, wait a moment' });
    const data = raw as { filename?: unknown; mimetype?: unknown; content?: unknown };
    const filename = sanitizeFilename(data?.filename);
    const mimetype = typeof data?.mimetype === 'string' ? data.mimetype.toLowerCase() : '';
    const buf = decodeUploadContent(data?.content);
    if (!buf) return respond({ ok: false, error: 'no file content' });
    if (!attachmentPolicy.allowedMime.includes(mimetype))
      return respond({ ok: false, error: `type "${mimetype || 'unknown'}" not allowed` });
    if (buf.length > attachmentPolicy.maxBytes)
      return respond({ ok: false, error: 'file too large' });
    try {
      const file = await directus.uploadFile(buf, filename, mimetype);
      respond({ ok: true, id: file.id, type: file.type, filesize: file.filesize });
    } catch (err) {
      logger.error({ err }, 'attachment upload failed');
      respond({ ok: false, error: 'upload failed' });
    }
  });

  // Fetch a received attachment's bytes for the customer widget (which has no
  // Directus session of its own). Authorized: the file must belong to a message
  // in THIS socket's conversation, so a crafted id can't read another
  // conversation's files. Agents fetch attachments directly via their own
  // Directus token, so this path is customer-only.
  //   emit('attachment:get', { id }, (err, res) => ...)
  //   ack res: { ok:true, content: base64, type, filename } | { ok:false, error }
  socket.on('attachment:get', async (raw: unknown, ack?: (res: unknown) => void) => {
    const respond = typeof ack === 'function' ? ack : () => undefined;
    if (data.kind !== 'customer' || !data.conversationId)
      return respond({ ok: false, error: 'unauthorized' });
    const fileId = (raw as { id?: unknown })?.id;
    if (typeof fileId !== 'string' || !fileId) return respond({ ok: false, error: 'bad request' });
    try {
      const file = await directus.getConversationAttachment(data.conversationId, fileId);
      if (!file) return respond({ ok: false, error: 'not found' });
      respond({ ok: true, content: file.content, type: file.type, filename: file.filename });
    } catch (err) {
      logger.error({ err }, 'attachment:get failed');
      respond({ ok: false, error: 'fetch failed' });
    }
  });

  // Delete an internal note: agents only. The directus helper re-checks the
  // message is in this conversation AND is actually an internal note, so a
  // crafted payload can't wipe a real customer message. On failure we send
  // an error back to the requesting socket so the client can roll its
  // optimistic UI back immediately instead of waiting for the refetch
  // failsafe.
  socket.on(SOCKET_EVENTS.noteDelete, async (raw: unknown) => {
    if (data.kind !== 'agent') return;
    const parsed = NoteDelete.safeParse(raw);
    if (!parsed.success) {
      socket.emit(SOCKET_EVENTS.error, {
        code: 'bad_payload',
        message: 'invalid note:delete',
      });
      return;
    }
    const { conversationId, noteId } = parsed.data;
    try {
      const ok = await directus.deleteInternalNote(conversationId, noteId);
      if (!ok) {
        // Not an internal note, or already gone. Tell the caller so they
        // can refetch and resync.
        socket.emit(SOCKET_EVENTS.error, {
          code: 'note_delete_rejected',
          message: 'note not found or not an internal note',
        });
        return;
      }
      io.to(rooms.conversation(conversationId)).emit(SOCKET_EVENTS.noteDeleted, {
        conversationId: conversationId,
        noteId,
      });
    } catch (err) {
      logger.error({ err }, 'note:delete failed');
      // The most common cause locally is svc-socket-gateway missing the
      // `messages.delete` permission until the bootstrap is re-run. Signal
      // it back so the UI doesn't silently lie.
      socket.emit(SOCKET_EVENTS.error, {
        code: 'note_delete_failed',
        message: 'could not delete note',
      });
    }
  });

  /*
   * EDIT OR DELETE A REPLY THE AGENT ALREADY SENT (owner, 2026-10-05 (EMA-33)).
   * Since 2026-10-07 the CUSTOMER may do the same to their own messages — see
   * `resolveEditor` below.
   *
   * Agents: their OWN non-note reply, within 15 minutes of sending. The
   * portal hides the buttons outside those rules, but the portal is not the
   * guard: the row is re-read here with the service token and judged by
   * `messageEditRefusal`, so a crafted payload cannot rewrite a colleague's
   * words, a customer's message, or something said an hour ago.
   *
   * The Agent role still has no `messages.update` — this handler is the only
   * way to change a sent message, which is what keeps the rules enforceable.
   *
   * WHAT CANNOT BE UNDONE: if the customer was not watching when the reply was
   * sent, a push notification carrying its first line already went to their
   * phone (see the customer-push enqueue in `message:send`). That cannot be
   * recalled, and nothing here tries to.
   */
  const refuseEdit = (code: string, message: string) =>
    socket.emit(SOCKET_EVENTS.error, { code, message });
  const EDIT_REFUSAL_TEXT: Record<string, string> = {
    not_found: 'message not found',
    not_own_message: 'you can only change your own replies',
    edit_window_closed: 'messages can only be changed for 15 minutes after sending',
    already_deleted: 'that message was already deleted',
  };
  /* A customer is told about THEIR messages, not "replies" (owner, 2026-10-07).
     The widget shows its own translated wording by code; this is the fallback. */
  const CUSTOMER_REFUSAL_TEXT: Record<string, string> = {
    ...EDIT_REFUSAL_TEXT,
    not_own_message: 'you can only change your own messages',
  };
  const refusalText = (code: string) =>
    (data.kind === 'customer' ? CUSTOMER_REFUSAL_TEXT : EDIT_REFUSAL_TEXT)[code] ?? code;

  /*
   * WHO IS EDITING, AND MAY THEY ASK AT ALL (owner, 2026-10-07).
   *
   * Agents: unchanged — the `edit_own_messages` permission, then the row rules.
   *
   * CUSTOMERS may now edit and delete their OWN messages too ("the customer
   * must have this option from their end"). A customer socket is pinned to
   * exactly one conversation, so the conversation it names must BE that one —
   * the same IDOR guard `message:send` applies. The row is then read inside
   * the socket's own conversation and judged on the sender contact AND the
   * conversation, so a crafted id can never reach another customer's words,
   * an agent's reply, or this customer's own older thread.
   *
   * Returns the editor to judge the row with, or `null` after refusing.
   */
  const resolveEditor = (conversationId: string): MessageEditor | null => {
    if (data.kind === 'agent') {
      /* The `edit_own_messages` permission (owner, 2026-10-06). */
      if (data.agentPrivileges && data.agentPrivileges.edit_own_messages !== true) {
        refuseEdit('forbidden', 'your role does not include editing your messages');
        return null;
      }
      return { kind: 'agent', agentId: data.agentId, superuser: data.agentSuperuser === true };
    }
    if (!data.conversationId || !data.contactId || conversationId !== data.conversationId) {
      refuseEdit('forbidden', 'conversation not accessible');
      return null;
    }
    return { kind: 'customer', contactId: data.contactId, conversationId: data.conversationId };
  };

  socket.on(SOCKET_EVENTS.messageEdit, async (raw: unknown) => {
    if (data.kind !== 'agent' && data.kind !== 'customer') return;
    if (!writeBucket.tryRemove()) return refuseEdit('rate_limited', 'too many edits, slow down');
    const parsed = MessageEdit.safeParse(raw);
    if (!parsed.success) return refuseEdit('bad_payload', 'invalid message:edit');
    const { conversationId, messageId, content } = parsed.data;
    const editor = resolveEditor(conversationId);
    if (!editor) return;
    try {
      const row = await directus.getMessageForEdit(conversationId, messageId);
      const refusal = messageEditRefusal(row, editor, Date.now());
      if (refusal || !row) {
        const code = refusal ?? 'not_found';
        return refuseEdit(code, refusalText(code));
      }
      /* Editing is for WORDS (owner, 2026-10-07): a customer's photo sent with
         no text has nothing to correct — delete it instead. The agent path is
         left exactly as it shipped. */
      if (data.kind === 'customer' && !(row.content ?? '').trim()) {
        return refuseEdit('not_editable', 'only the text of a message can be edited');
      }
      const editedAt = new Date().toISOString();
      await directus.updateAgentMessage(messageId, {
        content,
        editedAt,
        originalContent: originalContentPatch(row),
      });
      const payload: MessageEdited = { conversationId, messageId, content, editedAt };
      // The conversation room holds the agents viewing it AND the customer.
      io.to(rooms.conversation(conversationId)).emit(SOCKET_EVENTS.messageEdited, payload);
      // `silent`: refresh every inbox preview, but nothing NEW arrived, so no beep.
      io.to(rooms.agentsAll()).emit(SOCKET_EVENTS.inboxActivity, { conversationId, silent: true });
    } catch (err) {
      logger.error({ err, conversationId, messageId, kind: data.kind }, 'message:edit failed');
      refuseEdit('edit_failed', 'could not edit message');
    }
  });

  socket.on(SOCKET_EVENTS.messageDelete, async (raw: unknown) => {
    if (data.kind !== 'agent' && data.kind !== 'customer') return;
    if (!writeBucket.tryRemove()) return refuseEdit('rate_limited', 'too many deletes, slow down');
    const parsed = MessageDelete.safeParse(raw);
    if (!parsed.success) return refuseEdit('bad_payload', 'invalid message:delete');
    const { conversationId, messageId } = parsed.data;
    const editor = resolveEditor(conversationId);
    if (!editor) return;
    try {
      const row = await directus.getMessageForEdit(conversationId, messageId);
      const refusal = messageEditRefusal(row, editor, Date.now());
      if (refusal || !row) {
        const code = refusal ?? 'not_found';
        return refuseEdit(code, refusalText(code));
      }
      const deletedAt = new Date().toISOString();
      // Soft delete: the row stays (thread order, audit, attachments junction),
      // but `content` is blanked so no reader downstream can re-show it. The
      // wording survives only in `original_content`, which no customer read selects.
      // A deleted photo is hidden too: every reader drops the files of a
      // deleted row (history, `attachment:get`, the portal's placeholder).
      await directus.updateAgentMessage(messageId, {
        content: '',
        deletedAt,
        originalContent: originalContentPatch(row),
      });
      const payload: MessageDeleted = { conversationId, messageId, deletedAt };
      io.to(rooms.conversation(conversationId)).emit(SOCKET_EVENTS.messageDeleted, payload);
      // `silent`: refresh every inbox preview, but nothing NEW arrived, so no beep.
      io.to(rooms.agentsAll()).emit(SOCKET_EVENTS.inboxActivity, { conversationId, silent: true });
    } catch (err) {
      logger.error({ err, conversationId, messageId, kind: data.kind }, 'message:delete failed');
      refuseEdit('delete_failed', 'could not delete message');
    }
  });

  // Internal notes: agents only.
  socket.on(SOCKET_EVENTS.noteAdd, async (raw: unknown) => {
    if (data.kind !== 'agent') return;
    if (!writeBucket.tryRemove())
      return socket.emit(SOCKET_EVENTS.error, {
        code: 'rate_limited',
        message: 'too many notes, slow down',
      });
    /*
     * A NOTE THAT FAILS MUST SAY SO.
     *
     * This was the only agent write that reported neither a bad payload nor a
     * persist failure — `message:send` and `note:delete` both emit. The portal
     * renders the note optimistically and reconciles it when `note:new` echoes
     * back, so with no echo and no error it sat on "Sending…" for ever and then
     * vanished on the next conversation switch.
     *
     * Internal notes are handover context — "already refunded once", "do not
     * offer a coupon". Losing one silently means the next agent re-asks the
     * customer, or compensates them twice.
     */
    const parsed = NoteAdd.safeParse(raw);
    if (!parsed.success) {
      return socket.emit(SOCKET_EVENTS.error, { code: 'bad_payload', message: 'invalid note' });
    }
    const { conversationId, content, clientMsgId, mentions } = parsed.data;
    try {
      const saved = await directus.persistMessage({
        conversationId,
        senderType: 'agent',
        senderUser: data.agentId,
        content,
        isInternalNote: true,
      });
      // note:new goes to agents in the room (the widget filters internal notes out).
      io.to(rooms.conversation(conversationId)).emit(SOCKET_EVENTS.noteNew, {
        id: saved.id,
        conversationId,
        content,
        createdAt: saved.createdAt,
        clientMsgId,
        isInternalNote: true,
      });
      // Tell whoever the note @mentions. After the echo, never awaited: the
      // note is saved, and a slow queue must not hold up the author's screen.
      if (data.agentId && mentions?.length) {
        void notifyNoteMentions(
          {
            activeUsers: (ids) => directus.activeStaffUsers(ids),
            enqueueNotification: (job, jobId) => producer.enqueueNotification(job, jobId),
            logger,
          },
          { noteId: saved.id, conversationId, authorId: data.agentId, content, mentions },
        );
      }
    } catch (err) {
      logger.error({ err }, 'note:add failed');
      socket.emit(SOCKET_EVENTS.error, {
        code: 'note_failed',
        message: 'could not save that note',
      });
    }
  });

  for (const evt of [SOCKET_EVENTS.typingStart, SOCKET_EVENTS.typingStop] as const) {
    socket.on(evt, (raw: unknown) => {
      const parsed = TypingSignal.safeParse(raw);
      if (!parsed.success) return;
      // IDOR guard: customers may only signal typing on their bound conversation.
      if (data.kind === 'customer' && parsed.data.conversationId !== data.conversationId) return;
      /* AN AGENT TYPING HOLDS THE CHAT (owner, 2 Dec 2026: Sultan's reply landed 4 s
         after routing moved the chat to Nada). Routing reads this before it
         calls a chat unanswered. Best effort: a Redis hiccup changes nothing. */
      if (data.kind === 'agent' && data.agentId && evt === SOCKET_EVENTS.typingStart) {
        void deps.presenceStore
          ?.markTyping?.(parsed.data.conversationId, data.agentId)
          ?.catch(() => undefined);
      }
      socket.to(rooms.conversation(parsed.data.conversationId)).emit(SOCKET_EVENTS.typingUpdate, {
        conversationId: parsed.data.conversationId,
        who: data.kind,
        isTyping: evt === SOCKET_EVENTS.typingStart,
      });
    });
  }

  socket.on(SOCKET_EVENTS.readAck, (raw: unknown) => {
    const parsed = ReadAck.safeParse(raw);
    // Say so rather than returning into silence — the client cannot tell a
    // malformed ack from one that simply had no effect.
    if (!parsed.success) {
      return socket.emit(SOCKET_EVENTS.error, { code: 'bad_payload', message: 'invalid read ack' });
    }
    // IDOR guard: a customer may only ack reads on its own bound conversation
    // (otherwise a customer could spoof read receipts into another thread).
    if (data.kind === 'customer' && parsed.data.conversationId !== data.conversationId) return;
    // An agent reading the thread clears its unread counter. Fire-and-forget;
    // a failed reset is non-fatal (next agent message resets it anyway).
    if (data.kind === 'agent') {
      directus
        .markConversationRead(parsed.data.conversationId)
        .catch((err) => logger.warn({ err }, 'markConversationRead failed'));
    }
    socket
      .to(rooms.conversation(parsed.data.conversationId))
      .emit(SOCKET_EVENTS.readAck, parsed.data);
  });

  // Customer CSAT (post-close survey from the widget). We trust the socket's
  // authenticated conversation/contact, not the payload's conversationId, and
  // persist at most one rating per conversation.
  /*
   * A RATING THAT CANNOT FAIL SILENTLY.
   *
   * Every refusal here used to be a bare `return`, and the write itself was
   * fire-and-forget. The widget set `submitted: true` on the line after `emit`,
   * so the customer read "Thank you for your feedback" whether the score was
   * stored or dropped — and the only trace of a loss was a log line nobody was
   * watching. A survey that silently discards answers is worse than no survey:
   * the response rate looks like apathy rather than a fault.
   *
   * Now every path answers, and the widget waits for that answer.
   */
  socket.on(SOCKET_EVENTS.csatSubmit, (raw: unknown, ack?: (res: unknown) => void) => {
    const respond = typeof ack === 'function' ? ack : () => undefined;
    if (data.kind !== 'customer' || !data.contactId) {
      return respond({ ok: false, error: 'not a customer session' });
    }
    const parsed = CsatSubmit.safeParse(raw);
    if (!parsed.success) {
      socket.emit(SOCKET_EVENTS.error, { code: 'bad_payload', message: 'invalid csat' });
      return respond({ ok: false, error: 'invalid csat' });
    }
    /*
     * Trust the socket's own conversation when it has one; otherwise accept the
     * id the widget names. A rating is submitted AFTER the agent closes the
     * chat, often on a socket that reconnected since — `data.conversationId` is
     * routinely unset by then, and requiring it dropped the rating on exactly
     * the path the survey exists for.
     */
    const target = data.conversationId ?? parsed.data.conversationId;
    if (data.conversationId && parsed.data.conversationId !== data.conversationId) {
      return respond({ ok: false, error: 'conversation mismatch' });
    }
    if (!target) return respond({ ok: false, error: 'no conversation' });
    void directus
      .persistCsat({
        conversationId: target,
        contactId: data.contactId,
        score: parsed.data.score,
        comment: parsed.data.comment,
      })
      .then(() => respond({ ok: true }))
      .catch((err) => {
        logger.error({ err: extractAuthError(err) }, 'csat persist failed');
        respond({ ok: false, error: 'could not save your rating' });
      });
  });

  // An agent opening a conversation joins its room to receive realtime messages,
  // regardless of when the conversation was created.
  socket.on(SOCKET_EVENTS.conversationSubscribe, (raw: unknown) => {
    if (data.kind !== 'agent') return;
    const parsed = TypingSignal.safeParse(raw);
    if (!parsed.success) return;
    void socket.join(rooms.conversation(parsed.data.conversationId));
  });

  // After an agent PATCHes a conversation (assignment / status / priority /
  // tags / etc.) they emit conversation:updated so every other connected agent
  // sees the change: peers in the conversation room get conversation:changed
  // (refetch this thread); everyone in agents:all gets inbox:activity (refresh
  // their inbox list).
  socket.on(SOCKET_EVENTS.conversationUpdated, async (raw: unknown) => {
    if (data.kind !== 'agent') return;
    const parsed = TypingSignal.safeParse(raw);
    if (!parsed.success) return;
    const { conversationId } = parsed.data;
    socket
      .to(rooms.conversation(conversationId))
      .emit(SOCKET_EVENTS.conversationChanged, { conversationId });
    io.to(rooms.agentsAll()).emit(SOCKET_EVENTS.inboxActivity, { conversationId });
    /* Solved, moved on or otherwise updated by a routable agent: they may be
       free for the next waiting chat (one at a time - the job checks). */
    if (data.agentId && isRoutable(data)) {
      const agentId = data.agentId;
      void offerNextWaiting(agentId, deps).catch(() => undefined);
    }
    // If the update closed/resolved the conversation, tell the customer widget
    // (in the conversation room) so it surfaces the post-chat CSAT survey.
    try {
      const status = await directus.getConversationStatus(conversationId);
      if (status === 'solved' || status === 'closed' || status === 'resolved') {
        io.to(rooms.conversation(conversationId)).emit('conversation:closed', {
          conversationId,
          status,
        });
      }
    } catch (err) {
      logger.warn({ err }, 'conversation:closed status check failed');
    }
  });
}
