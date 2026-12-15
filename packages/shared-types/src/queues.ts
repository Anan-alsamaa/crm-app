import { z } from 'zod';
import { AutomationTrigger, NotificationType } from './enums.js';

/**
 * BullMQ queue names + job payloads (contracts/queues.md).
 * Producers (gateway, Directus hooks, workers) and the workers service share these.
 */

export const QUEUES = {
  sla: 'sla',
  notifications: 'notifications',
  ai: 'ai',
  automation: 'automation',
  imports: 'imports',
  reports: 'reports',
  routing: 'routing',
  coupons: 'coupons',
  customerPush: 'customer-push',
  /** The live late-orders poller (owner, 2026-10-12) - one repeatable job a minute. */
  lateOrders: 'late-orders',
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

// --- sla ---
export const SlaJob = z.object({
  ticketId: z.string(),
  kind: z.enum(['warning', 'breach', 'reconcile']),
  dueAt: z.string().datetime().optional(),
});
export type SlaJob = z.infer<typeof SlaJob>;

// --- notifications ---
export const NotificationJob = z.object({
  recipientId: z.string(),
  type: NotificationType,
  title: z.string(),
  body: z.string(),
  link: z.string().optional(),
  payload: z.record(z.unknown()).optional(),
});
export type NotificationJob = z.infer<typeof NotificationJob>;

// --- ai ---
export const AiJob = z.object({
  job: z.enum(['summarize', 'score_lead', 'auto_reply']),
  conversationId: z.string(),
});
export type AiJob = z.infer<typeof AiJob>;

// --- automation ---
export const AutomationJob = z.object({
  triggerEvent: AutomationTrigger,
  entity: z.object({ type: z.string(), id: z.string() }),
  context: z.record(z.unknown()).default({}),
  _depth: z.number().int().nonnegative().default(0),
});
export type AutomationJob = z.infer<typeof AutomationJob>;
/** Max automation re-trigger depth (loop prevention, D-08). */
export const AUTOMATION_MAX_DEPTH = 5;

// --- imports ---
export const ImportJob = z.object({
  fileId: z.string(),
  vendorId: z.string(),
  mapping: z.record(z.string()),
});
export type ImportJob = z.infer<typeof ImportJob>;

// --- reports ---
export const ReportJob = z.object({ reportId: z.string() });
export type ReportJob = z.infer<typeof ReportJob>;

// --- routing (auto-assignment) ---
/**
 * Hand an unassigned conversation to ONE agent, then escalate if they go quiet.
 *
 * Broadcasting every new chat to every agent means either everyone answers or
 * nobody does — the diffusion-of-responsibility problem. So a conversation is
 * given to a single named agent, and the stages below exist to make sure a
 * silent agent cannot strand a waiting customer:
 *
 *   assign    -> pick the idlest ONLINE agent and give it to them
 *   escalate  -> they did not reply in ROUTING_FIRST_WAIT_MS, try the next agent
 *   broadcast -> still no reply after ROUTING_SECOND_WAIT_MS, release it to the
 *                whole pool, which is the honest fallback rather than letting it
 *                sit with someone who is clearly unavailable
 *

 * `attemptedAgentIds` is carried so escalation never re-offers the conversation
 * to an agent who has already had their turn.
 *
 * THE LADDER BELONGS TO THE FIRST MESSAGE OF A SESSION - AND TO NOTHING ELSE
 * (owner, 2026-11-16: "this is what the mechanism was, is, and should remain").
 * Once an agent holds the chat, the customer's later messages never re-arm it:
 * a customer sending ten short lines while the agent reads and types must not
 * hand the chat to a colleague. From 14 Sep to 16 Nov it did exactly that -
 * every customer message into an owned chat started a fresh 60 s timer, and
 * on production one chat was reassigned 71 times in an evening while the
 * agent was answering it (the agent, who has no team, lost read access each
 * time and saw the customer panel vanish).
 *
 * A SESSION starts when the chat is created, when the customer writes into a
 * chat that was marked solved, or when the customer comes back to an open chat
 * after ROUTING_SESSION_GAP_MS of silence ("the next day, or after 2-3 hours"
 * - the same customer with a new issue). The gateway decides that at the
 * moment it stores the message and says so with `sessionStarted`; the worker
 * then runs the first-message ladder again, the current owner getting first
 * refusal if they are online. A chat nobody owns yet is routed on any message:
 * nobody has handled it.
 */
export const RoutingJob = z.object({
  conversationId: z.string(),
  /**
   * `reclaim` is the OWNER-VANISHED stage.
   *
   * The other three all start from "nobody has answered yet". This one starts
   * from "somebody owned this and their connection dropped", which the ladder
   * could not express: `assign` stands down the moment it sees a non-null
   * `assigned_agent`, so a chat whose owner went offline mid-conversation
   * stayed pinned to them for ever — the customer's next message did not
   * rescue it either.
   */
  stage: z.enum(['assign', 'escalate', 'broadcast', 'reclaim', 'claim']),
  /**
   * `claim` only: the agent who just came ONLINE (owner, 15 Dec 2026: hand a
   * waiting chat "to the first agent who comes online"). The gateway queues one
   * claim per chat waiting in the shared pool; the job re-checks that the chat
   * is still open and unowned and that this agent is still signed in and
   * eligible before taking it.
   */
  claimAgentId: z.string().optional(),
  /**
   * Who owned it when the disconnect was noticed (`reclaim` only).
   *
   * Two jobs at once: it is the agent to move the chat AWAY from, and it is the
   * proof that this job is still valid. If the conversation is no longer theirs
   * by the time the job runs, somebody else has already dealt with it — a human
   * reassigned it, or the agent came back and handed it on — and the reclaim
   * stands down rather than overwriting that decision.
   */
  previousAgentId: z.string().optional(),
  /**
   * `reclaim` only: hand the chats over NOW instead of after the grace period
   * (owner, 29 Nov 2026). Set when an agent signs out and chooses "Hand them
   * over and sign out" - there is nobody to wait for. The job still re-checks
   * ownership and presence when it runs. Absent = the 90 s grace period.
   */
  immediate: z.boolean().optional(),
  attemptedAgentIds: z.array(z.string()).default([]),
  /**
   * escalate / broadcast: how many times this step was held because the agent
   * holding the chat was TYPING a reply when the time ran out (owner, 2 Dec
   * 2026). Bounded - see ROUTING_TYPING_MAX_HOLDS in the workers.
   */
  typingHolds: z.number().int().nonnegative().optional(),
  /**
   * Message count at the moment the timer was scheduled. A later stage compares
   * against it: if an agent replied, the count moved and the escalation is
   * dropped. Comparing counts rather than timestamps avoids depending on clock
   * agreement between the gateway and the workers.
   */
  outboundCountAtSchedule: z.number().int().nonnegative().default(0),
  /**
   * `assign` only: this customer message STARTED A SESSION (new chat, a solved
   * chat reopened, or a return after ROUTING_SESSION_GAP_MS). The ladder runs
   * for an owned chat only when this is true; see the note above.
   */
  sessionStarted: z.boolean().optional(),
  /**
   * `assign` only: the session was started by REOPENING a solved chat less
   * than ROUTING_SESSION_GAP_MS after its last message - the customer is
   * carrying on the conversation the agent just closed ("thanks", one more
   * question). Owner, 25 Nov 2026: a chat in progress must not move to another
   * agent. The owner keeps it while signed in; the ladder runs only when they
   * are not.
   */
  resumedWithinGap: z.boolean().optional(),
});
export type RoutingJob = z.infer<typeof RoutingJob>;

/** No reply in this long → try a different agent. */
export const ROUTING_FIRST_WAIT_MS = 60_000;
/** Still no reply → release to every agent. */
export const ROUTING_SECOND_WAIT_MS = 30_000;

/**
 * A customer writing into an OPEN chat after this much silence is starting a
 * NEW SESSION (owner, 2026-11-16: "if the same customer comes back with any
 * other issue, or maybe the next day, or maybe after 2-3 hours"). The first-
 * message ladder runs again and the automatic welcome is owed again. The
 * reports use their own, longer gap to split sessions (`SESSION_GAP_MS`,
 * 6 h); this one is about who must answer now.
 */
export const ROUTING_SESSION_GAP_MS = 3 * 60 * 60 * 1000;

/**
 * How long an owner may be gone before their live chat is handed on.
 *
 * Not the 5 s socket grace: that only has to outlast a reload. This has to
 * outlast a phone changing networks, a laptop lid, a lift — the ordinary ways a
 * working agent briefly drops. Reassigning faster would bounce the customer
 * between agents mid-sentence and take the chat off someone who never left.
 *
 * The cost of waiting is a customer whose reply is unattended for that long,
 * which is why it is not longer. Owner's call, 2026-09-10.
 */
export const ROUTING_RECLAIM_WAIT_MS = 90_000;

// --- coupons ---
/**
 * "This coupon was approved — tell Yiji about it."
 *
 * Queued rather than pushed from the approval itself, and this is the whole
 * reason the queue exists: Yiji being down, slow, or mid-deploy must never make
 * a supervisor's approval fail. The decision is recorded in the CRM the moment
 * they make it; telling Yiji is a separate promise the workers keep, with the
 * retries and backoff every other job gets.
 *
 * Carries only the id. The worker re-reads the approval with its own service
 * token, so an amended coupon cannot be pushed with the terms the agent
 * originally asked for, and a request that was reversed between queueing and
 * delivery is not pushed at all.
 */
export const CouponPushJob = z.object({
  couponApprovalId: z.string().min(1),
});
export type CouponPushJob = z.infer<typeof CouponPushJob>;

/** Default BullMQ job options (retries + backoff; dead-letter via failed state). */
export const DEFAULT_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential' as const, delay: 2000 },
  removeOnComplete: 1000,
  removeOnFail: false,
};

