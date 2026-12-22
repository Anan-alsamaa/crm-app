import { describe, expect, it } from 'vitest';
import type { ConversationMessage } from '../src/features/inbox/api.js';
import { markRepliesRefused, takenByNameOf } from '../src/features/conversation/reply-refused.js';

/*
 * 22 Dec 2026: Faisal's reply was refused because Nada had already taken the
 * chat (first reply wins), but his bubble stayed "Sending…" forever and he took
 * it for a technical fault. A refused reply must say so, and say who has it.
 */
const msg = (over: Partial<ConversationMessage>): ConversationMessage =>
  ({
    id: 'x',
    sender_type: 'agent',
    content: 'hi',
    is_internal_note: false,
    date_created: '2026-12-22T11:56:28Z',
    ...over,
  }) as ConversationMessage;

describe('markRepliesRefused', () => {
  it('turns a pending reply into a refused one, naming who took the chat', () => {
    const out = markRepliesRefused([msg({ id: 'a1', pending: true })], 'Nada');
    expect(out[0]).toMatchObject({ id: 'a1', pending: false, refusedTakenBy: 'Nada' });
  });

  it('leaves confirmed replies and pending internal notes alone', () => {
    const list = [msg({ id: 'm1' }), msg({ id: 'n1', pending: true, is_internal_note: true })];
    expect(markRepliesRefused(list, 'Nada')).toBe(list);
  });
});

describe('takenByNameOf', () => {
  it("reads the agent's name from the gateway's refusal", () => {
    expect(takenByNameOf('Nada already took this chat. Your reply was not sent.')).toBe('Nada');
  });

  it('falls back to null when the message has no name', () => {
    expect(takenByNameOf(undefined)).toBeNull();
    expect(takenByNameOf('something else')).toBeNull();
  });
});
