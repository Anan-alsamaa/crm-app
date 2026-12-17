import type { Queue } from 'bullmq';
import type { Logger } from 'pino';
import { createItem, readItems, readUsers, updateItem } from '@directus/sdk';
import {
  COMPENSATION_CASES_COLLECTION,
  COMPENSATION_ESCALATION_FALLBACK_ROLES,
  COMPENSATION_ESCALATION_SETTING_KEY,
  caseFieldsFromDecided,
  caseFieldsFromEscalated,
  caseFieldsFromGrant,
  caseFieldsFromWire,
  escalationRolesFor,
  formatCaseMoney,
  mergeCaseStatus,
  parseCompensationEscalationRoles,
  ticketCompensationForCase,
  type CompensationCasePatch,
  type CompensationCaseRow,
  type NotificationJob,
  type Yiji2CompensationEventJob,
} from '@yiji/shared-types';
import type { YijiDirectusClient } from '@yiji/shared-config';
import { describeError } from '../lib/errors.js';
import { sendCustomerMessage, type CustomerMessageDeps } from './compensation-customer-message.js';

/**
 * YIJI V2 COMPENSATION EVENTS (owner, 18 Nov 2026; contract
 * `auto-compensation-contract.md` of 2026-11-17). Yiji v2 ONLY: v1 sends no
 * such events and nothing here reads or writes a v1 row.
 *
 *   - `compensation.proposed`: the case is created or updated on its row
 *     (`compensation_cases`, keyed by `case_id`) and gets ONE CRM ticket
 *     (design choice 1, to confirm with the owner). Agents see it through
 *     that ticket (design choice 3: no V2 list route).
 *   - `compensation.decided`: the decision, who made it, the calculated and
 *     issued amounts, the wallet entry / coupon / grant ids, or the failure.
 *     The ticket's Compensation follows (approved -> Compensated; rejected,
 *     expired, failed -> Not Compensated).
 *   - `compensation.escalated`: the row records it, and every active user of
 *     the CRM roles the Administrator mapped to V2's `escalate_to` is told
 *     (design choice 2), plus the Administrator on EVERY escalation (owner
 *     rule, 18 Nov 2026). Roles by NAME (the recipients trap); nobody
 *     active at all -> an error log.
 *
 *   - `coupon.granted` WITHOUT `pending_grant_id` (review follow-up, 18 Nov):
 *     a coupon case's grant. Its `code` (and `coupon_id`) go on the case row
 *     found by `grant_id`. V2 usually sends it BEFORE `compensation.decided`,
 *     which is the event that carries the `grant_id`; so the grant is first
 *     held in Redis (`grantStash`, 30 days) and each side writes, then looks
 *     for the other: whichever arrives second (or both, racing) puts the code
 *     on the row. A grant that matches no case (a CRM coupon's own grant) only
 *     sits in the stash until it lapses. `coupon_approvals` and the
 *     pending-grants job are never read or written here.
 *
 * Idempotent: the row is found by `case_id`, the ticket by its external id,
 * notification job ids carry the case and the user. An older event arriving
 * after a newer one never moves the case back (`last_event_at`,
 * `mergeCaseStatus`). The job never calls V2.
 */
export type Yiji2CompensationEventOutcome =
  | 'case-created'
  | 'case-updated'
  | 'escalation-sent'
  | 'escalation-no-recipient'
  | 'no-vendor'
  | 'waiting-for-gateway'
  | 'coupon-recorded'
  | 'coupon-held';

/** Where a compensation grant waits for the decision that names its case. */
export interface CompensationGrantStash {
  put(vendorKey: string, grantId: string, grant: CompensationGrant): Promise<void>;
  get(vendorKey: string, grantId: string): Promise<CompensationGrant | null>;
}
export interface CompensationGrant {
  coupon_code: string;
  coupon_id?: string;
}

/** How long a grant waits for its decision (V2 sends them seconds apart). */
export const COMPENSATION_GRANT_STASH_MS = 30 * 24 * 60 * 60 * 1000;

export interface Yiji2CompensationEventDeps {
  directus: YijiDirectusClient;
  logger: Logger;
  notificationsQueue?: Pick<Queue, 'add'>;
  /** The CRM vendor (UUID) of `yiji2:<platform id>`; null = no such v2 vendor. */
  vendorOf(vendorKey: string): Promise<{ id: string } | null>;
  /**
   * True while an agent-logged case may still be on its way from the gateway
   * (it records the case on the agent's own ticket from V2's answer). The
   * job then waits (throws, BullMQ retries) instead of opening a second
   * ticket. Absent = never wait.
   */
  mayWaitForGateway?: boolean;
  /** Absent = a grant that arrives before its decision is not kept (logged). */
  grantStash?: CompensationGrantStash;
  /** Absent = V2's customer message is not sent (logged once per event). */
  customerMessage?: CustomerMessageDeps;
  now?: () => number;
}

