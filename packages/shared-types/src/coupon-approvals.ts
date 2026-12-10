/**
 * Coupons an agent wants to give a customer, and the supervisor who decides.
 *
 * The rule the whole feature rests on: a coupon does NOT reach the ticket until
 * somebody other than the agent has approved it. Writing the coupon first and
 * asking afterwards would make approval a formality applied to money already
 * promised — the customer has been told, and a supervisor saying "no" at that
 * point is a broken promise rather than a control.
 *
 * Pure functions: they decide what a request contains and what an approval
 * writes. They never talk to Directus.
 */

/**
 * DERIVED, not retyped. There is one list of coupon states and this is a view
 * of it.
 *
 * This constant used to be its own hand-written `['pending','approved',
 * 'rejected']` while `CouponRequestStatus` next door carried five values — and
 * the two disagreed about the two that matter most. The worker writes
 * `assigned` the moment Yiji accepts a coupon, and reads `edited` as approved;
 * neither existed here, so the admin console's own type said a state its data
 * would routinely be in was impossible, and `TONE[row.status]` fell through to
 * a default for the one status that means the customer actually has something.
 *
 * The Directus `choices` for this column are generated from the same list, so
 * the three places that have to agree cannot drift apart again.
 */
import { CouponRequestStatus } from './coupon-request.js';

export const COUPON_APPROVAL_STATUSES = CouponRequestStatus.options;
export type CouponApprovalStatus = (typeof COUPON_APPROVAL_STATUSES)[number];

/** The coupon fields as the ticket form holds them (strings from inputs). */
export interface CouponInput {
  coupon_code: string;
  coupon_value: string;
  coupon_percent: string;
  compensation: string;
}

/** What actually gets stored on a ticket once a coupon is approved. */
export interface CouponFields {
  coupon_code: string | null;
  coupon_value: number | null;
  coupon_percent: number | null;
  compensation: string | null;
}

const text = (s: string | null | undefined): string | null => {
  const v = s?.trim();
  return v ? v : null;
};

