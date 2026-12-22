import type { ConversationMessage } from '../inbox/api.js';

/*
 * A REPLY THE GATEWAY REFUSED BECAUSE ANOTHER AGENT TOOK THE CHAT (22 Dec 2026).
 *
 * First reply wins a waiting chat (owner, 6 Dec). The loser's reply is refused
 * with `conversation_taken`, but the optimistic bubble was only ever cleared by
 * the server's echo - which a refused reply never gets - so it sat on
 * "Sending…" forever and read as a technical fault. Faisal, 22 Dec: Nada had
 * answered one second earlier.
 *
 * The refusal names nobody's message, so every pending REPLY in the open chat
 * is marked: an agent sends from the chat on screen, and the gateway refuses
 * them all alike once the chat is someone else's. Notes are never refused for
 * this. Nothing is re-sent: that would put two agents on one customer.
 */
export function markRepliesRefused(
  list: ConversationMessage[],
  takenBy: string | null,
): ConversationMessage[] {
  if (!list.some((m) => m.pending && !m.is_internal_note)) return list;
  return list.map((m) =>
    m.pending && !m.is_internal_note ? { ...m, pending: false, refusedTakenBy: takenBy ?? '' } : m,
  );
}

/** The agent's name in the gateway's "<name> already took this chat. …". */
export function takenByNameOf(message: string | undefined): string | null {
  const name = /^(.+?) already took this chat\b/.exec(message ?? '')?.[1]?.trim();
  return name && name !== 'Another agent' ? name : null;
}