/**
 * What the store QR page posts to open a walk-in chat session.
 *
 * Phone is the only thing asked of the customer, and it is the only thing that
 * identifies them — so it is validated here rather than trusted. The pattern is
 * deliberately loose (digits, spaces, +, dashes, parens) because Saudi numbers
 * are written half a dozen ways on a shop counter and rejecting a valid one is
 * worse than accepting a malformed one the gateway will simply fail to match.
 */
export const WalkInSessionRequest = z.object({
  /**
   * THE ONLY MANDATORY FIELD. Everything else is optional.
   *
   * The phone is what identifies a customer here: contacts are matched by it,
   * and it is the one thing both callers always have — the Yiji app knows it
   * from the account, and somebody at a counter types it.
   */
  phone: z
    .string()
    .trim()
    .min(7, 'phone is too short')
    .max(24, 'phone is too long')
    .regex(/^[+()\-\s\d]+$/, 'phone may only contain digits and + - ( ) spaces'),
  /**
   * The customer's id IN YIJI. Optional, and it should not be.
   *
   * It becomes `external_customer_id`, which the coupon push sends to Yiji as
   * `userId` — so without it a coupon cannot reach the right account, and the
   * gateway falls back to a phone-derived `cust-05…` handle that Yiji cannot
   * resolve. Every caller that HAS one must send it.
   *
   * It stays optional for exactly one reason: a QR walk-in at a counter has no
   * way to know it (Yiji's API is keyed by customer id and order id, with no
   * lookup by phone), and refusing that customer a chat over an id nobody can
   * supply would be worse than the degraded coupon path.
   *
   * Never invented. A caller that does not know it omits it rather than
   * passing something phone-shaped, because a fabricated value in that column
   * is indistinguishable from a real one downstream.
   */
  customerId: z.string().trim().min(1).max(64).optional(),
  /**
   * The app's OWN Yiji session token — how an in-app customer proves who they
   * are without a token ever appearing in a URL.
   *
   * WHY THIS EXISTS. The app used to open the chat by navigating a web view to
   * `…/?token=<JWT>`. The widget stripped it from the address bar immediately,
   * but by then the session had already been written to web-view history, sent
   * as a `Referer`, and captured by any screenshot — a 2-hour credential
   * carrying a customer's phone and id. Moving it into a POST body removes the
   * exposure without changing who is trusted.
   *
   * NOT A CLAIM, A PROOF. `customerId` above is self-asserted and therefore
   * only safe from callers we already control. This is different: the gateway
   * does not trust the signature (it is Yiji's, not ours) — it reads the `Id`,
   * looks the customer up through Yiji's admin API with our service credential,
   * and builds the identity from what comes back. A forged token resolves to
   * nothing and the session degrades to a walk-in rather than impersonating
   * somebody.
   *
   * Optional because a QR walk-in at a counter has none.
   */
  yijiSessionToken: z.string().trim().min(1).max(4096).optional(),
  /** The customer's display name, when the caller knows it. Cosmetic. */
  name: z.string().trim().min(1).max(120).optional(),
  /** The customer's email, when the caller knows it. Stored on the contact. */
  email: z.string().trim().email('email is not a valid address').max(254).optional(),
  /**
   * INTERNAL. Not part of the integration contract, and deliberately not asked
   * of the Yiji app (owner, 2026-09-09): a vendor id is a CRM concept, and
   * asking a third party for one only invites a wrong value.
   *
   * Present so our own callers — the QR page, admin tooling, tests — can name a
   * vendor in a multi-tenant setup. Absent means DEFAULT_VENDOR_ID.
   */
  vendorId: z.string().min(1).optional(),
  /**
   * WHICH DOOR the customer came through, when the caller knows.
   *
   * This endpoint serves two callers now. The branch QR page knows its
   * visitor is standing in a shop; Yiji's backend knows theirs is in the app,
   * and may be anywhere. The token used to be stamped `store_qr`
   * unconditionally, so `acquisitionChannel` filed every app customer as
   * `walk_in_app` — "in a branch, holds an account" — including someone
   * sitting at home. The whole point of recording the door separately from
   * the account was to tell those two apart, and a constant could not.
   *
   * Defaults to `store_qr`: the QR page sends only a phone and a vendor id,
   * and its behaviour must not change because a new field exists.
   */
  entryPoint: z.enum(['app', 'store_qr']).optional(),
  /**
   * WHICH ORDER the customer is writing about, when they came from one.
   *
   * Yiji has two entry points into this chat: a general "contact us", and the
   * ORDER TRACKING screen for one specific order. From tracking, the customer
   * is unambiguously asking about that order — and without this the agent got
   * a chat with no subject and had to guess from the customer's order list,
   * which is wrong as soon as they have two open (owner, 2026-09-27).
   *
   * Optional, because the general entry point genuinely has no order. Never
   * invented: a caller that does not know it omits it. It is pinned to the
   * conversation, so the agent's panel opens on the right order instead of a
   * list.
   */
  orderId: z.string().trim().min(1).max(64).optional(),
});
export type WalkInSessionRequest = z.infer<typeof WalkInSessionRequest>;

