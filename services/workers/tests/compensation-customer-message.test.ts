import { describe, it, expect, vi } from 'vitest';
import type { Logger } from 'pino';
import { Yiji2CompensationEventJob } from '@yiji/shared-types';
import {
  customerMessageOf,
  sendCustomerMessage,
  type CustomerMessageDeps,
} from '../src/processors/compensation-customer-message.js';

/**
 * V2's compensation message, sent by the CRM in the customer's chat (owner,
 * 17 Dec 2026: "crm send it automatically on approval"; contract section 5).
 */
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;

const message = (over: Record<string, unknown> = {}) => ({
  ar: 'تمت الموافقة: كوبون 20 ريال COMP-1',
  en: 'Approved: a SAR 20 coupon, COMP-1',
  language: 'ar',
  stage: 'decided',
  template_id: 'MSG_DLY_COUPON',
  screen: 'coupon',
  ...over,
});

const decided = (decision: string, msg: unknown = message(), eventId = 'ev-1') =>
  Yiji2CompensationEventJob.parse({
    type: 'compensation.decided',
    eventId,
    vendorKey: 'yiji2:2',
    at: '2026-12-17T10:00:00Z',
    data: { case_id: 900001, decision, ...(msg ? { message: msg } : {}) },
  });

const proposed = (status: string, msg: unknown) =>
  Yiji2CompensationEventJob.parse({
    type: 'compensation.proposed',
    eventId: 'ev-p',
    vendorKey: 'yiji2:2',
    at: '2026-12-17T10:00:00Z',
    data: {
      case_id: 900001,
      status,
      row_key: 'ACC-1',
      order_number: 2611000000001,
      expires_at: '2026-12-20T10:00:00Z',
      ...(msg ? { message: msg } : {}),
    },
  });

function deps(over: Partial<CustomerMessageDeps> = {}) {
  const claimed = new Set<string>();
  const d: CustomerMessageDeps = {
    logger,
    phoneOf: vi.fn().mockResolvedValue('0500000001'),
    claim: vi.fn(async (id: string) => (claimed.has(id) ? false : (claimed.add(id), true))),
    release: vi.fn(async (id: string) => void claimed.delete(id)),
    deliver: vi.fn().mockResolvedValue(undefined),
    ...over,
  };
  return d;
}
const ctx = { vendorId: 'vendor-v2', caseId: '900001', customerId: '2000000001' };

describe('which event carries the customer’s message', () => {
  it('an approval: the text in the customer’s language', () => {
    expect(customerMessageOf(decided('approved'))).toBe(message().ar);
    expect(customerMessageOf(decided('approved', message({ language: 'en' })))).toBe(message().en);
  });

  it('rejected, expired and failed send nothing, whatever the event holds', () => {
    for (const d of ['rejected', 'expired', 'failed'])
      expect(customerMessageOf(decided(d))).toBeNull();
  });

  it('the photo request goes with a case held for photos; a proposed case sends nothing', () => {
    expect(
      customerMessageOf(
        proposed('evidence_hold', message({ stage: 'evidence', ar: 'أرسل صورة الطلب' })),
      ),
    ).toBe('أرسل صورة الطلب');
    expect(customerMessageOf(proposed('proposed', message({ stage: 'evidence' })))).toBeNull();
    expect(customerMessageOf(proposed('evidence_hold', null))).toBeNull();
  });
});

describe('sending it', () => {
  it('sends the approval once per V2 event, to the customer’s phone', async () => {
    const d = deps();
    expect(await sendCustomerMessage(decided('approved'), d, ctx)).toBe('sent');
    expect(d.deliver).toHaveBeenCalledWith({
      vendorId: 'vendor-v2',
      phone: '0500000001',
      externalCustomerId: '2000000001',
      text: message().ar,
      eventId: 'ev-1',
      caseId: '900001',
    });
    expect(await sendCustomerMessage(decided('approved'), d, ctx)).toBe('already-sent');
    expect(d.deliver).toHaveBeenCalledTimes(1);
  });

  it('a failed delivery gives the claim back, so the retry sends it', async () => {
    const d = deps({ deliver: vi.fn().mockRejectedValueOnce(new Error('503')) });
    await expect(sendCustomerMessage(decided('approved'), d, ctx)).rejects.toThrow('503');
    expect(await sendCustomerMessage(decided('approved'), d, ctx)).toBe('sent');
    expect(d.deliver).toHaveBeenCalledTimes(2);
  });

  it('no customer or no phone: nothing sent, an error logged', async () => {
    const d = deps({ phoneOf: vi.fn().mockResolvedValue(null) });
    expect(await sendCustomerMessage(decided('approved'), d, { ...ctx, customerId: null })).toBe(
      'no-customer',
    );
    expect(await sendCustomerMessage(decided('approved'), d, ctx)).toBe('no-phone');
    expect(d.deliver).not.toHaveBeenCalled();
  });

  it('a rejection sends nothing and asks nobody', async () => {
    const d = deps();
    expect(await sendCustomerMessage(decided('rejected'), d, ctx)).toBe('none');
    expect(d.phoneOf).not.toHaveBeenCalled();
  });
});
