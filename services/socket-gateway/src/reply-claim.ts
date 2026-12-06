/**
 * ONE AGENT ANSWERS A WAITING CHAT (owner, 6 Dec 2026: "ensure this issue we
 * dont face it").
 *
 * 6 Dec, 14:09: a chat was in the unassigned queue, Nada replied at :19 and
 * Faisal one second later. The claim that makes the first replier the owner
 * runs AFTER the reply is delivered and is a read-then-write, so both replies
 * reached the customer and the customer heard from two agents.
 *
 * The fix is an atomic Redis `SET NX` taken BEFORE the reply is stored: the
 * first agent to answer a chat nobody owns wins it, and anybody else's reply
 * in the next two minutes is refused with the winner's name - by then their
 * inbox has refreshed and the chat has left their list.
 *
 * Deliberately narrow, so nothing that works today changes:
 *   - a chat the routing ladder (or a person) assigned carries no claim, so
 *     replies on it behave exactly as before;
 *   - only roles that work the queue (`receive_chats`) are gated - a WeCare
 *     Admin or Administrator stepping in is never refused;
 *   - any Redis or Directus failure lets the reply through. A missed refusal
 *     is the old behaviour; a reply lost to an outage would be worse.
 */

export const replyClaimKey = (conversationId: string): string =>
  `routing:reply-claim:${conversationId}`;

/** How long the first replier's claim refuses others. */
export const REPLY_CLAIM_HOLD_MS = 120_000;

export interface ReplyClaimStore {
  /** Atomic: returns the agent holding the claim (the caller if it was free). */
  claimReply(conversationId: string, agentId: string): Promise<string>;
  /** The agent holding the claim, or null when there is none. */
  peekReplyClaim(conversationId: string): Promise<string | null>;
}

/**
 * Null = send it. Otherwise the id of the agent who already took the chat,
 * and this reply must be refused.
 *
 * `owner` is the conversation's assigned agent: null = nobody owns it,
 * undefined = could not be read (fail open).
 */
export async function replyRefusedBy(
  store: ReplyClaimStore,
  conversationId: string,
  agentId: string,
  owner: string | null | undefined,
): Promise<string | null> {
  try {
    if (owner === undefined || owner === agentId) return null;
    const holder =
      owner === null
        ? await store.claimReply(conversationId, agentId)
        : await store.peekReplyClaim(conversationId);
    return holder && holder !== agentId ? holder : null;
  } catch {
    return null;
  }
}
