import type { Logger } from 'pino';
import type { Yiji2CompensationEventJob } from '@yiji/shared-types';

/**
 * WHICH V2 EVENT CARRIES A MESSAGE FOR THE CUSTOMER (contract section 5;
 * owner, 17 Dec 2026: "crm send it automatically on approval").
 *
 *   - `compensation.decided`, decision `approved`: the coupon / credit message
 *     (`stage: decided`).
 *   - `compensation.proposed`, status `evidence_hold`: the photo request
 *     (`stage: evidence`), only when V2 put one in the event.
 *   - Rejected, expired and failed cases have none.
 *
 * The text is V2's own, in the customer's language (`message.language`,
 * Arabic when absent); the CRM never writes its own words here.
 */
export function customerMessageOf(job: Yiji2CompensationEventJob): string | null {
  const d = job.data as Record<string, unknown>;
  const m = d.message as Record<string, unknown> | undefined;
  if (!m || typeof m !== 'object') return null;
  const wanted =
    job.type === 'compensation.decided' && d.decision === 'approved'
      ? 'decided'
      : job.type === 'compensation.proposed' && d.status === 'evidence_hold'
        ? 'evidence'
        : null;
  if (!wanted || m.stage !== wanted) return null;
  const lang = m.language === 'en' ? 'en' : 'ar';
  const pick = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return pick(m[lang]) ?? pick(m.ar) ?? pick(m.en);
}

export interface CustomerMessageDeps {
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  /** The customer's phone: the CRM contact first, else V2's customer read. */
  phoneOf(vendorId: string, customerId: string): Promise<string | null>;
  /** One send per V2 event: true = this caller owns the send. */
  claim(eventId: string): Promise<boolean>;
  release(eventId: string): Promise<void>;
  /** The socket-gateway's `/jobs/compensation-message`; throws when not delivered. */
  deliver(m: {
    vendorId: string;
    phone: string;
    externalCustomerId: string;
    text: string;
    eventId: string;
    caseId: string;
  }): Promise<void>;
}

export type CustomerMessageOutcome = 'none' | 'sent' | 'already-sent' | 'no-customer' | 'no-phone';

export async function sendCustomerMessage(
  job: Yiji2CompensationEventJob,
  deps: CustomerMessageDeps,
  ctx: { vendorId: string; caseId: string; customerId: string | null },
): Promise<CustomerMessageOutcome> {
  const text = customerMessageOf(job);
  if (!text) return 'none';
  const log = { caseId: ctx.caseId, eventId: job.eventId, type: job.type };
  if (!ctx.customerId) {
    deps.logger.error(log, 'compensation message: the case names no customer - NOT sent');
    return 'no-customer';
  }
  const phone = await deps.phoneOf(ctx.vendorId, ctx.customerId);
  if (!phone) {
    deps.logger.error(log, 'compensation message: no phone for the customer - NOT sent');
    return 'no-phone';
  }
  if (!(await deps.claim(job.eventId))) {
    deps.logger.info(log, 'compensation message: already sent for this event');
    return 'already-sent';
  }
  try {
    await deps.deliver({
      vendorId: ctx.vendorId,
      phone,
      externalCustomerId: ctx.customerId,
      text,
      eventId: job.eventId,
      caseId: ctx.caseId,
    });
  } catch (err) {
    /* Not delivered: give the claim back so BullMQ's retry can send it. */
    await deps.release(job.eventId).catch(() => undefined);
    throw err;
  }
  deps.logger.info(log, 'compensation message: sent to the customer');
  return 'sent';
}
