import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { readItems, updateItem } from '@directus/sdk';
import {
  approvedCouponPatch,
  couponOrderId,
  COUPON_APPROVED_STATUSES,
  type CouponApprovalStatus,
  type CouponReplacementTerms,
} from '@yiji/shared-types';
import { jobProducer } from '../../lib/job-producer.js';
import { directus } from '../../lib/directus.js';
import { assertCouponsOpen } from './maintenance.js';

/**
 * The supervisor's side of coupon approval.
 *
 * Approving is TWO writes and the order matters: the coupon goes onto the
 * ticket first, then the request is marked approved. Backwards, a failure
 * between them leaves a request that says "approved" with no coupon anywhere —
 * an agent tells the customer it is done and nothing was issued. This way the
 * same failure leaves a coupon on the ticket and a request still showing
 * pending, which is visible and re-decidable rather than silently wrong.
 */
export interface CouponApprovalRow {
  id: string;
  coupon_code: string | null;
  coupon_value: number | null;
  coupon_percent: number | null;
  compensation: string | null;
  reason: string | null;
  status: CouponApprovalStatus;
  /* The coupon's own terms, as the agent asked for them. */
  title: string | null;
  issuing_side: string | null;
  delivery_type: string | null;
  coupon_type: string | null;
  discount_category: string | null;
  valid_from: string | null;
  valid_to: string | null;
  max_discount: number | null;
  usage_limit: number | null;
  /** Yiji's total given discount limit, SAR. Decimal string from Postgres. */
  total_discount_limit?: number | string | null;
  /** The specific order item the coupon compensates, when it is about one. */
  item_name: string | null;
  /** Yiji's item id for that line — groupable where the name is not. */
  item_sku: string | null;
  /** Yes = cannot be used on an already-discounted item. */
  no_other_discounts: boolean | null;
  /**
   * The customer's number when the coupon was raised without a CONTACT.
   *
   * A late-order coupon has no contact row — the queue knows a phone, not a CRM
   * customer — so this is the only place the customer appears. It is also what
   * the coupon's TITLE is built from, which is why the two must agree.
   */
  customer_phone: string | null;
  brand_id: string | null;
  restaurant_id: string | null;
  /** True when a supervisor changed those terms before approving. */
  edited_by_admin: boolean | null;
  /**
   * DELIVERY, which is not the same thing as the decision.
   *
   * `yiji_coupon_user_id` is the receipt — present only once Yiji actually
   * holds the coupon. `yiji_push_error` is why it does not, in Yiji's own
   * words. Without both on screen an approved coupon that was refused looks
   * exactly like one the worker has not reached yet, and the customer is told
   * about compensation that does not exist.
   */
  yiji_coupon_user_id: string | null;
  yiji_pushed_at: string | null;
  yiji_push_error: string | null;
  /** Marked never-send — a test row, or honoured in the branch instead. */
  delivery_excluded: boolean | null;
  delivery_excluded_reason: string | null;
  /** Where it was raised (late_orders | ticket | yiji_api), 2026-11-09. */
  raised_from?: string | null;
  /**
   * Yiji's coupon id for a WITHHELD coupon, created there unassigned (owner,
   * 2026-10-06). Never a customer grant — that is `yiji_coupon_user_id`.
   */
  yiji_coupon_id?: string | null;
  /** Held because the customer has no Yiji account yet (EMA-49). */
  awaiting_signup_at?: string | null;
  signup_checked_at?: string | null;
  /**
   * Whether the request's phone has a Yiji account, as the WORKERS last found
   * it (incident 2026-10-26: the page itself never asks Yiji). Null/absent =
   * not checked yet - the card then says nothing.
   */
  yiji_customer_found?: boolean | null;
  yiji_customer_checked_at?: string | null;
  /**
   * EMA-80's removal state - read here so the card knows an approved coupon
   * that was taken back (or found USED) cannot be edited (owner, 2026-10-27).
   * Optional like the customer check: absent when the field is not applied.
   */
  removal_status?: string | null;
  /** What a removal / pull-back did, in words (worker-written). */
  removal_detail?: string | null;
  /**
   * EDIT IN PLACE (owner, 2026-11-15: edited from THIS page). `yiji_used_order`
   * = the customer already used it (no Edit); `edit_state` frozen = an edit is
   * running (switched off on Yiji), done / refused = the last edit's outcome,
   * `edit_detail` in the workers' words. Optional like the customer check.
   */
  yiji_used_order?: string | null;
  edited_at?: string | null;
  edit_state?: 'frozen' | 'done' | 'refused' | string | null;
  edit_detail?: string | null;
  edit_request_id?: string | null;
  /**
   * THE COMPENSATION RULE this coupon came from (owner, 2026-10-27), and
   * whether the agent changed its suggested terms. Optional: absent until the
   * fields are applied on the environment.
   */
  policy_rule?: { id: string; name: string | null } | string | null;
  differs_from_policy?: boolean | null;
  decided_at: string | null;
  decision_note: string | null;
  date_created: string | null;
  /**
   * The order, when this coupon was raised without a ticket (the late-orders
   * queue). `couponOrderId` prefers the ticket's when both exist.
   */
  order_id: string | null;
  /**
   * The vendor this coupon is for (MV-1) — whose platform delivers it. NULL on
   * rows written before MV-1 (the Yiji vendor until backfilled).
   */
  vendor?: string | null;
  ticket: {
    id: string;
    subject: string | null;
    complaint_type: string | null;
    /** Where the complaint came in (CRM, WhatsApp, social media…) — EMA-57. */
    complaint_source?: string | null;
    description: string | null;
    order_id: string | null;
    priority: string | null;
    status: string | null;
    store: {
      id: string;
      code: string | null;
      name: string | null;
      city: string | null;
      brand: { name: string | null } | null;
    } | null;
  } | null;
  contact: { id: string; name: string | null; phone: string | null } | null;
  requested_by: { id: string; first_name: string | null; email: string | null } | null;
  decided_by: { id: string; first_name: string | null; email: string | null } | null;
}

