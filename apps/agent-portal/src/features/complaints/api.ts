import { useQuery } from '@tanstack/react-query';
import { readItems } from '@directus/sdk';
import {
  displayContactName,
  normaliseTicketStatus,
  tenantTimeZone,
  zonedIso,
  type StoreSnapshot,
} from '@yiji/shared-types';
import { splitLocalDateTime, type ComplaintReportRow } from '@yiji/reports';
import { directus } from '../../lib/directus.js';

/**
 * The agent's own complaints, in the operations team's report shape.
 *
 * Same 24 columns as the manager's report — the format lives in `@yiji/reports`
 * so the two can never drift — but a narrower set of rows: an agent sees the
 * complaints assigned to them, the manager sees all of them.
 */

const DAY_MS = 86_400_000;

/**
 * The scope is enforced twice, on purpose.
 *
 * Directus already restricts the Agent role's ticket reads to
 * `assigned_agent = $CURRENT_USER` (see directus/bootstrap/src/roles.ts), so
 * this filter is redundant *today*. It is here because the page promises "my
 * complaints", and a page that silently widens when someone loosens a role
 * permission is the worst version of this feature: a table that still says
 * "mine" while showing the whole operation, with nothing on screen to say so.
 * Stating the scope in the query keeps the promise true regardless of the role
 * config.
 */
const MINE = { assigned_agent: { _eq: '$CURRENT_USER' } };

/**
 * A complaint row plus the few ticket fields the Tickets page works with but
 * the operations report has no column for. Kept as an extension rather than
 * pushed into the shared row, so the exported sheet stays exactly the ops
 * team's 24 columns.
 */
export interface AgentComplaintRow extends ComplaintReportRow {
  subject: string;
  firstRespondedAt: string | null;
  firstResponseDueAt: string | null;
  /** The ticket's vendor id (MV-4) — badge + filter when 2+ vendors are live. */
  vendor?: string | null;
  /** The chat this ticket came from, for the row's "Open chat" button. */
  conversation: string | null;
}

interface TicketRow {
  id: string;
  status: string;
  subject: string | null;
  complaint_date: string | null;
  first_responded_at: string | null;
  first_response_due_at: string | null;
  date_created: string | null;
  description: string | null;
  complaint_type: string | null;
  service_type: string | null;
  complaint_source: string | null;
  communication_method: string | null;
  response_desc: string | null;
  compensation: string | null;
  coupon_code: string | null;
  coupon_value: number | string | null;
  coupon_percent: number | string | null;
  order_snapshot: {
    orderId?: string | number | null;
    total?: number | string | null;
    brandName?: string | null;
    restaurantName?: string | null;
  } | null;
  /** The searchable copy of the order number — see the field list below. */
  order_id: string | null;
  store_snapshot: StoreSnapshot | null;
  contact: { name: string | null; phone: string | null } | null;
  vendor?: string | { id?: string | null } | null;
  conversation?: string | null;
}

/** Numeric cell that tolerates the sheet's `-`, `""` and `"102.85 SR"`. */
function toNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const m = /-?\d+(\.\d+)?/.exec(v.replace(/,/g, ''));
  return m ? Number(m[0]) : null;
}

const FIELDS = [
  'id',
  'status',
  'subject',
  'complaint_date',
  'first_responded_at',
  'first_response_due_at',
  'date_created',
  'description',
  'complaint_type',
  'service_type',
  'complaint_source',
  'communication_method',
  'response_desc',
  'compensation',
  'coupon_code',
  'coupon_value',
  'coupon_percent',
  'order_snapshot',
  /*
   * THE SEARCHABLE ORDER NUMBER, and the reason it is a COLUMN.
   *
   * `order_snapshot` is json, which Directus cannot filter — which is exactly
   * why `tickets.order_id` exists beside it. It was not requested here, so
   * `orderNumber` below was built from the snapshot alone and a ticket with no
   * snapshot was unfindable by its order number (ops, 2026-10-03).
   *
   * A ticket raised from the LATE-ORDERS queue is precisely that case: it is
   * created with `order_id` set and no snapshot at all, so the number was in
   * the database and invisible to the search above it.
   */
  'order_id',
  'store_snapshot',
  { contact: ['name', 'phone'] },
  // Whose customer (MV-4). `tickets.vendor` predates MV-1, so it is safe here.
  'vendor',
  // The chat behind the ticket: each row offers "Open chat" (owner, 2026-10-11).
  'conversation',
] as const;

