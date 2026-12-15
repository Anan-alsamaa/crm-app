import { describe, it, expect, vi } from 'vitest';
import type { Logger } from 'pino';
import { agentLeftThisGateway, hasAgentSocketElsewhere } from '../src/connection.js';

/**
 * AN AGENT CONNECTED TO THE OTHER GATEWAY TASK IS NOT OFFLINE (owner, 15 Dec 2026).
 *
 * Prod runs two gateway tasks. Nada's tab reconnected onto the other task; the
 * first task's grace expired and it removed her from the SHARED presence set
 * while she was working. Routing then saw nobody online at 10:10:39.
 */
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;

function fakeIo(roomSocketIds: string[], localIds: string[] = [], fail = false) {
  const local = new Map(localIds.map((id) => [id, {}]));
  return {
    in: vi.fn(() => ({
      fetchSockets: fail
        ? vi.fn().mockRejectedValue(new Error('timeout'))
        : vi.fn().mockResolvedValue(roomSocketIds.map((id) => ({ id }))),
    })),
    sockets: { sockets: local },
    of: vi.fn(),
    to: vi.fn(() => ({ emit: vi.fn() })),
    emit: vi.fn(),
  };
}

function deps(io: ReturnType<typeof fakeIo>) {
  const presenceStore = {
    online: vi.fn().mockResolvedValue(undefined),
    offline: vi.fn().mockResolvedValue(undefined),
    count: vi.fn().mockResolvedValue(1),
    isOnline: vi.fn().mockResolvedValue(true),
  };
  const enqueueRouting = vi.fn().mockResolvedValue('job');
  return {
    presenceStore,
    enqueueRouting,
    d: {
      io,
      logger,
      presenceStore,
      producer: { enqueueRouting },
      directus: {
        listAgentOwnedOpenConversationIds: vi.fn().mockResolvedValue(['c1']),
        endBusy: vi.fn().mockResolvedValue(0),
      },
    } as never,
  };
}

describe('hasAgentSocketElsewhere', () => {
  it('is true when another task holds a socket of the agent', async () => {
    expect(await hasAgentSocketElsewhere(fakeIo(['remote-1']) as never, 'nada')).toBe(true);
  });

  it('ignores this task’s own sockets', async () => {
    expect(await hasAgentSocketElsewhere(fakeIo(['mine'], ['mine']) as never, 'nada')).toBe(false);
  });

  it('is false when nobody holds a socket', async () => {
    expect(await hasAgentSocketElsewhere(fakeIo([]) as never, 'nada')).toBe(false);
  });

  it('falls back to false (old behaviour) when the other tasks do not answer', async () => {
    expect(await hasAgentSocketElsewhere(fakeIo([], [], true) as never, 'nada', logger)).toBe(
      false,
    );
  });
});

describe('the last local socket of an agent goes', () => {
  it('keeps them online when they are connected to the other task', async () => {
    const t = deps(fakeIo(['remote-1']));
    expect(await agentLeftThisGateway('nada', t.d)).toBe(false);
    expect(t.presenceStore.offline).not.toHaveBeenCalled();
    expect(t.presenceStore.online).toHaveBeenCalledWith('nada');
    expect(t.enqueueRouting).not.toHaveBeenCalled();
  });

  it('marks them offline and reclaims their chats when they are gone everywhere', async () => {
    const t = deps(fakeIo([]));
    expect(await agentLeftThisGateway('naif', t.d)).toBe(true);
    expect(t.presenceStore.offline).toHaveBeenCalledWith('naif');
    await vi.waitFor(() =>
      expect(t.enqueueRouting).toHaveBeenCalledWith(
        expect.objectContaining({ stage: 'reclaim', previousAgentId: 'naif' }),
      ),
    );
  });
});