/**
 * The stored "has a Yiji account" answer (written by the workers' coupon
 * customer check). Optional in the read: the fields need a manual
 * `apply:fields`, and until then naming them 403s the WHOLE read - so the
 * queue falls back to reading without them rather than going empty.
 */
export const COUPON_CUSTOMER_CHECK_FIELDS = [
  'yiji_customer_found',
  'yiji_customer_checked_at',
] as const;

/** The edit-in-place columns (2026-11-12, manual apply:fields). */
export const COUPON_EDIT_FIELDS = [
  'yiji_used_order',
  'edited_at',
  'edit_state',
  'edit_detail',
  'edit_request_id',
] as const;

/** Optional too (EMA-80 + edit in place, manual apply:fields): read with the check fields. */
export const COUPON_OPTIONAL_FIELDS = [
  ...COUPON_CUSTOMER_CHECK_FIELDS,
  'removal_status',
  'removal_detail',
  ...COUPON_EDIT_FIELDS,
] as const;

/**
 * The compensation-rule columns (2026-10-27, manual apply:fields) - newest of
 * all, so tried FIRST together with the rest and dropped on their own when
 * missing: an environment without them still shows the customer check.
 */
export const COUPON_POLICY_FIELDS = [
  'differs_from_policy',
  'policy_rule.id',
  'policy_rule.name',
] as const;

export function useCouponApprovals(status: CouponApprovalStatus | 'all' = 'pending') {
  return useQuery({
    queryKey: ['coupon-approvals', status],
    // Short: several supervisors may be working the same queue, and a decision
    // taken next to you should not stay on screen as still-pending.
    refetchInterval: 30_000,
    queryFn: async () => {
      const read = async (extra: readonly string[]) =>
        (await directus.request(
          readItems(
            'coupon_approvals' as never,
            {
              fields: [...COUPON_APPROVAL_FIELDS, ...extra],
              // Newest first: a queue is worked from the top, and the request
              // that just came in is the one somebody is waiting on.
              sort: ['-date_created'],
              limit: -1,
              // "approved" is every APPROVED decision — 'edited' (terms amended)
              // and 'assigned' (delivered) included. Listing only two of the three
              // meant an amended approval matched NO tab and simply vanished.
              ...(status === 'all'
                ? {}
                : status === 'approved'
                  ? { filter: { status: { _in: [...COUPON_APPROVED_STATUSES] } } }
                  : { filter: { status: { _eq: status } } }),
            } as never,
          ),
        )) as unknown as CouponApprovalRow[];
      try {
        return await read([...COUPON_OPTIONAL_FIELDS, ...COUPON_POLICY_FIELDS]);
      } catch {
        /* The rule columns not applied here yet: without them. */
      }
      try {
        return await read(COUPON_OPTIONAL_FIELDS);
      } catch {
        /* Fields not applied in this environment yet: read without them. The
           card then shows no "no Yiji account" notice - never a Yiji call. */
        return read([]);
      }
    },
  });
}