/**
 * Ask for a personal walk-in link for ONE customer.
 *
 * Admin-only. The response carries a signed token, never the number: see
 * `WalkInCode` for why a short code beats both a phone number and a signed
 * token in the query string.
 */
export const WalkInLinkRequest = z.object({
  phone: WalkInSessionRequest.shape.phone,
  vendorId: z.string().min(1),
  /** How long the link should work for. Default 7 days, capped at 30. */
  days: z.coerce.number().int().min(1).max(30).optional(),
});
export type WalkInLinkRequest = z.infer<typeof WalkInLinkRequest>;

/**
 * An agent opening a chat with a customer who has not written to us.
 *
 * Only a phone number and a vendor: the MESSAGE is not here, because this
 * endpoint does not send one. It resolves the customer and the thread, and the
 * agent's socket sends through the ordinary path — the one that already
 * persists, broadcasts and enqueues the customer push.
 *
 * Deliberately NOT accepting a contact id or a conversation id. An agent
 * reaches for a phone number, which is also the only identifier they can read
 * off a complaint or a late-order report; taking an id would mean the UI had
 * to resolve the customer first, which is this endpoint's whole job.
 */
export const AgentInitiateRequest = z.object({
  phone: WalkInSessionRequest.shape.phone,
  vendorId: z.string().min(1),
});
export type AgentInitiateRequest = z.infer<typeof AgentInitiateRequest>;