type Row = Partial<CompensationCaseRow> & { id: string };

const ROW_FIELDS = [
  'id',
  'case_id',
  'ticket',
  'status',
  'last_event_at',
  'vendor',
  'has_photos',
  'grant_id',
  'coupon_id',
  'coupon_code',
  'customer_id',
];

async function findCase(deps: Yiji2CompensationEventDeps, caseId: string): Promise<Row | null> {
  const rows = (await deps.directus.request(
    readItems(
      COMPENSATION_CASES_COLLECTION as never,
      { filter: { case_id: { _eq: caseId } }, fields: ROW_FIELDS, limit: 1 } as never,
    ),
  )) as unknown as Row[];
  return rows?.[0] ?? null;
}

/** The v2 vendor's case that carries this grant (from its decision). */
async function findCaseByGrant(
  deps: Yiji2CompensationEventDeps,
  vendor: string,
  grantId: string,
): Promise<Row | null> {
  const rows = (await deps.directus.request(
    readItems(
      COMPENSATION_CASES_COLLECTION as never,
      {
        filter: { vendor: { _eq: vendor }, grant_id: { _eq: grantId } },
        fields: ROW_FIELDS,
        limit: 2,
      } as never,
    ),
  )) as unknown as Row[];
  return rows?.length === 1 ? rows[0]! : null;
}

/** The grant's code (and coupon id) on the row; nothing else is touched. */
async function putGrantOnCase(
  deps: Yiji2CompensationEventDeps,
  row: Row,
  grant: CompensationGrant,
): Promise<boolean> {
  if (row.coupon_code === grant.coupon_code && (!grant.coupon_id || row.coupon_id)) return false;
  await deps.directus.request(
    updateItem(COMPENSATION_CASES_COLLECTION as never, row.id, {
      coupon_code: grant.coupon_code,
      ...(grant.coupon_id && !row.coupon_id ? { coupon_id: grant.coupon_id } : {}),
    } as never),
  );
  return true;
}

async function compensationGrant(
  job: Extract<Yiji2CompensationEventJob, { type: 'coupon.granted' }>,
  deps: Yiji2CompensationEventDeps,
  vendor: string,
): Promise<Yiji2CompensationEventOutcome> {
  const f = caseFieldsFromGrant(job.data as Record<string, unknown>);
  const grantId = f.grant_id!;
  const grant: CompensationGrant = {
    coupon_code: f.coupon_code!,
    ...(f.coupon_id ? { coupon_id: f.coupon_id } : {}),
  };
  const log = { eventId: job.eventId, grantId };
  /* Held FIRST, then looked for: a decision written meanwhile reads it. */
  if (deps.grantStash) await deps.grantStash.put(job.vendorKey, grantId, grant);
  const row = await findCaseByGrant(deps, vendor, grantId);
  if (!row) {
    deps.logger.info(
      { ...log, held: !!deps.grantStash },
      'yiji2 coupon.granted: no compensation case carries this grant yet - held for its decision',
    );
    return 'coupon-held';
  }
  const changed = await putGrantOnCase(deps, row, grant);
  deps.logger.info(
    { ...log, caseId: row.case_id, changed },
    'yiji2 coupon.granted: coupon code recorded on the compensation case',
  );
  return 'coupon-recorded';
}

/** Only the columns this event may change (status by the merge rule). */
export function rowPatch(
  stored: Row | null,
  incoming: CompensationCasePatch,
  at: string,
): CompensationCasePatch {
  const out: CompensationCasePatch = { ...incoming };
  delete out.case_id;
  const storedAt = stored?.last_event_at ? Date.parse(stored.last_event_at) : NaN;
  const older = !Number.isNaN(storedAt) && storedAt > Date.parse(at);
  if ('status' in incoming) {
    const merged = mergeCaseStatus(stored?.status, incoming.status);
    /* An older open status never replaces a newer one (held -> proposed). */
    if (older && merged === incoming.status && stored?.status) out.status = stored.status;
    else out.status = merged;
  }
  /* The customer's or the agent's word that photos exist is never taken back
     by a late or re-delivered earlier event (1.3 of the V2 samples). */
  if (stored?.has_photos === true && incoming.has_photos === false) out.has_photos = true;
  out.last_event_at = older ? stored!.last_event_at! : new Date(at).toISOString();
  return out;
}

