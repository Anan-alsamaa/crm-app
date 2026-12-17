import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { registerCompensationMessageRoute } from '../src/compensation-message.js';

/**
 * Yiji V2's compensation message in the customer's chat (owner, 17 Dec 2026:
 * "crm send it automatically on approval"). Service token only; an automatic
 * message; pushed to the app when the customer is not watching.
 */
function build(watching = false) {
  const deps = {
    serviceToken: 'svc',
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    startConversation: vi.fn().mockResolvedValue({ conversationId: 'conv-1', created: false }),
    persistAutomated: vi
      .fn()
      .mockResolvedValue({ id: 'msg-1', createdAt: '2026-12-17T10:00:00.000Z' }),
    emitNew: vi.fn(),
    customerWatching: vi.fn().mockResolvedValue(watching),
    platformVendorIdOf: vi.fn().mockResolvedValue('2'),
    enqueueCustomerPush: vi.fn().mockResolvedValue('job'),
  };
  const app = Fastify();
  registerCompensationMessageRoute(app, deps);
  return { app, deps };
}

const body = {
  vendorId: 'vendor-v2',
  phone: '+966500000001',
  externalCustomerId: '2000000001',
  text: 'تم إضافة كوبون بقيمة 20 ريال: COMP-1',
  eventId: 'ev-1',
  caseId: '900001',
};

describe('POST /jobs/compensation-message', () => {
  it('refuses anyone without the service token; nothing is sent', async () => {
    const { app, deps } = build();
    const res = await app.inject({
      method: 'POST',
      url: '/jobs/compensation-message',
      headers: { authorization: 'Bearer agent-token' },
      payload: body,
    });
    expect(res.statusCode).toBe(403);
    expect(deps.persistAutomated).not.toHaveBeenCalled();
  });

  it('posts the text as an automatic message in the customer’s chat and pushes it', async () => {
    const { app, deps } = build(false);
    const res = await app.inject({
      method: 'POST',
      url: '/jobs/compensation-message',
      headers: { authorization: 'Bearer svc' },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(deps.startConversation).toHaveBeenCalledWith('vendor-v2', '0500000001');
    expect(deps.persistAutomated).toHaveBeenCalledWith('conv-1', body.text);
    expect(deps.emitNew).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({ id: 'msg-1', content: body.text }),
    );
    expect(deps.enqueueCustomerPush).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        phone: '0500000001',
        externalCustomerId: '2000000001',
        vendorId: '2',
      }),
    );
  });

  it('no push while the customer is looking at the chat', async () => {
    const { app, deps } = build(true);
    await app.inject({
      method: 'POST',
      url: '/jobs/compensation-message',
      headers: { authorization: 'Bearer svc' },
      payload: body,
    });
    expect(deps.persistAutomated).toHaveBeenCalled();
    expect(deps.enqueueCustomerPush).not.toHaveBeenCalled();
  });

  it('a bad phone or an empty text is 400; nothing is sent', async () => {
    const { app, deps } = build();
    for (const p of [
      { ...body, phone: '123' },
      { ...body, text: '' },
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/jobs/compensation-message',
        headers: { authorization: 'Bearer svc' },
        payload: p,
      });
      expect(res.statusCode).toBe(400);
    }
    expect(deps.persistAutomated).not.toHaveBeenCalled();
  });
});