/**
 * `agentName` is passed in rather than joined: every row here belongs to the
 * signed-in agent by construction, so reading it back per ticket would be a
 * relational query for a value we already hold.
 */
export function toComplaintRow(t: TicketRow, agentName: string): AgentComplaintRow {
  // When it HAPPENED, not when it was typed in. Older tickets have no
  // complaint_date, so they keep dating from creation rather than going blank.
  const when = splitLocalDateTime(t.complaint_date ?? t.date_created);
  const snap = t.order_snapshot ?? null;
  return {
    id: t.id,
    vendor: typeof t.vendor === 'string' ? t.vendor : (t.vendor?.id ?? null),
    ...when,
    // Store-derived columns are filled by joinComplaintStores on the page,
    // which owns the store index. Blank here rather than guessed, so an
    // unjoined row is visibly unjoined.
    chain: '',
    area: '',
    brand: snap?.brandName?.trim() ?? '',
    city: '',
    restaurantName: snap?.restaurantName?.trim() ?? '',
    // Filled by the store join; blank until then.
    storeCode: '',
    yijiRestaurantId: '',
    storeMapped: false,
    serviceType: t.service_type ?? '',
    complaintType: t.complaint_type ?? '',
    /*
     * THROUGH `displayContactName`, like the status beside it (ops,
     * 2026-10-05: *"the customer's name initially is the phone number but in a
     * different format, currently +966. it should be 05."*).
     *
     * Most customers have no name, so what lands in the column is whatever the
     * source sent — and the sources disagree. Measured on PRODUCTION:
     * **100 of 296 contacts carry a `+966…` name** while the `phone` column
     * beside them is correctly `05…`. One customer therefore reads two ways on
     * one screen, and two customers with the same number look like different
     * people.
     *
     * The helper already resolves this and already rejects a machine address;
     * it simply was not reached from here. Fixing it at the QUERY rather than
     * at each render site is the point — the render sites are how they drifted
     * apart in the first place.
     */
    customerName: displayContactName(t.contact?.name, t.contact?.phone),
    customerMobile: t.contact?.phone ?? '',
    complaintDescription: t.description ?? '',
    responseDesc: t.response_desc ?? '',
    complaintSource: t.complaint_source ?? '',
    orderAmount: toNumber(snap?.total),
    /* The COLUMN first, the snapshot second. The column is the one that is
       always written; the snapshot is absent on a late-order ticket. Either
       alone leaves a real order number unsearchable. */
    orderNumber: String(t.order_id ?? snap?.orderId ?? ''),
    communicationMethod: t.communication_method ?? '',
    couponCode: t.coupon_code ?? '',
    couponValue: toNumber(t.coupon_value),
    couponPercent: toNumber(t.coupon_percent),
    /*
     * NORMALISED, like the admin report already does (EMA-31, 2026-10-04).
     *
     * The stored value is NOT always one of `open | pending | solved`. Retired
     * spellings are deliberately never rewritten in place — `enums.ts` says so:
     * 1,671 of staging's tickets are `closed` imported history, and rewriting
     * them would destroy the only record of what operations actually filed.
     * Every READER is meant to normalise instead. This one did not.
     *
     * The cost was total and silent: the status tiles compare against the
     * canonical three, so a `closed`, `new` or `resolved` ticket matched NONE
     * of them and was invisible under every filter except All. Measured on
     * staging: 1,692 of 1,694 tickets — 99% — unfilterable. That is what
     * prompted the request for "a filter to show open ones": the filter was
     * there and appeared not to work.
     *
     * It matters for production too. Prod is clean today (74 solved, 1 open)
     * only because the historical import has not landed yet; EMA-30 brings the
     * same 1,671 `closed` rows with it.
     *
     * `normaliseTicketStatus` is the same function the admin report uses, so
     * the two screens can no longer disagree about one ticket.
     */
    complaintStatus: normaliseTicketStatus(t.status),
    agent: agentName,
    compensation: t.compensation ?? '',
    // The agent queue never shows the audit stamp; the admin report does.
    lastModifiedBy: '',
    lastModifiedAt: '',
    storeSnapshot: t.store_snapshot ?? null,
    subject: t.subject ?? '',
    firstRespondedAt: t.first_responded_at ?? null,
    firstResponseDueAt: t.first_response_due_at ?? null,
    conversation: t.conversation ?? null,
  };
}

