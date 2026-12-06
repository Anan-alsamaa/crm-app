import { describe, expect, it } from 'vitest';
import { replyRefusedBy, type ReplyClaimStore } from '../src/reply-claim.js';

/** In-memory SET NX, the same contract as the Redis store. */
function memStore(): ReplyClaimStore & { held: Map<string, string> } {
  const held = new Map<string, string>();
  return {
    held,
    async claimReply(c, a) {
      if (!held.has(c)) held.set(c, a);
      return held.get(c)!;
    },
    async peekReplyClaim(c) {
      return held.get(c) ?? null;
    },
  };
}

describe('first reply wins a waiting chat (6 Dec 2026: Nada and Faisal 1 s apart)', () => {
  it('lets the first agent answer an unassigned chat and refuses the second', async () => {
    const s = memStore();
    expect(await replyRefusedBy(s, 'c1', 'nada', null)).toBeNull();
    expect(await replyRefusedBy(s, 'c1', 'faisal', null)).toBe('nada');
  });

  it('keeps refusing the second agent after the claim has made Nada the owner', async () => {
    const s = memStore();
    await replyRefusedBy(s, 'c1', 'nada', null);
    expect(await replyRefusedBy(s, 'c1', 'faisal', 'nada')).toBe('nada');
  });

  it('lets the winner keep replying', async () => {
    const s = memStore();
    await replyRefusedBy(s, 'c1', 'nada', null);
    expect(await replyRefusedBy(s, 'c1', 'nada', null)).toBeNull();
    expect(await replyRefusedBy(s, 'c1', 'nada', 'nada')).toBeNull();
  });

  it('lets the new owner reply when the winner hands the chat over', async () => {
    const s = memStore();
    await replyRefusedBy(s, 'c1', 'nada', null);
    expect(await replyRefusedBy(s, 'c1', 'faisal', 'faisal')).toBeNull();
  });

  it('changes nothing on a chat the ladder assigned (no claim was taken)', async () => {
    const s = memStore();
    expect(await replyRefusedBy(s, 'c1', 'faisal', 'nada')).toBeNull();
    expect(s.held.size).toBe(0);
  });

  it('fails open: an unreadable owner or a Redis error never blocks a reply', async () => {
    const s = memStore();
    expect(await replyRefusedBy(s, 'c1', 'faisal', undefined)).toBeNull();
    const broken: ReplyClaimStore = {
      claimReply: () => Promise.reject(new Error('redis down')),
      peekReplyClaim: () => Promise.reject(new Error('redis down')),
    };
    expect(await replyRefusedBy(broken, 'c1', 'faisal', null)).toBeNull();
  });

  it('keeps chats apart', async () => {
    const s = memStore();
    await replyRefusedBy(s, 'c1', 'nada', null);
    expect(await replyRefusedBy(s, 'c2', 'faisal', null)).toBeNull();
  });
});
