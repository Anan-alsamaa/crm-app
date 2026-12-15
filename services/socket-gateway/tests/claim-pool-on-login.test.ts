import { describe, it, expect, vi } from 'vitest';
import type { Logger } from 'pino';
import { claimPoolFor } from '../src/connection.js';

/**
 * An agent comes online and chats are waiting in the shared pool.
 *
 * Owner, 15 Dec 2026: automatic assignment goes to online agents only, so a
 * chat that arrives while nobody is online waits unowned - and "the long term
 * right procedure is to hand it to the first agent who comes online".
 *
 * This is only the SCHEDULING half: one `claim` job per waiting chat. The job
 * re-checks that the chat is still unowned and the agent still signed in and
 * eligible (see routing.test.ts), so a duplicate or late job is harmless.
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

describe('an agent comes online while chats wait in the pool', () => {
  it('queues one claim per waiting chat, naming the agent', async () => {
    const t = deps(['c1', 'c2']);
    expect(await claimPoolFor('sara', t.d)).toBe(2);
    expect(t.enqueueRouting).toHaveBeenCalledTimes(2);
    expect(t.enqueueRouting).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'c1', stage: 'claim', claimAgentId: 'sara' }),
    );
  });

  it('costs nothing when the pool is empty - the usual case', async () => {
    const t = deps([]);
    expect(await claimPoolFor('sara', t.d)).toBe(0);
    expect(t.enqueueRouting).not.toHaveBeenCalled();
  });

  it('only looks at chats with customer activity in the last 24 hours', async () => {
    // A forgotten open chat from last month must not land on the first agent
    // of the morning.
    const t = deps([]);
    const now = new Date('2026-12-15T09:00:00Z');
    await claimPoolFor('sara', t.d, now);
    expect(t.listWaitingPoolConversationIds).toHaveBeenCalledWith('2026-12-14T09:00:00.000Z');
  });
});