const COUPON_APPROVAL_FIELDS = [
  'id',
  'coupon_code',
  'coupon_value',
  'coupon_percent',
  'compensation',
  'reason',
  'status',
  'decided_at',
  'decision_note',
  'date_created',
  'title',
  'issuing_side',
  'delivery_type',
  'coupon_type',
  'discount_category',
  'valid_from',
  'valid_to',
  'max_discount',
  'usage_limit',
  'total_discount_limit',
  'item_name',
  'item_sku',
  'no_other_discounts',
  'customer_phone',
  'brand_id',
  'restaurant_id',
  'edited_by_admin',
  'yiji_coupon_user_id',
  'yiji_pushed_at',
  'yiji_push_error',
  'delivery_excluded',
  'delivery_excluded_reason',
  'raised_from',
  'yiji_coupon_id',
  'awaiting_signup_at',
  'signup_checked_at',
  'order_id',
  'vendor',
  {
    ticket: [
      'id',
      'subject',
      'complaint_type',
      // EMA-57 (2026-10-07): the ticket's source, to review where
      // the complaint came from before approving.
      'complaint_source',
      'description',
      'order_id',
      'priority',
      'status',
      // The branch this complaint was about. The coupon's own
      // `restaurant_id` is Yiji's identifier — right for the push,
      // useless to read — so the readable name comes from here.
      { store: ['id', 'code', 'name', 'city', { brand: ['name'] }] },
    ],
  },
  { contact: ['id', 'name', 'phone'] },
  { requested_by: ['id', 'first_name', 'email'] },
  { decided_by: ['id', 'first_name', 'email'] },
] as const;

export interface DecideInput {
  row: CouponApprovalRow;
  approve: boolean;
  note: string;
  supervisorId: string | null;
  /**
   * Terms the supervisor changed before approving.
   *
   * A supervisor who thinks 50 SAR is too much has three honest options:
   * reject it, approve it as asked, or approve a smaller one. The third is what
   * actually happens and used to require rejecting and asking the agent to
   * redo it. Approving an amended request is recorded AS an amendment —
   * `edited_by_admin` — so the report can tell it apart from a straight
   * approval and an agent can see their number was changed.
   */
  edits?: Record<string, unknown> &
    Partial<
      Pick<
        CouponApprovalRow,
        | 'title'
        | 'issuing_side'
        | 'delivery_type'
        | 'coupon_type'
        | 'discount_category'
        | 'valid_from'
        | 'valid_to'
        | 'max_discount'
        | 'usage_limit'
        | 'total_discount_limit'
        | 'coupon_value'
        | 'coupon_percent'
        | 'item_name'
        | 'reason'
      >
    >;
}