/**
 * Crockford base32 — no I, L, O or U.
 *
 * Those four are what turn a code read off a printed card, or over the phone,
 * into a support call: 1/I/l and 0/O are indistinguishable in most typefaces.
 * Dropping them costs a little keyspace and removes the whole class of problem.
 */
export const WALK_IN_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const WALK_IN_CODE_LENGTH = 10;

/** The code as it appears in a link. Upper-cased, so a typed link still works. */
export const WalkInCode = z
  .string()
  .trim()
  .transform((v) => v.toUpperCase())
  .pipe(
    z
      .string()
      .length(WALK_IN_CODE_LENGTH)
      .regex(new RegExp(`^[${WALK_IN_CODE_ALPHABET}]+$`), 'not a walk-in code'),
  );

/** Open a session from a personal link. */
export const WalkInCodeRequest = z.object({ code: WalkInCode });
export type WalkInCodeRequest = z.infer<typeof WalkInCodeRequest>;

// --- customer-push ---
/**
 * Tell a customer's PHONE that an agent replied while they were away.
 *
 * The widget already says "we will get back to you" when nobody is online. The
 * gap is the other half: the reply lands hours later in a chat the customer
 * closed, and nothing tells them. Only the Yiji mobile app can raise a
 * notification on their handset, so this job carries what the app needs to
 * find the customer and show something useful.
 *
 * The message PREVIEW is included deliberately but is the agent's own words,
 * truncated — not a summary and not the whole thread. A notification that says
 * only "you have a reply" makes people open the app to find out whether it
 * mattered; one that quotes the entire conversation leaks it to a lock screen.
 */
