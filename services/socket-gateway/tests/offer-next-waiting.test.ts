import { describe, it, expect, vi } from 'vitest';
import type { Logger } from 'pino';
import { offerNextWaiting } from '../src/connection.js';

/**
 * Chats waiting in the shared pool go to online agents ONE AT A TIME.
 *
 * Owner, 15 Dec 2026: automatic assignment goes to online agents only, so a
 * chat that arrives while nobody is online waits unowned; it "could be
 * assigned to the first agent online, but one by one, the time shouldn't
 * start all at once".
 *
 * This is the SCHEDULING half: when an agent signs in, replies, or solves or
 * moves a chat, one `claim` is queued for the oldest waiting chat. The job
 * re-checks everything, including that the agent owes no first reply on
 * another chat (see routing.test.ts), so a duplicate or early offer is harmless.
 */
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;

function deps(ids: string[]) {
  const enqueueRouting = vi.fn().mockResolvedValue('job-1');
  const listWaitingPoolConversationIds = vi.fn().mockResolvedValue(ids);
  return {
    enqueueRouting,
    listWaitingPoolConversationIds,
    d: {
      directus: { listWaitingPoolConversationIds },
      producer: { enqueueRouting },
      logger,
    } as never,
  };
}

describe('offering a waiting chat to an agent who may be free', () => {
  it('queues ONE claim - for the oldest waiting chat - naming the agent', async () => {
    const t = deps(['oldest']);
    expect(await offerNextWaiting('sara', t.d)).toBe(true);
    expect(t.listWaitingPoolConversationIds).toHaveBeenCalledWith(expect.any(String), 1);
    expect(t.enqueueRouting).toHaveBeenCalledTimes(1);
    expect(t.enqueueRouting).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'oldest', stage: 'claim', claimAgentId: 'sara' }),
    );
  });

  it('costs nothing when the pool is empty - the usual case', async () => {
    const t = deps([]);
    expect(await offerNextWaiting('sara', t.d)).toBe(false);
    expect(t.enqueueRouting).not.toHaveBeenCalled();
  });

  it('only looks at chats with customer activity in the last 24 hours', async () => {
    // A forgotten open chat from last month must not land on the first agent
    // of the morning.
    const t = deps([]);
    await offerNextWaiting('sara', t.d, new Date('2026-12-15T09:00:00Z'));
    expect(t.listWaitingPoolConversationIds).toHaveBeenCalledWith('2026-12-14T09:00:00.000Z', 1);
  });
});