export function useDecideCoupon() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ row, approve, note, supervisorId, edits }: DecideInput) => {
      // Amendments are applied to the REQUEST before the coupon is written from
      // it, so the ticket and the audited request can never tell different
      // stories about what was granted.
      const amended = edits && Object.keys(edits).length > 0 ? { ...row, ...edits } : row;
      if (approve) {
        /**
         * APPROVING SOMETHING THAT CANNOT BE DELIVERED IS THE FAILURE TO STOP.
         *
         * The history matters, because this guard has now been wrong twice in
         * the same way — by naming one route to the customer and treating it as
         * the only one.
         *
         * It first demanded a TICKET. Approving without one skipped the write
         * and marked the request approved anyway, so the page said "the coupon
         * is on the ticket" when it was on nothing at all.
         *
         * It was then narrowed to the ORDER, on the premise that the order "is
         * the only thing Yiji needs to deliver a coupon". THAT IS NO LONGER
         * TRUE, and arguably never was: `AddCompensationCoupon` grants by
         * `userId` with a nullable `orderId`, and the worker reaches it by
         * resolving the customer's PHONE (see `coupon-push.ts`). A WhatsApp
         * compensation has no order and delivers perfectly well.
         *
         * The symptom was precise: three real pending coupons — OPS-433RHNBB,
         * OPS-ZGTYPVZQ, OPS-A2KK9EL7 — could not be approved at all, because
         * this threw before anything was written (owner, 2026-10-01). Two of
         * them resolve to real Yiji customers and would have been delivered.
         *
         * So the question is no longer "is there an order?" but "is there ANY
         * way to reach this customer?" — an order, or a phone. Only a request
         * with neither is refused, which is the one case where approving would
         * record a compensation that nothing can carry out.
         *
         * A rejection is still allowed without either: turning something down
         * needs no destination.
         */
        /*
         * A WITHHELD COUPON NEEDS NO ROUTE AT ALL.
         *
         * `delivery_excluded` means "record this, do not send it" — the refund
         * customer who will not accept an app coupon. Nothing is going to Yiji,
         * so demanding a way to reach them is demanding a destination for a
         * journey nobody is making, and it would block the very case the
         * checkbox exists to serve (owner, 2026-10-01).
         *
         * Checked FIRST, before reachability, for the same reason the push
         * worker checks it before everything else: an excluded row must be
         * inert however it got here.
         */
        const withheld = row.delivery_excluded === true;
        const reachable =
          withheld ||
          Boolean(couponOrderId(row)) ||
          Boolean((row.customer_phone ?? row.contact?.phone ?? '').trim());
        if (!reachable) {
          throw new Error('COUPON_APPROVAL_NO_ORDER');
        }
        // The coupon reaches the ticket FIRST — see the note at the top — and
        // carries the AMENDED terms, not what the agent originally asked for.
        // A ticket-less coupon has nothing to stamp; the request itself is the
        // record, and the worker delivers it from `order_id`.
        if (row.ticket?.id) {
          await directus.request(
            updateItem('tickets' as never, row.ticket.id, approvedCouponPatch(amended) as never),
          );
        }
      }
      const decided = await directus.request(
        updateItem('coupon_approvals' as never, row.id, {
          ...(edits ?? {}),
          status: approve ? 'approved' : 'rejected',
          // An approval of changed terms is still an approval, but the report
          // has to be able to count it separately.
          edited_by_admin: approve && !!edits && Object.keys(edits).length > 0,
          decided_at: new Date().toISOString(),
          decided_by: supervisorId,
          // Only overwritten when something was actually typed. A supervisor
          // who saved amended terms wrote their REASON here; approving
          // afterwards without typing anything used to null it, deleting the
          // only account of why the numbers had changed.
          ...(note.trim() ? { decision_note: note.trim() } : {}),
        } as never),
      );

      /**
       * Hand the approval to Yiji — after the decision is safely recorded, and
       * without letting it affect the outcome.
       *
       * Deliberately not awaited into the result and deliberately swallowed. A
       * supervisor's decision is made the moment they make it; if Yiji is down,
       * or Redis is, the right behaviour is a coupon sitting at `approved` for
       * the worker to deliver later — not an error telling the supervisor their
       * approval failed when it did not. The gap between `approved` and
       * `assigned` is exactly the record of what has not reached Yiji yet.
       */
      if (approve) {
        void jobProducer.enqueueCouponPush(row.id).catch(() => {
          /* delivery is the worker's promise, not this click's */
        });
      }
      return decided;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['coupon-approvals'] });
      /*
       * THE DECISION CHANGED A TICKET, SO EVERY TICKET READER IS NOW STALE.
       *
       * Approving writes `compensation`, `coupon_code` and the amounts onto
       * the ticket, and the reports read exactly those columns. Only the queue
       * was invalidated, so a supervisor who approved a coupon and went to
       * Ticket breakdown saw the row WITHOUT its compensation and reasonably
       * concluded the approval had not worked (owner, 2026-09-17).
       *
       * `refetchOnWindowFocus` did not cover it: the report sets
       * `staleTime: 60_000`, and focus does not refetch data still considered
       * fresh — so the gap was up to a minute with nothing on screen saying so.
       */
      void qc.invalidateQueries({ queryKey: ['agent-reports'] });
      void qc.invalidateQueries({ queryKey: ['complaint-metrics'] });
      void qc.invalidateQueries({ queryKey: ['dashboard-metrics'] });
    },
  });
}