/**
 * `days` of null means no rolling window. The Tickets page passes null and a
 * BUSINESS-DAY `range` instead (owner, 2026-10-15: the page opens on
 * yesterday -> today, for everyone).
 */
/**
 * The business-day window a From/To pair means, as ISO stamps — the same rule
 * as the admin portal's `businessDayWindow` (apps/admin-portal/src/lib/date-range.ts).
 *
 * A business day runs 08:00 to 04:00 the next morning and is named after the
 * day it opened, so `from=to=2026-10-14` is `2026-10-14T08:00:00` through
 * `2026-10-15T04:00:00`: a ticket raised at 01:00 on the 15th belongs to the
 * 14th. Local stamps without a zone, matching how the admin reports filter.
 */
export function ticketBusinessWindow(from: string, to: string): { fromIso: string; toIso: string } {
  const close = new Date(`${to}T00:00:00Z`);
  close.setUTCDate(close.getUTCDate() + 1);
  return {
    /* CLIENT TIME, SAID OUT LOUD (2 Dec 2026; ours = Riyadh +03:00). Without a zone Directus reads
       the stamp as UTC, so 08:00 became 11:00 Riyadh and every report's day ran
       11:00-07:00 instead of 08:00-04:00. Verified on prod. */
    fromIso: zonedIso(from, '08:00:00', tenantTimeZone()),
    toIso: zonedIso(close.toISOString().slice(0, 10), '04:00:00', tenantTimeZone()),
  };
}

/**
 * WHOSE TICKETS TO SHOW.
 *
 * `'me'` is the page's default and what it has always done. `'all'` and a
 * specific agent id were added because the scope was invisible and absolute:
 * an Administrator opening Tickets saw nothing but their own, and a ticket
 * raised from the late-orders queue belongs to the agent who decided it — so
 * the owner, looking for Shatha's late-preparation ticket, correctly saw an
 * empty page and reasonably read it as missing data (owner, 2026-09-30).
 */
export type ComplaintScope = 'me' | 'all' | (string & {});

export function useMyComplaints(
  days: number | null,
  agentName: string,
  scope: ComplaintScope = 'me',
  /** Business days, inclusive; either end may be '' for open-ended. */
  range?: { from: string; to: string } | null,
) {
  return useQuery({
    queryKey: ['my-complaints', days, agentName, scope, range?.from ?? '', range?.to ?? ''],
    staleTime: 60_000,
    queryFn: async (): Promise<AgentComplaintRow[]> => {
      const since = days == null ? null : new Date(Date.now() - days * DAY_MS).toISOString();
      /*
       * `'all'` sends NO agent clause and lets Directus decide.
       *
       * That is the honest scope rather than a wider promise: a WeCare Agent's
       * role still restricts their reads to their own tickets, so picking "All"
       * shows them exactly what they were always allowed to see. A supervisor,
       * admin or the owner has an unscoped read rule and sees the operation.
       * The page cannot grant access it does not have, and does not pretend to.
       */
      const who =
        scope === 'all' ? null : scope === 'me' ? MINE : { assigned_agent: { _eq: scope } };
      /* BUSINESS days on `date_created` (owner, 2026-10-15). An empty end is
         open, so clearing a date widens the window rather than emptying it. */
      const w = range
        ? ticketBusinessWindow(range.from || '0000-01-01', range.to || '9999-12-31')
        : null;
      const clauses = [
        ...(who ? [who] : []),
        ...(since ? [{ date_created: { _gte: since } }] : []),
        ...(w && range?.from ? [{ date_created: { _gte: w.fromIso } }] : []),
        ...(w && range?.to ? [{ date_created: { _lte: w.toIso } }] : []),
      ];
      const filter =
        clauses.length === 0 ? undefined : clauses.length === 1 ? clauses[0] : { _and: clauses };
      const rows = (await directus.request(
        readItems('tickets', {
          limit: -1,
          ...(filter ? { filter } : {}),
          sort: ['-date_created'],
          fields: FIELDS as never,
        }),
      )) as TicketRow[];
      return rows.map((r) => toComplaintRow(r, agentName));
    },
  });
}