export async function processYiji2CompensationEvent(
  job: Yiji2CompensationEventJob,
  deps: Yiji2CompensationEventDeps,
): Promise<Yiji2CompensationEventOutcome> {
  const { directus, logger } = deps;
  const log = { eventId: job.eventId, type: job.type };
  const vendor = await deps.vendorOf(job.vendorKey);
  if (!vendor) {
    logger.error(
      { ...log, vendorKey: job.vendorKey },
      'yiji2 compensation event: no Yiji v2 vendor row for this key - not recorded',
    );
    return 'no-vendor';
  }
  if (job.type === 'coupon.granted') return compensationGrant(job, deps, vendor.id);
  const data = job.data as Record<string, unknown>;
  const incoming =
    job.type === 'compensation.proposed'
      ? caseFieldsFromWire(data)
      : job.type === 'compensation.decided'
        ? caseFieldsFromDecided(data)
        : caseFieldsFromEscalated(data);
  const caseId = incoming.case_id!;
  const stored = await findCase(deps, caseId);

  if (
    !stored &&
    job.type === 'compensation.proposed' &&
    incoming.logged_by_agent &&
    deps.mayWaitForGateway
  ) {
    /* An agent logged this from a ticket: the gateway records the case on
       THAT ticket from V2's answer. Wait for it rather than open a second. */
    logger.info(
      { ...log, caseId },
      'yiji2 compensation: agent-logged case - waiting for the gateway',
    );
    throw new Error('agent-logged compensation case not recorded by the gateway yet');
  }

  const patch = rowPatch(stored, incoming, job.at);
  /* NO TICKET PER CASE (owner, 17 Dec 2026: "dont need a ticket"). A case
     is decided from the Compensation cases page. A case an agent logged
     from a ticket keeps that ticket (the gateway links it). */
  let ticketId = stored?.ticket ?? null;

  let outcome: Yiji2CompensationEventOutcome;
  if (stored) {
    await directus.request(
      updateItem(COMPENSATION_CASES_COLLECTION as never, stored.id, patch as never),
    );
    outcome = 'case-updated';
  } else {
    try {
      await directus.request(
        createItem(
          COMPENSATION_CASES_COLLECTION as never,
          {
            ...patch,
            case_id: caseId,
            vendor: vendor.id,
          } as never,
        ),
      );
      outcome = 'case-created';
    } catch (err) {
      /* The unique case_id: a racing writer (the gateway or a parallel job)
         created it first. Apply this event to that row instead. */
      const raced = await findCase(deps, caseId).catch(() => null);
      if (!raced) throw err;
      await directus.request(
        updateItem(
          COMPENSATION_CASES_COLLECTION as never,
          raced.id,
          rowPatch(raced, incoming, job.at) as never,
        ),
      );
      ticketId = raced.ticket ?? ticketId;
      outcome = 'case-updated';
    }
  }

  /* A coupon case's grant may have come first: its code is held for us. */
  if (job.type === 'compensation.decided' && patch.grant_id && deps.grantStash) {
    try {
      const grant = await deps.grantStash.get(job.vendorKey, patch.grant_id);
      const row = grant ? await findCase(deps, caseId) : null;
      if (grant && row && row.grant_id === patch.grant_id) {
        await putGrantOnCase(deps, row, grant);
        logger.info(
          { ...log, caseId, grantId: patch.grant_id },
          'yiji2 compensation: coupon code from the earlier coupon.granted recorded',
        );
      }
    } catch (err) {
      /* The decision is recorded; BullMQ retries this job and it is idempotent. */
      logger.warn(
        { ...log, caseId, err: describeError(err) },
        'yiji2 compensation: held coupon code not recorded yet - retrying',
      );
      throw err;
    }
  }

  /* The ticket's Compensation follows the decision; nothing else about it. */
  const comp = job.type === 'compensation.decided' ? ticketCompensationForCase(patch.status) : null;
  if (comp && ticketId) {
    try {
      await directus.request(
        updateItem('tickets' as never, ticketId, { compensation: comp } as never),
      );
    } catch (err) {
      logger.warn(
        { ...log, caseId, ticketId, err: describeError(err) },
        'yiji2 compensation: ticket Compensation not updated (the case row is)',
      );
    }
  }
  logger.info(
    { ...log, caseId, ticketId, status: patch.status, outcome },
    'yiji2 compensation event',
  );

  /* V2's message for the customer, in their chat (owner, 17 Dec 2026). A
     failed delivery throws: BullMQ retries; the row writes above are
     idempotent and the send is claimed once per event. */
  if (deps.customerMessage) {
    await sendCustomerMessage(job, deps.customerMessage, {
      vendorId: vendor.id,
      caseId,
      customerId: incoming.customer_id ?? stored?.customer_id ?? null,
    });
  } else if ((job.data as { message?: unknown }).message) {
    logger.warn(
      { ...log, caseId },
      'yiji2 compensation: customer message NOT sent (no sender wired)',
    );
  }

  if (job.type === 'compensation.escalated') return notifyEscalation(job, deps, caseId, incoming);
  return outcome;
}