const num = (s: string | null | undefined): number | null => {
  const v = s?.trim();
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * Is the agent actually giving something away?
 *
 * A code, an amount or a percentage — any one of them is a coupon. The
 * `compensation` dropdown alone is NOT: "Not Compensated" is a statement that
 * nothing was given, and sending that for approval would bury the real requests
 * under a queue of nothing.
 */
export function isCouponRequested(v: CouponInput): boolean {
  return !!text(v.coupon_code) || num(v.coupon_value) !== null || num(v.coupon_percent) !== null;
}

/**
 * Is what the agent typed a DIFFERENT coupon from the one already on the ticket?
 *
 * The edit form is seeded from the ticket, so an approved coupon is sitting in
 * those inputs every time somebody opens Edit to fix a typo in the resolution
 * notes. Without this check, saving that form raises a fresh approval request
 * for a coupon the supervisor already approved — and withholds `compensation`
 * as though something were pending, wiping a legitimate value off the ticket.
 * The supervisor gets a queue of duplicates and the ticket loses data, for an
 * edit that never touched the coupon.
 *
 * Compared field by field on the parsed values, so "5" and "5.0" are the same
 * coupon and a whitespace change is not a new request.
 */
export function couponDiffers(draft: CouponInput, current: CouponFields): boolean {
  return (
    text(draft.coupon_code) !== (text(current.coupon_code) ?? null) ||
    num(draft.coupon_value) !== current.coupon_value ||
    num(draft.coupon_percent) !== current.coupon_percent
  );
}

/**
 * Split what the agent typed into what the ticket may keep now and what has to
 * wait for a supervisor.
 *
 * Everything about the coupon is withheld — including `compensation`, because a
 * ticket that says "Compensated" with no coupon on it reads as a coupon that
 * was issued and then lost.
 */
export function splitCouponForApproval(v: CouponInput): {
  /** Written to the ticket immediately. */
  ticket: CouponFields;
  /** Null when there is nothing to approve. */
  request: CouponFields | null;
} {
  const held: CouponFields = {
    coupon_code: text(v.coupon_code),
    coupon_value: num(v.coupon_value),
    coupon_percent: num(v.coupon_percent),
    compensation: text(v.compensation),
  };
  if (!isCouponRequested(v)) {
    // No coupon: `compensation` is just a statement of fact and belongs on the
    // ticket straight away.
    return {
      ticket: { ...held, coupon_code: null, coupon_value: null, coupon_percent: null },
      request: null,
    };
  }
  return {
    ticket: { coupon_code: null, coupon_value: null, coupon_percent: null, compensation: null },
    request: held,
  };
}

/**
 * The Yiji order a coupon is attached to, from either place it can live.
 *
 * Delivery needs an order id and nothing else. Until 2026-09-21 the only
 * source was `ticket.order_id`, which made a ticket a silent precondition for
 * compensating anyone — fine while every coupon came off a complaint, wrong
 * the moment one is given straight from the late-orders queue.
 *
 * The TICKET WINS when there is one: a coupon raised against a complaint is
 * about that complaint's order, and a stale id copied onto the request must
 * never quietly outrank it. The request's own id is the fallback for a coupon
 * that has no ticket at all.
 *
 * Blank strings collapse to null so a column that was written as `''` cannot
 * pass for an order id downstream.
 */
export function couponOrderId(request: {
  order_id?: string | null;
  ticket?: { order_id?: string | null } | null;
}): string | null {
  return request.ticket?.order_id?.trim() || request.order_id?.trim() || null;
}

/**
 * DINE-IN AND TAKEOUT NUMBERS ARE THE RESTAURANT'S (owner, 2026-10-11).
 *
 * For those two delivery types the "order number" an agent types is the
 * branch's own POS number, not a Yiji order id, so it must never be looked up
 * on Yiji. True when every listed type is Dine-in or Takeout.
 */
export function isRestaurantOrderNumber(deliveryType: string | null | undefined): boolean {
  const types = String(deliveryType ?? '')
    .split(',')
    .map((x) =>
      x
        .trim()
        .toLowerCase()
        .replace(/[\s_-]+/g, ''),
    )
    .filter(Boolean);
  return (
    types.length > 0 && types.every((x) => x === 'dinein' || x === 'takeout' || x === 'takeaway')
  );
}

/** The patch that puts an approved coupon onto its ticket. */
export function approvedCouponPatch(request: CouponFields): CouponFields {
  return {
    coupon_code: request.coupon_code,
    coupon_value: request.coupon_value,
    coupon_percent: request.coupon_percent,
    // An approved coupon IS compensation. Defaulting rather than trusting the
    // dropdown stops an approved coupon sitting on a ticket that still claims
    // the customer got nothing.
    compensation: request.compensation ?? 'Compensated',
  };
}

/** Why a request cannot be submitted, or null when it can. */
export function couponRequestProblem(v: CouponInput): 'none-requested' | 'bad-numbers' | null {
  if (!isCouponRequested(v)) return 'none-requested';
  const value = v.coupon_value.trim();
  const percent = v.coupon_percent.trim();
  const badValue = value !== '' && (num(value) === null || (num(value) as number) < 0);
  const pct = num(percent);
  const badPercent = percent !== '' && (pct === null || pct < 0 || pct > 100);
  return badValue || badPercent ? 'bad-numbers' : null;
}

/* ── Removing a ticket's coupon (owner, 2026-10-21, EMA-80) ──────────────── */

/**
 * Where the REMOVAL of a coupon has got to. Its own column (`removal_status`)
 * rather than a sixth `status`: every report and both portals read `status`
 * as the supervisor's DECISION, and a removal is not one - the row is kept as
 * the record of what was granted and when it was taken back.
 *
 *   pending      asked for; the worker has not finished yet.
 *   not_on_yiji  never reached the customer's app (pending / approved but not
 *                delivered / withheld) - removed in the CRM only.
 *   removed      taken off the customer's Yiji app and VERIFIED gone from both
 *                of their coupon lists.
 *   used         NOT removed: the customer already spent it on an order. The
 *                coupon stays, and so does "Compensated".
 *   failed       NOT removed: Yiji refused, or it is still in their app. The
 *                reason is in `removal_detail`; still "Compensated".
 */
export const COUPON_REMOVAL_STATUSES = [
  'pending',
  'not_on_yiji',
  'removed',
  'used',
  'failed',
  /* Taken back from the customer's app ("Send to Yiji" -> No), the coupon KEPT
     on record, withheld. FINAL: never sent or assigned again - Yiji refuses to
     re-grant it, and the owner ruled the CRM must not either (10 Dec 2026). The
     ticket stays Compensated: the customer was refunded instead. */
  'pulled_back',
] as const;
export type CouponRemovalStatus = (typeof COUPON_REMOVAL_STATUSES)[number];

/** Gone for good: off the ticket, and never in (or no longer in) the app. */
export function couponIsRemoved(row: { removal_status?: string | null }): boolean {
  return row.removal_status === 'removed' || row.removal_status === 'not_on_yiji';
}

/**
 * Does this coupon make its ticket "Compensated"?
 *
 * A request counts from the moment it EXISTS (owner, EMA-80: "Compensated only
 * once the request exists") - pending included - until it is rejected or
 * removed. A coupon whose removal failed or that was already used still
 * counts: the customer has, or had, it.
 */
export function couponCountsAsCompensation(row: {
  status?: string | null;
  removal_status?: string | null;
}): boolean {
  return (row.status ?? '').trim().toLowerCase() !== 'rejected' && !couponIsRemoved(row);
}

/** The ticket's Compensation value that matches its coupons. */
export function ticketCompensationFor(
  rows: ReadonlyArray<{ status?: string | null; removal_status?: string | null }>,
): 'Compensated' | 'Not Compensated' {
  return rows.some(couponCountsAsCompensation) ? 'Compensated' : 'Not Compensated';
}
