import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import { isDialablePhone, normalizePhone, type CustomerPushJob } from '@yiji/shared-types';

/**
 * THE CUSTOMER'S COMPENSATION MESSAGE, IN THEIR CHAT (owner, 17 Dec 2026:
 * "crm send it automatically on approval").
 *
 * Yiji V2 sends no message to the customer: it renders the policy's text into
 * its event, and the CRM delivers it (auto-compensation-contract.md section
 * 5). The workers call this route with that text once per V2 event; it finds
 * (or opens) the customer's chat, posts the text as an AUTOMATIC message
 * (`sender_type 'agent'`, no `sender_user` - the welcome's convention, so it
 * never counts as an agent's answer), shows it live, and pushes it to the app
 * when the customer is not looking at the chat.
 *
 * Service token only: the body names the vendor, the phone and the words, so
 * no person may reach it.
 */
export const CompensationMessageBody = z
  .object({
    /** The CRM vendor (UUID) the case belongs to. */
    vendorId: z.string().trim().min(1).max(64),
    phone: z.string().trim().min(1).max(32),
    externalCustomerId: z.string().trim().max(64).nullish(),
    text: z.string().trim().min(1).max(2000),
    eventId: z.string().trim().min(1).max(128),
    caseId: z.string().trim().min(1).max(64),
  })
  .strict();
export type CompensationMessageBody = z.infer<typeof CompensationMessageBody>;

export interface CompensationMessageDeps {
  serviceToken: string | undefined;
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  startConversation(
    vendorId: string,
    phone: string,
  ): Promise<{ conversationId: string; created: boolean }>;
  persistAutomated(
    conversationId: string,
    text: string,
  ): Promise<{ id: string; createdAt: string }>;
  /** Live delivery: the thread's room and every agent's inbox. */
  emitNew(
    conversationId: string,
    message: { id: string; content: string; createdAt: string },
  ): void;
  customerWatching(conversationId: string): Promise<boolean>;
  platformVendorIdOf(conversationId: string): Promise<string | null>;
  enqueueCustomerPush(job: CustomerPushJob): Promise<unknown>;
}

const bearer = (h: unknown) =>
  typeof h === 'string' && h.startsWith('Bearer ') ? h.slice(7).trim() : '';

export function registerCompensationMessageRoute(
  app: FastifyInstance,
  deps: CompensationMessageDeps,
): void {
  app.post('/jobs/compensation-message', async (req, reply) => {
    const token = bearer(req.headers.authorization);
    if (!deps.serviceToken || token !== deps.serviceToken)
      return reply.code(403).send({ ok: false, error: 'service token required' });
    const parsed = CompensationMessageBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: 'invalid body' });
    const b = parsed.data;
    const phone = normalizePhone(b.phone);
    if (!isDialablePhone(phone))
      return reply.code(400).send({ ok: false, error: 'not a dialable phone number' });

    const { conversationId, created } = await deps.startConversation(b.vendorId, phone);
    const saved = await deps.persistAutomated(conversationId, b.text);
    deps.emitNew(conversationId, { id: saved.id, content: b.text, createdAt: saved.createdAt });
    let pushed = false;
    try {
      if (!(await deps.customerWatching(conversationId))) {
        const platformVendorId = await deps.platformVendorIdOf(conversationId);
        await deps.enqueueCustomerPush({
          conversationId,
          phone,
          externalCustomerId: b.externalCustomerId ?? null,
          preview: b.text.replace(/\s+/g, ' ').trim().slice(0, 140),
          sentAt: saved.createdAt,
          ...(platformVendorId ? { vendorId: platformVendorId } : {}),
        });
        pushed = true;
      }
    } catch (err) {
      /* The message is in the chat; a missed push must not resend it. */
      deps.logger.warn(
        { err, conversationId, caseId: b.caseId },
        'compensation message push failed',
      );
    }
    deps.logger.info(
      { conversationId, created, caseId: b.caseId, eventId: b.eventId, pushed },
      'compensation message sent to the customer',
    );
    return reply.send({ ok: true, conversationId, messageId: saved.id });
  });
}