/** The Administrator's mapping, or the defaults when it cannot be read. */
async function escalationMapping(deps: Yiji2CompensationEventDeps) {
  try {
    const rows = (await deps.directus.request(
      readItems(
        'app_settings' as never,
        {
          filter: { key: { _eq: COMPENSATION_ESCALATION_SETTING_KEY } },
          fields: ['value'],
          limit: 1,
        } as never,
      ),
    )) as unknown as Array<{ value?: unknown }>;
    return parseCompensationEscalationRoles(rows?.[0]?.value ?? null);
  } catch (err) {
    deps.logger.warn(
      { err: describeError(err) },
      'yiji2 compensation: escalation setting unreadable - the default manager roles are told',
    );
    return parseCompensationEscalationRoles(null);
  }
}

async function activeUsersIn(
  deps: Yiji2CompensationEventDeps,
  roleNames: readonly string[],
): Promise<string[]> {
  if (!roleNames.length) return [];
  const users = (await deps.directus.request(
    readUsers({
      filter: { status: { _eq: 'active' }, role: { name: { _in: [...roleNames] } } },
      fields: ['id'],
      limit: -1,
    } as never) as never,
  )) as unknown as Array<{ id: string }>;
  return (users ?? []).map((u) => u.id);
}

async function notifyEscalation(
  job: Extract<Yiji2CompensationEventJob, { type: 'compensation.escalated' }>,
  deps: Yiji2CompensationEventDeps,
  caseId: string,
  p: CompensationCasePatch,
): Promise<Yiji2CompensationEventOutcome> {
  const { logger } = deps;
  if (!deps.notificationsQueue) {
    logger.error({ caseId }, 'yiji2 compensation escalated: no notifications queue - nobody told');
    return 'escalation-no-recipient';
  }
  const mapping = await escalationMapping(deps);
  const roles = escalationRolesFor(mapping, p.escalate_to);
  /* Read failures throw: BullMQ retries, and the job ids keep it to one each.
     `roles` always holds the Administrator (owner rule, 18 Nov 2026). */
  const recipients = await activeUsersIn(deps, roles);
  const mappedOnly = roles.filter((r) => !COMPENSATION_ESCALATION_FALLBACK_ROLES.includes(r));
  if (mappedOnly.length && recipients.length) {
    const mappedUsers = await activeUsersIn(deps, mappedOnly);
    if (!mappedUsers.length)
      logger.warn(
        { caseId, escalateTo: p.escalate_to, roles: mappedOnly },
        'yiji2 compensation escalated: the mapped roles have no active user - only the Administrator is told',
      );
  }
  if (!recipients.length) {
    logger.error(
      { caseId, escalateTo: p.escalate_to, roles },
      'yiji2 compensation escalated: NOBODY to tell - no active user in the mapped roles or Administrator',
    );
    return 'escalation-no-recipient';
  }
  const total =
    p.order_total_minor != null ? formatCaseMoney(p.order_total_minor, p.order_currency) : null;
  const title = `V2 compensation escalated to ${p.escalate_to ?? 'management'}: ${p.row_key ?? caseId}`;
  const body = [
    `Yiji V2 escalated compensation case #${caseId} (order ${p.order_number ?? '?'}${total ? `, ${total}` : ''}).`,
    p.escalation_condition
      ? `Condition: ${p.escalation_condition}${p.escalation_condition_known === false ? ' (amount not known in the order currency - V2 escalated rather than guess)' : ''}.`
      : null,
    'Open Compensation cases to see it. Every case still needs an agent’s approval.',
  ]
    .filter(Boolean)
    .join(' ');
  await Promise.all(
    recipients.map((recipientId) =>
      deps.notificationsQueue!.add(
        'compensation-escalated',
        {
          recipientId,
          type: 'escalation',
          title,
          body,
          link: `/compensation-cases?case=${caseId}`,
          payload: {
            kind: 'compensation_escalated',
            caseId,
            escalateTo: p.escalate_to ?? null,
          },
        } satisfies NotificationJob,
        { jobId: `compensation-escalated-${caseId}-${recipientId}` },
      ),
    ),
  );
  logger.info(
    { caseId, escalateTo: p.escalate_to, roles, told: recipients.length },
    'yiji2 compensation escalated: notified',
  );
  return 'escalation-sent';
}