export const CustomerPushJob = z.object({
  conversationId: z.string(),
  /** E.164, the same canonical form contacts are stored in. */
  phone: z.string().nullable(),
  /** The Yiji customer id when we have one — the app's own key. */
  externalCustomerId: z.string().nullable(),
  /** First line of the agent's reply, for the notification body. */
  preview: z.string(),
  /** When the reply was sent, so a delayed push can say so. */
  sentAt: z.string(),
  /**
   * The conversation's vendor, as its platform id (`yiji_vendor_id`) — which
   * connector delivers the push (MV-2). Optional: jobs queued before it
   * existed, or a conversation with no vendor, fall back to the single legacy
   * vendor in the worker.
   */
  vendorId: z.string().min(1).optional(),
});
export type CustomerPushJob = z.infer<typeof CustomerPushJob>;

/**
 * "Take this coupon back" (owner, 2026-10-21, EMA-80) - on the `coupons`
 * queue under the job NAME `remove`, so the coupon worker's credentials and
 * vendor lookup are reused rather than duplicated.
 *
 * `removedBy` is set by the GATEWAY from the caller's verified token, never
 * taken from the request body. The worker re-reads the row: a coupon already
 * used on an order is kept, never "removed" on paper.
 */
export const COUPON_REMOVE_JOB_NAME = 'remove';
export const CouponRemoveJob = z.object({
  couponApprovalId: z.string().min(1),
  removedBy: z.string().min(1),
  reason: z.string().trim().min(1).max(1000),
  /**
   * `remove` (default): take it back and off the ticket (Not Compensated).
   * `pull_back` (owner, 10 Dec 2026): take it out of the customer's app only;
   * the coupon is kept, withheld, the ticket stays Compensated, and it may be
   * sent again by switching "Send to Yiji" back on.
   */
  mode: z.enum(['remove', 'pull_back']).default('remove'),
});
export type CouponRemoveJob = z.infer<typeof CouponRemoveJob>;

/**
 * "This approved coupon was edited - swap it" (owner, 2026-10-27), on the
 * `coupons` queue under the job NAME `replace`.
 *
 * The REPLACEMENT row already exists: the editor's portal created it (a
 * person's decision, their token). This job only carries the pair, the reason
 * and WHO - `editedBy` is set by the GATEWAY from the caller's verified token,
 * never taken from the request body. The worker re-reads both rows, refuses a
 * coupon the customer already used, takes the old one off their Yiji app and
 * only then releases the new one for delivery.
 */
export const COUPON_REPLACE_JOB_NAME = 'replace';
export const CouponReplaceJob = z.object({
  /** The APPROVED coupon being edited. */
  couponApprovalId: z.string().min(1),
  /** The new row the editor created (`replaces` -> couponApprovalId). */
  replacementId: z.string().min(1),
  editedBy: z.string().min(1),
  reason: z.string().trim().min(1).max(1000),
});
export type CouponReplaceJob = z.infer<typeof CouponReplaceJob>;

/**
 * EDIT AN APPROVED COUPON IN PLACE (owner, 2026-11-11) - replaces the
 * remove-and-reissue `replace`. The SAME coupon (same code) gets the new terms
 * on Yiji and on its own CRM row: one coupon, counted once everywhere. The
 * worker refuses a coupon already used. `editRequestId` lets the editor's
 * screen tell its own outcome from an earlier edit's.
 */
export const COUPON_EDIT_JOB_NAME = 'edit';
export const CouponEditJob = z.object({
  couponApprovalId: z.string().min(1),
  editRequestId: z.string().min(8).max(64),
  /** The edited terms - checked again by the worker (replacementTermsProblem). */
  terms: z.record(z.unknown()),
  editedBy: z.string().min(1),
  reason: z.string().trim().min(1).max(1000),
  /**
   * The coupon's terms as the editor OPENED them (`couponTermsVersion`). The
   * worker refuses the edit when the coupon changed since - one edit never
   * silently overwrites another (owner, 2026-11-12).
   */
  basedOn: z.string().min(2).max(4000),
});
export type CouponEditJob = z.infer<typeof CouponEditJob>;