/**
 * Save amended terms WITHOUT deciding.
 *
 * Editing used to be inseparable from approving: the only way to keep a change
 * was to press Approve, so a supervisor who wanted to correct a date and come
 * back to the decision had to either approve early or lose the edit. This
 * writes the terms and leaves the request exactly where it was in the queue.
 *
 * Deliberately does NOT set `edited_by_admin`. That flag means "approved on
 * different terms than were asked for", which is a statement about a DECISION;
 * a pending request that has been tidied has not been decided yet, and the
 * coupon report counts amendments as an outcome.
 */
export function useSaveCouponTerms() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; edits: Record<string, unknown> }) =>
      directus.request(updateItem('coupon_approvals' as never, input.id, input.edits as never)),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['coupon-approvals'] }),
  });
}

/**
 * Try the delivery again after Yiji refused it.
 *
 * A refusal is recorded rather than retried — Yiji answers a settled "no" the
 * same way every time, and repeating it only buries the reason. That leaves the
 * coupon parked, which is right until somebody has DONE something about it:
 * corrected the order, or established that the customer really should get a
 * second coupon.
 *
 * So this is deliberately a human action. Clearing `yiji_push_error` is what
 * un-parks the row — the worker's delivery sweep picks up anything approved,
 * undelivered and unrefused — and the direct enqueue means the supervisor sees
 * the result now rather than within five minutes. The enqueue is best-effort
 * for the same reason it is on the approve path: if Redis is down the sweep
 * still gets there.
 */
export function useRetryCouponDelivery() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      await directus.request(
        updateItem('coupon_approvals' as never, id, { yiji_push_error: null } as never),
      );
      await jobProducer.enqueueCouponPush(id).catch(() => {
        /* the sweep is the safety net */
      });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['coupon-approvals'] }),
  });
}

/** The outcome of ONE edit in place, as the workers stamp it on the row. */
export type CouponEditState = 'working' | 'done' | 'refused';

/**
 * EDIT AN APPROVED COUPON IN PLACE, from the Coupon approvals page (owner,
 * 2026-11-15: here, not on the ticket). The SAME coupon - same code - takes
 * the new terms on Yiji and on its row; nothing is re-issued, so Yiji's
 * monthly report counts it once. The gateway checks `edit_approved_coupons`;
 * the workers refuse a used coupon, refuse an edit based on stale terms, and
 * prove the change by reading Yiji back. This waits (bounded) for THIS edit's
 * outcome - no Yiji call from the browser.
 */
export function useEditApprovedCoupon() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      id: string;
      terms: CouponReplacementTerms;
      reason: string;
      basedOn: string;
    }): Promise<{ state: CouponEditState; note: string | null }> => {
      await assertCouponsOpen();
      const editRequestId =
        globalThis.crypto?.randomUUID?.() ?? `e${Date.now()}${Math.random().toString(36).slice(2)}`;
      await jobProducer.editCoupon({
        couponApprovalId: input.id,
        editRequestId,
        terms: input.terms as unknown as Record<string, unknown>,
        reason: input.reason,
        basedOn: input.basedOn,
      });
      /* The worker switches the coupon off on Yiji, checks it, updates it,
         reads it back and switches it on - about ten calls. */
      const deadline = Date.now() + 75_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1500));
        const rows = (await directus.request(
          readItems(
            'coupon_approvals' as never,
            {
              filter: { id: { _eq: input.id } },
              fields: ['edit_request_id', 'edit_state', 'edit_detail'],
              limit: 1,
            } as never,
          ),
        )) as unknown as Array<{
          edit_request_id?: string | null;
          edit_state?: string | null;
          edit_detail?: string | null;
        }>;
        const r = rows?.[0];
        if (
          r?.edit_request_id === editRequestId &&
          (r.edit_state === 'done' || r.edit_state === 'refused')
        ) {
          return {
            state: r.edit_state === 'done' ? 'done' : 'refused',
            note: r.edit_detail ?? null,
          };
        }
      }
      return { state: 'working', note: null };
    },
    onSettled: () => {
      for (const key of [
        'coupon-approvals',
        'coupon-replacements',
        'all-compensation',
        'coupon-approval-facts',
        'coupon-spend',
        'admin-kpi',
        'agent-reports',
        'complaint-metrics',
        'dashboard-metrics',
      ]) {
        void qc.invalidateQueries({ queryKey: [key] });
      }
    },
  });
}
