/**
 * Online-agent registry, shared across gateway instances via Redis.
 *
 * `agent-presence.ts` tracks presence PER PROCESS, which is all the gateway needs
 * to broadcast an online count. Auto-assignment needs more: the workers service
 * decides who gets a conversation, and it is a different process — often on a
 * different host — so it cannot read another service's memory.
 *
 * Presence is therefore mirrored into a Redis sorted set, scored by last-seen
 * timestamp. That shape gives two things at once:
 *   - membership: who is online;
 *   - ordering: who has been idle longest, which is exactly the pick we want.
 *
 * Entries carry a TTL sweep rather than relying on clean disconnects. A gateway
 * that is killed never runs its cleanup, and a permanently "online" agent who is
 * actually gone would silently swallow every conversation routed to them.
 */
import type { Redis, Cluster } from 'ioredis';
import { REPLY_CLAIM_HOLD_MS, replyClaimKey, type ReplyClaimStore } from './reply-claim.js';

/** Sorted set: member = agent user id, score = last activity (epoch ms). */
const KEY = 'presence:agents';

/**
 * Treat an agent as gone if their heartbeat is older than this. Comfortably
 * longer than the refresh interval so a slow tick does not evict a live agent.
 */
export const PRESENCE_TTL_MS = 90_000;

/** Who is typing a reply in a chat right now (owner, 2 Dec 2026 - see routing). */
export const typingKey = (conversationId: string): string => `routing:typing:${conversationId}`;
/**
 * How long one typing signal counts: "typed in this chat in the last 30 s".
 * The portal sends typing:start on the first key after every pause of 2 s or
 * more, so each burst renews it; typing:stop does NOT clear it - a pause to
 * think is still replying.
 */
export const TYPING_HOLD_MS = 30_000;

export interface PresenceStore extends Partial<ReplyClaimStore> {
  /** An agent is typing in a chat: routing must not move it from them. Optional for fakes. */
  markTyping?(conversationId: string, agentId: string): Promise<void>;
  online(userId: string): Promise<void>;
  offline(userId: string): Promise<void>;
  /** Idlest first — the natural assignment order. Excludes stale entries. */
  idleFirst(): Promise<string[]>;
  /** Mark activity, pushing the agent to the BACK of the idle queue. */
  touch(userId: string): Promise<void>;
  /**
   * How many agents hold a session RIGHT NOW, across every gateway instance.
   *
   * Deliberately does NOT sweep by activity. The score is last-activity,
   * refreshed only when an agent sends a message, so sweeping here would count
   * an agent who is signed in and reading — but has not typed for 90 seconds —
   * as offline, and tell every customer "our agents are offline right now".
   * Membership is the question; recency is a different one.
   */
  onlineCount(): Promise<number>;
  /** Present on ANY gateway instance (in the shared set and not expired). */
  isOnline(userId: string): Promise<boolean>;
  /**
   * Keep every currently-connected agent's entry fresh.
   *
   * Called on a timer by the gateway with the agents it actually holds sockets
   * for. This is what lets `onlineCount` sweep: without it the score means
   * "last typed" and a quiet agent would be swept out from under a customer.
   */
  heartbeatAll(userIds: string[]): Promise<void>;
}

export function createPresenceStore(redis: Redis | Cluster): PresenceStore {
  const now = (): number => Date.now();

  async function sweep(): Promise<void> {
    // Drop anything older than the TTL. Cheap, and it means a hard-killed
    // gateway self-heals instead of leaving ghost agents in the rotation.
    await redis.zremrangebyscore(KEY, '-inf', now() - PRESENCE_TTL_MS);
  }

  return {
    async claimReply(conversationId, agentId) {
      const key = replyClaimKey(conversationId);
      const won = await redis.set(key, agentId, 'PX', REPLY_CLAIM_HOLD_MS, 'NX');
      return won === 'OK' ? agentId : ((await redis.get(key)) ?? agentId);
    },
    async peekReplyClaim(conversationId) {
      return redis.get(replyClaimKey(conversationId));
    },
    async markTyping(conversationId, agentId) {
      await redis.set(typingKey(conversationId), agentId, 'PX', TYPING_HOLD_MS);
    },
    async online(userId) {
      await redis.zadd(KEY, now(), userId);
    },
    async offline(userId) {
      await redis.zrem(KEY, userId);
    },
    async touch(userId) {
      // Only refresh someone already present: a `touch` from an agent who has
      // signed out must not resurrect them.
      const score = await redis.zscore(KEY, userId);
      if (score !== null) await redis.zadd(KEY, now(), userId);
    },
    async isOnline(userId) {
      const score = await redis.zscore(KEY, userId);
      return score !== null && Number(score) > now() - PRESENCE_TTL_MS;
    },
    async onlineCount() {
      /*
       * SWEEP FIRST, THEN COUNT — and this is only safe because the gateway
       * now heartbeats every CONNECTED agent (see `heartbeatAll`).
       *
       * Counting without sweeping reported agents who were long gone: nothing
       * removes an entry when a task is hard-killed or replaced during a
       * deploy, so every rollout leaked a ghost. Measured on staging with ZERO
       * agents connected, `/debug/presence` said `distinctOnline: 0` while this
       * count said 3, and the widget duly told customers agents were available.
       * Waiting for a reply that cannot come is worse than being told to use
       * WhatsApp.
       *
       * Sweeping here was previously WRONG because the score only moved when an
       * agent sent a message, so a signed-in agent reading quietly for 90s
       * looked gone. The heartbeat fixes the meaning of the score: it now says
       * "still holding a socket", not "last typed". Recency and membership
       * finally answer the same question, so the sweep is correct both ways.
       */
      await sweep();
      return redis.zcard(KEY);
    },
    async heartbeatAll(userIds) {
      if (userIds.length === 0) return;
      /*
       * EVERY AGENT THIS GATEWAY HOLDS A LIVE SOCKET FOR - present or not
       * (26 Nov 2026).
       *
       * This used to refresh only agents already in the set, so it could never
       * re-add one. During a rollout an agent reconnects to the NEW task first
       * and the OLD task then processes the old socket's disconnect and removes
       * them: connected and working, but out of the set, and nothing ever put
       * them back. Measured on production 25 Nov after the 22:23 rollout: Ali's
       * chat was reclaimed at 22:36 while he typed, and reopened chats of Ali
       * and Mohamed were handed to colleagues at 23:26 and 23:51 because the
       * worker saw them as signed out.
       *
       * The ids are this process's CONNECTED agents. A signed-out agent has no
       * socket here (logout closes them), so they are not in the list and are
       * not resurrected; a leftover entry ages out (90 s), and the worker's
       * "signed in" test now checks that age too.
       */
      const at = now();
      const pipe = redis.multi();
      for (const id of userIds) pipe.zadd(KEY, at, id);
      await pipe.exec();
    },
    async idleFirst() {
      await sweep();
      // Ascending score = oldest activity first = idlest first.
      return redis.zrange(KEY, 0, -1);
    },
  };
}
