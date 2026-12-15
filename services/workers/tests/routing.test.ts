import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleRouting } from '../src/routing.js';
import { ROUTING_FIRST_WAIT_MS, ROUTING_SECOND_WAIT_MS, type RoutingJob } from '@yiji/shared-types';

/**
 * The escalation ladder decides who answers a customer, so its failure modes are
 * expensive and invisible: a conversation silently stuck with one agent, one
 * that escalates away from an agent who WAS replying, or one left owned by
 * nobody. All three look fine in a manual click-through, which is why they are
 * pinned here instead.
 */

/** Redis stand-in: a sorted set is just an ordered list of ids for our purposes. */
function fakeRedis(onlineIdleFirst: string[], keys: Set<string> = new Set()) {
  return {
    // Plain keys, for the "already released to the pool" marker.
    set: vi.fn().mockImplementation(async (k: string) => {
      keys.add(k);
      return 'OK';
    }),
    del: vi.fn().mockImplementation(async (k: string) => (keys.delete(k) ? 1 : 0)),
    exists: vi.fn().mockImplementation(async (k: string) => (keys.has(k) ? 1 : 0)),
    // "Who is typing in this chat" - a key named `typing:<agent>` in the shared set.
    get: vi.fn().mockImplementation(async (k: string) => {
      const hit = [...keys].find((x) => x.startsWith(k + '=')) ?? null;
      return hit ? hit.slice(k.length + 1) : null;
    }),
    zremrangebyscore: vi.fn().mockResolvedValue(0),
    zrange: vi.fn().mockResolvedValue(onlineIdleFirst),
    // Presence for the "is this agent signed in?" check: a FRESH score (the
    // gateway's 45 s heartbeat) exactly for the agents in the online set.
    zscore: vi
      .fn()
      .mockImplementation(async (_k: string, id: string) =>
        onlineIdleFirst.includes(id) ? String(Date.now()) : null,
      ),
  } as never;
}

interface Convo {
  id: string;
  assigned_agent: string | null;
  assigned_team: string | null;
  status: string;
}

function deps(over: {
  online?: string[];
  /** Eligible agents, least-loaded first — what agentsByLoad returns. */
  roster?: string[];
  convo?: Convo | null;
  outbound?: number;
  /** Who the supervisor alert would reach. Empty models a real prod risk. */
  supervisors?: string[];
  /** Shared Redis keys, so a sequence of jobs can see each other's markers. */
  keys?: Set<string>;
  /** The agent still owes a first reply on a chat they own. */
  owes?: boolean;
}) {
  const assign = vi.fn().mockResolvedValue(undefined);
  const schedule = vi.fn().mockResolvedValue(undefined);
  const recordOutcome = vi.fn().mockResolvedValue(undefined);
  const agentsByLoad = vi.fn().mockResolvedValue(over.roster ?? over.online ?? []);
  // Who hears about a chat with nobody left to offer it to, and the alert
  // itself. Defaulted so every existing test keeps working untouched.
  const supervisorIds = vi.fn().mockResolvedValue(over.supervisors ?? ['sup-1']);
  const notify = vi.fn().mockResolvedValue(undefined);
  return {
    assign,
    schedule,
    recordOutcome,
    agentsByLoad,
    supervisorIds,
    notify,
    d: {
      redis: fakeRedis(over.online ?? [], over.keys),
      directus: {
        getConversation: vi
          .fn()
          .mockResolvedValue(
            over.convo === undefined
              ? { id: 'c1', assigned_agent: null, assigned_team: null, status: 'open' }
              : over.convo,
          ),
        countOutboundMessages: vi.fn().mockResolvedValue(over.outbound ?? 0),
        assign,
        agentsByLoad,
        recordOutcome,
        supervisorIds,
        owesFirstReply: vi.fn().mockResolvedValue(over.owes ?? false),
      },
      schedule,
      notify,
      log: () => undefined,
    },
  };
}

const job = (o: Partial<RoutingJob> = {}): RoutingJob => ({
  conversationId: 'c1',
  stage: 'assign',
  attemptedAgentIds: [],
  outboundCountAtSchedule: 0,
  ...o,
});

describe('auto-assignment ladder', () => {
  beforeEach(() => vi.clearAllMocks());

  describe('assign', () => {
    it('gives the conversation to the idlest online agent', async () => {
      const { d, assign, schedule } = deps({ online: ['idle-longest', 'busy'] });
      await handleRouting(job(), d);
      expect(assign).toHaveBeenCalledWith('c1', 'idle-longest');
      // And arms the escalation timer.
      expect(schedule).toHaveBeenCalledWith(
        expect.objectContaining({ stage: 'escalate', attemptedAgentIds: ['idle-longest'] }),
        ROUTING_FIRST_WAIT_MS,
      );
    });

    it('leaves a new chat in the shared pool when NOBODY is online (owner, 15 Dec 2026)', async () => {
      // Automatic assignment goes to online agents only. It used to fall back
      // to the least-loaded agent even when they were signed out: chat 3ae8fcfd
      // went to Naif at 10:10, seven hours after his shift ended, and Nada's
      // replies never made it hers. Unowned, every agent sees it and the first
      // reply takes it. Handing a chat to an offline colleague stays a MANUAL
      // decision (the night-to-morning handover).
      const { d, assign, schedule } = deps({ online: [], roster: ['quietest', 'busiest'] });
      await handleRouting(job(), d);
      expect(assign).not.toHaveBeenCalledWith('c1', 'quietest');
      expect(assign).not.toHaveBeenCalledWith('c1', 'busiest');
      expect(schedule).not.toHaveBeenCalled();
    });

    it('a new session whose owner is signed out goes to the pool when nobody is online', async () => {
      const { d, assign } = deps({
        online: [],
        roster: ['owner', 'colleague'],
        convo: { id: 'c1', assigned_agent: 'owner', assigned_team: null, status: 'open' },
      });
      await handleRouting(job({ sessionStarted: true }), d);
      expect(assign).toHaveBeenCalledWith('c1', null);
    });

    it('says so loudly when there is no agent at all to assign to', async () => {
      // A configuration problem, not a routing decision — and the one case
      // where a chat legitimately has no owner.
      const { d, assign, schedule } = deps({ online: [], roster: [] });
      await handleRouting(job(), d);
      expect(assign).not.toHaveBeenCalled();
      expect(schedule).not.toHaveBeenCalled();
    });

    it('will not hand a chat to somebody online who is not eligible', async () => {
      /**
       * The roster is empty (no Agent-role account is active) but an
       * Administrator is holding a socket. An empty eligible list used to be
       * read as "no restriction", so presence alone decided and the chat landed
       * on the admin — the same failure as routing to a service account,
       * reached by a different door. Nobody eligible must mean nobody.
       */
      const { d, assign, schedule } = deps({ online: ['administrator'], roster: [] });
      await handleRouting(job(), d);
      expect(assign).not.toHaveBeenCalled();
      // Left in the unassigned pool, where any agent can see and rescue it.
      expect(schedule).not.toHaveBeenCalled();
    });

    it('does not REASSIGN a chat that already has an owner', async () => {
      const { d, assign } = deps({
        online: ['a1'],
        convo: { id: 'c1', assigned_agent: 'someone', assigned_team: null, status: 'open' },
      });
      await handleRouting(job(), d);
      expect(assign).not.toHaveBeenCalled();
    });

    /*
     * THE LADDER BELONGS TO THE FIRST MESSAGE OF A SESSION (owner, 2026-11-16).
     *
     * From 14 Sep to 16 Nov every customer message into an owned chat re-armed
     * the ladder. Production, 15 Nov evening, chat 46a5441c: ten short customer
     * lines in two minutes while the agent read and answered; the chat was
     * "escalated" to its own owner nine times, released seven times and handed
     * to a colleague twice, one second before the owner's reply. The owner has
     * no team, so his screen went blank each time. 71 assignment writes on one
     * chat; 1,312 notifications in a day.
     */
    it('leaves an OWNED chat alone when the customer writes again in the same session', async () => {
      const { d, schedule, assign, notify } = deps({
        online: ['owner', 'next-idlest'],
        roster: ['owner', 'next-idlest'],
        convo: { id: 'c1', assigned_agent: 'owner', assigned_team: null, status: 'open' },
        outbound: 3, // the owner HAS replied before
      });
      await handleRouting(job(), d);
      // No timer, no write, no "passed to you" to the agent already holding it.
      expect(schedule).not.toHaveBeenCalled();
      expect(assign).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
    });

    it('runs the first-message ladder again when the customer STARTS A NEW SESSION in an owned chat', async () => {
      // A solved chat reopened, or a return after hours of silence: the gateway
      // says so. The owner is online, so they get the first 60 seconds - by
      // name, so the next rung cannot hand it back to them.
      const { d, schedule, assign, notify } = deps({
        online: ['next-idlest', 'owner'],
        roster: ['next-idlest', 'owner'], // the owner is NOT the least loaded
        convo: { id: 'c1', assigned_agent: 'owner', assigned_team: null, status: 'open' },
        outbound: 3,
      });
      await handleRouting(job({ sessionStarted: true }), d);
      expect(assign).not.toHaveBeenCalled(); // already theirs
      expect(notify).not.toHaveBeenCalled(); // the customer's message rang the bell
      expect(schedule).toHaveBeenCalledWith(
        expect.objectContaining({
          stage: 'escalate',
          attemptedAgentIds: ['owner'],
          outboundCountAtSchedule: 3,
        }),
        ROUTING_FIRST_WAIT_MS,
      );
    });

    it('hands a new session to the idlest ONLINE agent when the owner is away', async () => {
      const { d, schedule, assign, notify } = deps({
        online: ['colleague'],
        roster: ['colleague', 'owner'],
        convo: { id: 'c1', assigned_agent: 'owner', assigned_team: null, status: 'open' },
      });
      await handleRouting(job({ sessionStarted: true }), d);
      expect(assign).toHaveBeenCalledWith('c1', 'colleague');
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ recipientId: 'colleague' }));
      expect(schedule).toHaveBeenCalledWith(
        expect.objectContaining({ stage: 'escalate', attemptedAgentIds: ['colleague'] }),
        ROUTING_FIRST_WAIT_MS,
      );
    });

    it('a new session in an owned chat still escalates when the owner stays silent', async () => {
      // The timer armed above expires with no reply: the owner is in the
      // skip-list, so the chat moves to the next agent for the 30-second rung.
      const { d, assign } = deps({
        online: ['owner', 'next-idlest'],
        roster: ['owner', 'next-idlest'],
        convo: { id: 'c1', assigned_agent: 'owner', assigned_team: null, status: 'open' },
        outbound: 3,
      });
      await handleRouting(
        job({ stage: 'escalate', attemptedAgentIds: ['owner'], outboundCountAtSchedule: 3 }),
        d,
      );
      expect(assign).toHaveBeenCalledWith('c1', 'next-idlest');
    });

    it('the armed ladder cancels itself the moment the owner replies', async () => {
      const { d, assign } = deps({
        online: ['owner', 'next-idlest'],
        roster: ['owner', 'next-idlest'],
        convo: { id: 'c1', assigned_agent: 'owner', assigned_team: null, status: 'open' },
        outbound: 4, // one more than the baseline below
      });
      await handleRouting(
        job({ stage: 'escalate', attemptedAgentIds: ['owner'], outboundCountAtSchedule: 3 }),
        d,
      );
      expect(assign).not.toHaveBeenCalled();
    });

    it('still routes a chat NOBODY owns on any customer message - nobody has handled it', async () => {
      const { d, assign } = deps({ online: ['a1'], roster: ['a1'] });
      await handleRouting(job(), d);
      expect(assign).toHaveBeenCalledWith('c1', 'a1');
    });

    it('ignores conversations that are already finished', async () => {
      const { d, assign } = deps({
        online: ['a1'],
        convo: { id: 'c1', assigned_agent: null, assigned_team: null, status: 'closed' },
      });
      await handleRouting(job(), d);
      expect(assign).not.toHaveBeenCalled();
    });
  });

  /*
   * A CHAT IN PROGRESS MUST NOT MOVE TO ANOTHER AGENT (owner, 25 Nov 2026).
   *
   * Replays of what production did 18-25 Nov. 32 hand-offs happened after an
   * agent had already replied; 15 were a customer writing again minutes after
   * the agent pressed "solved" (70f4f45f: solved 01:51:35, customer 01:52:15,
   * moved to Naif 01:53:16, to the pool 01:53:46), and the pooled chats then
   * re-ran the whole ladder on every customer line (f10a9a3e: Mohamed ->
   * Sultan -> pool four times in 16 minutes).
   */
  describe('regression: a chat in progress stays with its agent (owner, 25 Nov 2026)', () => {
    const owned = { id: 'c1', assigned_agent: 'faisal', assigned_team: null, status: 'open' };

    it('a solved chat the customer carries on within the gap STAYS with its signed-in owner', async () => {
      const { d, assign, schedule, notify } = deps({
        online: ['naif', 'faisal'],
        roster: ['naif', 'faisal'],
        convo: owned,
        outbound: 4,
      });
      await handleRouting(job({ sessionStarted: true, resumedWithinGap: true }), d);
      expect(assign).not.toHaveBeenCalled();
      expect(schedule).not.toHaveBeenCalled(); // no 60-second timer to expire
      expect(notify).not.toHaveBeenCalled();
    });

    it('...but goes to someone who is here when that owner has signed out', async () => {
      const { d, assign, schedule } = deps({
        online: ['naif'],
        roster: ['naif', 'faisal'],
        convo: owned,
      });
      await handleRouting(job({ sessionStarted: true, resumedWithinGap: true }), d);
      expect(assign).toHaveBeenCalledWith('c1', 'naif');
      expect(schedule).toHaveBeenCalledWith(
        expect.objectContaining({ stage: 'escalate' }),
        ROUTING_FIRST_WAIT_MS,
      );
    });

    it('a return AFTER the gap keeps the 16 Nov rule: owner first refusal, then the ladder', async () => {
      const { d, schedule } = deps({
        online: ['naif', 'faisal'],
        roster: ['naif', 'faisal'],
        convo: owned,
        outbound: 4,
      });
      await handleRouting(job({ sessionStarted: true }), d);
      expect(schedule).toHaveBeenCalledWith(
        expect.objectContaining({ stage: 'escalate', attemptedAgentIds: ['faisal'] }),
        ROUTING_FIRST_WAIT_MS,
      );
    });

    it('a chat the ladder released to everyone is NOT re-offered on each customer line', async () => {
      // f10a9a3e, replayed: new chat -> Mohamed (60 s) -> Sultan (30 s) -> pool,
      // then the customer writes again in the same session.
      const keys = new Set<string>();
      const roster = ['mohamed', 'sultan'];
      const unowned = { id: 'c1', assigned_agent: null, assigned_team: null, status: 'open' };

      const first = deps({ online: roster, roster, convo: unowned, keys });
      await handleRouting(job({ sessionStarted: true }), first.d);
      expect(first.assign).toHaveBeenCalledWith('c1', 'mohamed');

      const rung2 = deps({
        online: roster,
        roster,
        convo: { ...unowned, assigned_agent: 'mohamed' },
        keys,
      });
      await handleRouting(job({ stage: 'escalate', attemptedAgentIds: ['mohamed'] }), rung2.d);
      expect(rung2.assign).toHaveBeenCalledWith('c1', 'sultan');

      const rung3 = deps({
        online: roster,
        roster,
        convo: { ...unowned, assigned_agent: 'sultan' },
        keys,
      });
      await handleRouting(
        job({ stage: 'broadcast', attemptedAgentIds: ['mohamed', 'sultan'] }),
        rung3.d,
      );
      expect(rung3.assign).toHaveBeenCalledWith('c1', null); // the pool

      // The customer's next line, same session: it stays in the pool.
      const next = deps({ online: roster, roster, convo: unowned, keys });
      await handleRouting(job(), next.d);
      expect(next.assign).not.toHaveBeenCalled();
      expect(next.schedule).not.toHaveBeenCalled();

      // A NEW session (e.g. the next day) runs the ladder again.
      const later = deps({ online: roster, roster, convo: unowned, keys });
      await handleRouting(job({ sessionStarted: true }), later.d);
      expect(later.assign).toHaveBeenCalledWith('c1', 'mohamed');
    });

    it('a chat that was never released (nobody online at first) is still routed later', async () => {
      const { d, assign } = deps({ online: ['a1'], roster: ['a1'] });
      await handleRouting(job(), d);
      expect(assign).toHaveBeenCalledWith('c1', 'a1');
    });
  });

  describe('teams — the shift handover', () => {
    it('offers a team chat only to that team', async () => {
      // The night shift hands over to the day shift. Picking the idlest agent
      // across the company would hand it straight back.
      const { d, assign, agentsByLoad } = deps({
        online: ['night-1', 'day-1'],
        roster: ['day-1', 'day-2'],
        convo: { id: 'c1', assigned_agent: null, assigned_team: 'day-shift', status: 'open' },
      });
      await handleRouting(job(), d);
      expect(agentsByLoad).toHaveBeenCalledWith('day-shift');
      expect(assign).toHaveBeenCalledWith('c1', 'day-1');
    });

    it('does not hand a team chat to an online agent outside the team', async () => {
      const { d, assign } = deps({
        online: ['night-1'],
        roster: ['day-1', 'day-2'],
        convo: { id: 'c1', assigned_agent: null, assigned_team: 'day-shift', status: 'open' },
      });
      await handleRouting(job(), d);
      // Nobody on the team is online: never the passer-by, and never an
      // offline team member either - it waits in the pool, where the team's
      // own view shows it.
      expect(assign).not.toHaveBeenCalled();
    });

    it('asks for the whole roster when the chat has no team', async () => {
      const { d, agentsByLoad } = deps({ online: ['a1'] });
      await handleRouting(job(), d);
      expect(agentsByLoad).toHaveBeenCalledWith(null);
    });

    /*
     * AN EMPTY TEAM MUST NOT STRAND THE CUSTOMER (owner, 2026-09-27).
     *
     * Production had a chat scoped to a "Support" team with ZERO members while
     * all eight agents carried no team at all. The ladder asked for that team's
     * roster, got nothing, logged "NO ELIGIBLE AGENTS" and stopped — so the
     * chat stayed unassigned, which every agent can see, and the owner reported
     * it as "sent to all agents without proper assignment".
     */
    it('falls back to the whole roster when the team has nobody', async () => {
      const { d, assign, agentsByLoad } = deps({
        online: ['a1', 'a2'],
        convo: { id: 'c1', assigned_agent: null, assigned_team: 'ghost-team', status: 'open' },
      });
      // The team yields nobody; the company-wide call yields the real roster.
      agentsByLoad.mockImplementation(async (team: string | null) =>
        team === null ? ['a1', 'a2'] : [],
      );
      await handleRouting(job(), d);
      expect(agentsByLoad).toHaveBeenCalledWith('ghost-team');
      expect(agentsByLoad).toHaveBeenCalledWith(null);
      // Assigned to somebody rather than left for nobody.
      expect(assign).toHaveBeenCalledWith('c1', 'a1');
    });

    it('does NOT fall back when the team has members', async () => {
      // The fallback must never widen a team chat that is routing correctly.
      const { d, assign, agentsByLoad } = deps({
        online: ['day-1', 'night-1'],
        convo: { id: 'c1', assigned_agent: null, assigned_team: 'day-shift', status: 'open' },
      });
      agentsByLoad.mockImplementation(async (team: string | null) =>
        team === 'day-shift' ? ['day-1'] : ['day-1', 'night-1'],
      );
      await handleRouting(job(), d);
      expect(agentsByLoad).toHaveBeenCalledWith('day-shift');
      expect(agentsByLoad).not.toHaveBeenCalledWith(null);
      expect(assign).toHaveBeenCalledWith('c1', 'day-1');
    });
  });

  /*
   * "NADA REPLIED AND IT WENT STRAIGHT BACK TO SHATHA" (owner, 2026-09-16).
   *
   * The sequence that was reported, in full:
   *
   *   1. the chat is assigned to Shatha, who does not answer
   *   2. 60s later the ladder escalates it to Nada
   *   3. Nada answers immediately
   *   4. the customer writes again — which RE-ARMS the ladder, correctly
   *   5. 60s later it is handed BACK to Shatha
   *
   * Step 5 is the bug, and its cause is subtle: `eligible` is ordered
   * least-loaded-first, and the owner is the one agent certain to be carrying
   * THIS chat. So Nada sorts behind Shatha, who has one fewer. Replying also
   * pushes an agent down the idle queue, so answering is precisely what costs
   * them the conversation.
   *
   * The owner now gets first refusal on the re-arm. They still lose it if they
   * really do go quiet: reaching the escalate rung at all means nobody replied
   * for the full 60 seconds, and the next rung has them in the skip-list.
   */
  describe('the escalate rung never re-offers a chat to the agent who already had their turn', () => {
    it('does NOT re-offer to an agent who was already given their 60 seconds', async () => {
      const { assign, d } = deps({
        roster: ['shatha', 'nada'],
        online: ['shatha', 'nada'],
        convo: { id: 'c1', assigned_agent: 'shatha', assigned_team: null, status: 'open' },
      });
      await handleRouting(
        job({ stage: 'escalate', attemptedAgentIds: ['shatha'], outboundCountAtSchedule: 0 }),
        d,
      );
      expect(assign).toHaveBeenCalledWith('c1', 'nada');
    });
  });

  /*
   * "SOMETIMES NO SOUND WHEN THE 2ND AGENT GETS A CHAT" (owner, 2026-09-16).
   *
   * It was never sometimes — it was always. `directus.assign` writes a column
   * and nothing else, while the portal's beep listens for `inbox:activity`,
   * which the gateway emits when a MESSAGE arrives. A chat the ladder moved
   * produced no message, so it made no sound. It seemed intermittent only
   * because a waiting customer often writes again a moment later, which rings
   * the bell for an entirely different reason.
   *
   * Every rung that hands a chat to a human now tells that human.
   */
  describe('the agent is told when the ladder hands them a chat', () => {
    it('notifies the first agent it assigns to', async () => {
      const { d, notify } = deps({ online: ['a1'] });
      await handleRouting(job(), d);
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ recipientId: 'a1', conversationId: 'c1' }),
      );
    });

    it('notifies the SECOND agent — the case that was silent', async () => {
      const { d, notify } = deps({
        online: ['a1', 'a2'],
        convo: { id: 'c1', assigned_agent: 'a1', assigned_team: null, status: 'open' },
      });
      await handleRouting(
        job({ stage: 'escalate', attemptedAgentIds: ['a1'], outboundCountAtSchedule: 0 }),
        d,
      );
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ recipientId: 'a2', conversationId: 'c1' }),
      );
    });

    it('notifies whoever inherits a chat from an agent who went offline', async () => {
      const { d, notify } = deps({
        online: ['a2'],
        roster: ['a2'],
        convo: { id: 'c1', assigned_agent: 'a1', assigned_team: null, status: 'open' },
      });
      await handleRouting(
        job({ stage: 'reclaim', previousAgentId: 'a1', attemptedAgentIds: [] }),
        d,
      );
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ recipientId: 'a2', conversationId: 'c1' }),
      );
    });

    it('marks the handover as `assigned`, not as the supervisor alert', async () => {
      /*
       * The two notifications are keyed differently on purpose. The supervisor
       * alert is once per conversation+recipient and uses a deterministic job
       * id; a handover must not, because BullMQ IGNORES an add whose id already
       * exists — so a chat passed back to the same agent later would be
       * swallowed and arrive in exactly the silence this change removes.
       *
       * `kind` is what the queue wiring branches on, so it is the thing worth
       * asserting here rather than the id format itself.
       */
      const { d, notify } = deps({ online: ['a1'] });
      await handleRouting(job(), d);
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'assigned' }));
    });

    it('still assigns when the notification fails — the customer comes first', async () => {
      const { d, assign, notify } = deps({ online: ['a1'] });
      notify.mockRejectedValue(new Error('notifications are down'));
      await handleRouting(job(), d);
      expect(assign).toHaveBeenCalledWith('c1', 'a1');
    });
  });

  describe('escalate', () => {
    it('cancels when the agent replied', async () => {
      // Outbound count moved past the value captured when the timer was set.
      const { d, assign } = deps({
        online: ['a2'],
        convo: { id: 'c1', assigned_agent: 'a1', assigned_team: null, status: 'open' },
        outbound: 3,
      });
      await handleRouting(
        job({ stage: 'escalate', attemptedAgentIds: ['a1'], outboundCountAtSchedule: 2 }),
        d,
      );
      expect(assign).not.toHaveBeenCalled();
    });

    it('hands to the next agent, never back to the one who stalled', async () => {
      const { d, assign, schedule } = deps({
        online: ['a1', 'a2'],
        convo: { id: 'c1', assigned_agent: 'a1', assigned_team: null, status: 'open' },
        outbound: 2,
      });
      await handleRouting(
        job({ stage: 'escalate', attemptedAgentIds: ['a1'], outboundCountAtSchedule: 2 }),
        d,
      );
      expect(assign).toHaveBeenCalledWith('c1', 'a2');
      expect(schedule).toHaveBeenCalledWith(
        expect.objectContaining({ stage: 'broadcast', attemptedAgentIds: ['a1', 'a2'] }),
        ROUTING_SECOND_WAIT_MS,
      );
    });

    it('releases it to every agent when there is no second agent to try', async () => {
      /*
       * THE RULE CHANGED (owner, 2026-09-13), and this test changed with it.
       *
       * It used to assert the chat STAYED with its owner, on the reasoning that
       * nobody else to ask is not a reason to take it away. In practice that is
       * the single-agent case — the common one out of hours — and leaving it
       * owned hid it: an owned chat is filtered out of every "unassigned" view,
       * so the one person who missed it was also the only person who could see
       * it.
       *
       * Unassigned does not take it away from them; it opens it up. They still
       * see it, and now so does everyone else.
       */
      const { d, assign, schedule, notify } = deps({
        online: ['a1'],
        roster: ['a1'],
        convo: { id: 'c1', assigned_agent: 'a1', assigned_team: null, status: 'open' },
        outbound: 0,
      });
      await handleRouting(job({ stage: 'escalate', attemptedAgentIds: ['a1'] }), d);
      expect(assign).toHaveBeenCalledWith('c1', null);
      // The ladder stops here: there is no rung left to schedule.
      expect(schedule).not.toHaveBeenCalled();
      // And somebody is told, because nobody is watching this state.
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ recipientId: 'sup-1', conversationId: 'c1' }),
      );
    });

    it('stands down when a human reassigned it mid-ladder', async () => {
      const { d, assign } = deps({
        online: ['a2'],
        convo: { id: 'c1', assigned_agent: 'a-human-picked', assigned_team: null, status: 'open' },
        outbound: 0,
      });
      await handleRouting(job({ stage: 'escalate', attemptedAgentIds: ['a1'] }), d);
      expect(assign).not.toHaveBeenCalled();
    });
  });

  describe('broadcast — the last rung', () => {
    /*
     * THE RULE (owner, 2026-09-12): first agent 60s, next-most-free 30s, then
     * the chat is shown to EVERY logged-in agent so whoever is free takes it.
     *
     * This used to hand the last rung to a third NAMED agent instead, on the
     * reasoning that an unowned chat is a chat nobody answers. That is a real
     * concern but it was not the specified behaviour, and it failed worse: with
     * four agents the ladder never reached the fourth, and the customer waited
     * on one person who had already passed twice.
     *
     * Unassigned is VISIBLE, not lost — the inbox query admits
     * `assigned_agent _null` for every agent.
     */
    it('RELEASES the chat to every agent, even when others are untried', async () => {
      const { d, assign } = deps({
        online: ['a1', 'a2', 'a3'],
        convo: { id: 'c1', assigned_agent: 'a2', assigned_team: null, status: 'open' },
        outbound: 0,
      });
      await handleRouting(job({ stage: 'broadcast', attemptedAgentIds: ['a1', 'a2'] }), d);
      expect(assign).toHaveBeenCalledWith('c1', null);
    });

    it('releases it once everyone has been tried, rather than parking it', async () => {
      // The worst previous outcome: it stayed with the agent who had already
      // ignored it, and no one else could see that it needed answering.
      const { d, assign } = deps({
        online: ['a1', 'a2'],
        roster: ['a1', 'a2'],
        convo: { id: 'c1', assigned_agent: 'a2', assigned_team: null, status: 'open' },
        outbound: 0,
      });
      await handleRouting(job({ stage: 'broadcast', attemptedAgentIds: ['a1', 'a2'] }), d);
      expect(assign).toHaveBeenCalledWith('c1', null);
    });

    it('records the miss ONCE, against the agent who was holding it', async () => {
      // Released-to-the-pool must still be attributable, and must not
      // double-count the same agent in the routing report.
      const { d, recordOutcome } = deps({
        online: ['a1', 'a2'],
        convo: { id: 'c1', assigned_agent: 'a2', assigned_team: null, status: 'open' },
        outbound: 0,
      });
      await handleRouting(job({ stage: 'broadcast', attemptedAgentIds: ['a1', 'a2'] }), d);
      const forA2 = recordOutcome.mock.calls.filter((c) => c[0]?.agentId === 'a2');
      expect(forA2).toHaveLength(1);
      expect(forA2[0]![0]).toMatchObject({ outcome: 'missed', stage: 'broadcast' });
    });

    it('ALERTS A SUPERVISOR when it releases the chat to the pool', async () => {
      /*
       * The rung that actually fires in production had no alert at all.
       *
       * `releaseToPoolAndAlert` was called only from the escalate dead-end,
       * which requires a roster too small to escalate. Production has eight
       * eligible agents, so that branch never ran and every real release came
       * through here — silently. Measured on the live stack: zero notification
       * rows in either environment, and not one alert line in the worker logs,
       * while the ladder released chats to the pool six times in 24 hours.
       */
      const t = deps({
        online: ['a1', 'a2', 'a3'],
        roster: ['a1', 'a2', 'a3'],
        convo: { id: 'c1', assigned_agent: 'a2', assigned_team: null, status: 'open' },
        outbound: 0,
      });
      await handleRouting(job({ stage: 'broadcast', attemptedAgentIds: ['a1', 'a2'] }), t.d);
      expect(t.assign).toHaveBeenCalledWith('c1', null);
      /* One supervisor alert... */
      expect(t.notify).toHaveBeenCalledWith(
        expect.objectContaining({ recipientId: 'sup-1', kind: 'no_agent' }),
      );
      /* ...and EVERY eligible agent, because the chat is now theirs to take.
         Telling only a supervisor left a customer in a queue that every agent
         was entitled to answer and none of them knew existed (owner,
         2026-09-16). */
      for (const a of ['a1', 'a2', 'a3']) {
        expect(t.notify).toHaveBeenCalledWith(
          expect.objectContaining({ recipientId: a, kind: 'assigned' }),
        );
      }
    });

    it('alerts every supervisor on release, and still releases when there are none', async () => {
      const many = deps({
        online: ['a1', 'a2'],
        roster: ['a1', 'a2'],
        convo: { id: 'c1', assigned_agent: 'a2', assigned_team: null, status: 'open' },
        outbound: 0,
        supervisors: ['sup-1', 'sup-2', 'sup-3'],
      });
      await handleRouting(job({ stage: 'broadcast', attemptedAgentIds: ['a1', 'a2'] }), many.d);
      // 3 supervisors + the 2 eligible agents who can now take it.
      expect(many.notify).toHaveBeenCalledTimes(5);
      for (const sup of ['sup-1', 'sup-2', 'sup-3']) {
        expect(many.notify).toHaveBeenCalledWith(expect.objectContaining({ recipientId: sup }));
      }

      // Production has ZERO `WeCare Supervisor` accounts, so the empty case is
      // the real one: the release is what the customer feels and must happen
      // regardless of whether anybody can be told about it.
      const none = deps({
        online: ['a1', 'a2'],
        roster: ['a1', 'a2'],
        convo: { id: 'c1', assigned_agent: 'a2', assigned_team: null, status: 'open' },
        outbound: 0,
        supervisors: [],
      });
      await handleRouting(job({ stage: 'broadcast', attemptedAgentIds: ['a1', 'a2'] }), none.d);
      expect(none.assign).toHaveBeenCalledWith('c1', null);
      /* No supervisor to alert — but the AGENTS are still told, which is the
         half that gets the customer answered. */
      expect(none.notify).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'no_agent' }));
      expect(none.notify).toHaveBeenCalledWith(
        expect.objectContaining({ recipientId: 'a1', kind: 'assigned' }),
      );
    });

    it('does nothing if the second agent replied in time', async () => {
      const { d, assign } = deps({
        online: ['a1'],
        convo: { id: 'c1', assigned_agent: 'a2', assigned_team: null, status: 'open' },
        outbound: 5,
      });
      await handleRouting(
        job({ stage: 'broadcast', attemptedAgentIds: ['a1', 'a2'], outboundCountAtSchedule: 4 }),
        d,
      );
      expect(assign).not.toHaveBeenCalled();
    });
  });

  describe('outcome recording (the source of the miss-rate metric)', () => {
    it('records a MISS against the agent who let the timer expire', async () => {
      const { d, recordOutcome } = deps({
        online: ['a1', 'a2'],
        convo: { id: 'c1', assigned_agent: 'a1', assigned_team: null, status: 'open' },
        outbound: 0,
      });
      await handleRouting(job({ stage: 'escalate', attemptedAgentIds: ['a1'] }), d);
      expect(recordOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'a1', outcome: 'missed', conversationId: 'c1' }),
      );
    });

    it('records ANSWERED when the agent replied before the timer', async () => {
      const { d, recordOutcome } = deps({
        online: ['a2'],
        convo: { id: 'c1', assigned_agent: 'a1', assigned_team: null, status: 'open' },
        outbound: 3,
      });
      await handleRouting(
        job({ stage: 'escalate', attemptedAgentIds: ['a1'], outboundCountAtSchedule: 2 }),
        d,
      );
      expect(recordOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'a1', outcome: 'answered' }),
      );
    });

    it('attributes the miss to the agent who HELD it, not the next in line', async () => {
      // The bug this guards: recording against the incoming agent would blame
      // whoever picks up the escalation for the previous agent's silence.
      const { d, recordOutcome } = deps({
        online: ['a1', 'a2', 'a3'],
        convo: { id: 'c1', assigned_agent: 'a2', assigned_team: null, status: 'open' },
        outbound: 0,
      });
      await handleRouting(job({ stage: 'broadcast', attemptedAgentIds: ['a1', 'a2'] }), d);
      expect(recordOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'a2', outcome: 'missed' }),
      );
    });
  });
});

/**
 * RECLAIM — the owner's connection dropped mid-conversation.
 *
 * REPORTED BY THE OWNER (2026-09-10): an agent goes offline partway through a
 * live chat and the conversation stays pinned to them. Nothing rescued it — the
 * ladder stands down the instant it sees an owner, so even the customer's next
 * message left the chat with a ghost until a human noticed.
 *
 * The delay before this runs is a GRACE PERIOD, not a countdown: everything is
 * re-checked here, because in 90 seconds the agent may have reloaded, crossed a
 * network boundary, or been handed the chat by someone else.
 */
describe('reclaim: the assigned agent went offline', () => {
  const job = (over: Partial<RoutingJob> = {}): RoutingJob => ({
    conversationId: 'c1',
    stage: 'reclaim',
    previousAgentId: 'gone',
    attemptedAgentIds: [],
    outboundCountAtSchedule: 0,
    ...over,
  });
  const owned = { id: 'c1', assigned_agent: 'gone', assigned_team: null, status: 'open' };

  it('moves the chat to the idlest ONLINE agent', async () => {
    /*
     * The same rule that assigns a new chat: online first, IDLEST OF THOSE.
     *
     * `roster` is what `agentsByLoad` returns and is documented least-loaded
     * FIRST, so the idlest agent has to lead it. This fixture used to list
     * `['busier','idlest']` and still expect `idlest`, which only passed
     * because the old code read the Redis presence order instead of the load
     * order — the very bug this rule exists to prevent.
     */
    const t = deps({ convo: owned, online: ['idlest', 'busier'], roster: ['idlest', 'busier'] });
    await handleRouting(job(), t.d);
    expect(t.assign).toHaveBeenCalledWith('c1', 'idlest');
  });

  it('picks the least-loaded online agent even when presence lists another first', async () => {
    /*
     * THE BUG THIS EXISTS FOR (reported 2026-09-14).
     *
     * Presence is a Redis sorted set scored by last ACTIVITY, and that score
     * only moves when an agent sends a message. An agent who is signed in and
     * quiet therefore keeps the same score for ever and sits at the head of the
     * set permanently — so `online.find(...)` handed every new chat to the same
     * person while their colleagues sat idle. Two consecutive customers both
     * went to Amjad; Nada and Shatha, equally online, got nothing.
     *
     * `busy-but-first` models that agent: first in presence order, last in load
     * order. The least-loaded online agent must win.
     */
    const t = deps({
      convo: owned,
      online: ['busy-but-first', 'least-loaded'],
      roster: ['least-loaded', 'busy-but-first'],
    });
    await handleRouting(job(), t.d);
    expect(t.assign).toHaveBeenCalledWith('c1', 'least-loaded');
  });

  it('NEVER hands it back to the agent who vanished', async () => {
    // Even if they somehow top the roster, they are the one person who cannot
    // take it — they are the reason it is moving.
    const t = deps({ convo: owned, online: ['other'], roster: ['gone', 'other'] });
    await handleRouting(job(), t.d);
    expect(t.assign).toHaveBeenCalledWith('c1', 'other');
  });

  it('KEEPS the chat when the agent signed back in inside the window', async () => {
    // The whole reason for the delay. Logging back in must not cost an agent
    // the conversation they are in the middle of.
    const t = deps({ convo: owned, online: ['gone', 'other'], roster: ['other'] });
    await handleRouting(job(), t.d);
    expect(t.assign).not.toHaveBeenCalled();
  });

  it('KEEPS the chat for an agent who is signed in but has not TYPED', async () => {
    /*
     * THE OWNER'S RULE (2026-09-10): a chat moves only if the agent logged out
     * and did not come back within 90 s — never because they went quiet.
     *
     * Since 26 Nov 2026 the gateway re-scores every CONNECTED agent every 45 s,
     * so a quiet agent at their desk always has a fresh score.
     */
    const t = deps({ convo: owned, online: ['gone'], roster: ['other'] });
    // Silent for an hour, but connected: the heartbeat re-scored them 10 s ago.
    (t.d.redis as unknown as { zscore: ReturnType<typeof vi.fn> }).zscore = vi
      .fn()
      .mockResolvedValue(String(Date.now() - 10_000));
    await handleRouting(job(), t.d);
    expect(t.assign).not.toHaveBeenCalled();
  });

  it('a leftover entry with no heartbeat for over 90 s is NOT a signed-in agent', async () => {
    // A socket that closed between two ticks leaves an entry behind; with no
    // connection, nothing refreshes it, and it must not keep the chat pinned.
    const t = deps({ convo: owned, online: [], roster: ['other'] });
    (t.d.redis as unknown as { zscore: ReturnType<typeof vi.fn> }).zscore = vi
      .fn()
      .mockResolvedValue(String(Date.now() - 5 * 60_000));
    await handleRouting(job(), t.d);
    expect(t.assign).toHaveBeenCalled();
  });

  it('does NOT sweep the presence set when checking the previous owner', async () => {
    // The sweep is what conflates "quiet" with "gone". Asserting its absence
    // pins the distinction, because reintroducing it would still pass every
    // other test here.
    const t = deps({ convo: owned, online: ['gone'], roster: ['other'] });
    const redis = t.d.redis as unknown as { zremrangebyscore: ReturnType<typeof vi.fn> };
    redis.zremrangebyscore = vi.fn().mockResolvedValue(0);
    await handleRouting(job(), t.d);
    expect(redis.zremrangebyscore).not.toHaveBeenCalled();
  });

  it('stands down when a HUMAN already moved it', async () => {
    // Somebody made a deliberate choice while the timer was pending. That
    // outranks anything this job would decide.
    const t = deps({
      convo: { ...owned, assigned_agent: 'chosen-by-a-human' },
      online: ['someone'],
      roster: ['someone'],
    });
    await handleRouting(job(), t.d);
    expect(t.assign).not.toHaveBeenCalled();
  });

  it('releases to the POOL when nobody can take it', async () => {
    // Leaving it with an offline agent hides it. Unassigned makes it visible to
    // every agent, which is the same choice `assign` makes with an empty roster.
    const t = deps({ convo: owned, online: [], roster: [] });
    await handleRouting(job(), t.d);
    expect(t.assign).toHaveBeenCalledWith('c1', null);
  });

  it('MEASURES every handover', async () => {
    // The owner asked for this to be tracked. `routing_events` is what the
    // reports already read.
    const t = deps({ convo: owned, online: ['taker'], roster: ['taker'] });
    await handleRouting(job(), t.d);
    expect(t.recordOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'c1',
        agentId: 'gone',
        outcome: 'missed',
        stage: 'reclaim',
      }),
    );
  });

  /* HAND THEM OVER AND SIGN OUT (owner, 29 Nov 2026). */
  it('a hand-over the agent CHOSE is recorded as handed over, never as a miss', async () => {
    const t = deps({ convo: owned, online: ['taker'], roster: ['taker'] });
    await handleRouting(job({ immediate: true }), t.d);
    expect(t.assign).toHaveBeenCalledWith('c1', 'taker');
    expect(t.recordOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'gone', outcome: 'handed_over', stage: 'handover' }),
    );
  });

  /* 2 Dec 2026: Sultan's chat moved to Nada while he was offline and nobody
     told him. The agent who went now gets a notice saying where it went. */
  it('tells the agent who went where the chat went', async () => {
    const t = deps({ convo: owned, online: ['taker'], roster: ['taker'] });
    await handleRouting(job(), t.d);
    expect(t.notify).toHaveBeenCalledWith(
      expect.objectContaining({ recipientId: 'gone', conversationId: 'c1', kind: 'moved_away' }),
    );
    const chosen = deps({ convo: owned, online: ['taker'], roster: ['taker'] });
    await handleRouting(job({ immediate: true }), chosen.d);
    expect(chosen.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientId: 'gone',
        title: 'Your chat was handed over',
        body: expect.stringContaining('You signed out'),
      }),
    );
  });

  it('records the miss even when the chat goes to the pool', async () => {
    const t = deps({ convo: owned, online: [], roster: [] });
    await handleRouting(job(), t.d);
    expect(t.recordOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'gone', stage: 'reclaim' }),
    );
  });

  it('does nothing to a chat that is already solved', async () => {
    const t = deps({ convo: { ...owned, status: 'solved' }, online: ['x'], roster: ['x'] });
    await handleRouting(job(), t.d);
    expect(t.assign).not.toHaveBeenCalled();
  });

  it('ignores a reclaim with no previous owner rather than guessing', async () => {
    const t = deps({ convo: owned, online: ['x'], roster: ['x'] });
    await handleRouting(job({ previousAgentId: undefined }), t.d);
    expect(t.assign).not.toHaveBeenCalled();
  });

  it('does not start an escalation ladder for a reclaimed chat', async () => {
    // A reclaim is a handover, not a fresh offer: the customer is mid-conversation
    // and the new owner should not be put on a 60-second miss timer.
    const t = deps({ convo: owned, online: ['taker'], roster: ['taker'] });
    await handleRouting(job(), t.d);
    expect(t.schedule).not.toHaveBeenCalled();
  });
});

/**
 * A ROSTER TOO SMALL TO ESCALATE.
 *
 * REPORTED FROM PRODUCTION (WeCare, 2026-09-10): "auto-assignment is not
 * working — it assigns to one agent, and if they don't reply it does not move
 * on." The routing was correct. Production had exactly ONE user in a routable
 * role at the time, so `assign` gave the chat to them and `escalate` had nobody
 * left to offer it to.
 *
 * The behaviour is right and must not change: a chat with one possible owner
 * stays with them rather than being churned. What was wrong is that the system
 * said "everyone tried" — a sentence that reads identically with a roster of
 * one or of twenty, and left a correct ladder looking broken.
 */
describe('escalating with too few agents', () => {
  const owned = { id: 'c1', assigned_agent: 'only-one', assigned_team: null, status: 'open' };
  const job = (over: Partial<RoutingJob> = {}): RoutingJob => ({
    conversationId: 'c1',
    stage: 'escalate',
    attemptedAgentIds: ['only-one'],
    outboundCountAtSchedule: 0,
    ...over,
  });

  it('RELEASES the chat to everyone when there is nobody else, and alerts', async () => {
    // Was 'KEEPS the chat ... never unassigns it'. Reversed deliberately: see
    // the escalate test above for why holding it hid the chat from the team.
    const t = deps({ convo: owned, online: ['only-one'], roster: ['only-one'] });
    await handleRouting(job(), t.d);
    expect(t.assign).toHaveBeenCalledWith('c1', null);
    // The supervisor, AND the one eligible agent who can now take it.
    expect(t.notify).toHaveBeenCalledTimes(2);
    expect(t.notify).toHaveBeenCalledWith(
      expect.objectContaining({ recipientId: 'only-one', kind: 'assigned' }),
    );
  });

  it('alerts EVERY supervisor, not just the first', async () => {
    const t = deps({
      convo: owned,
      online: ['only-one'],
      roster: ['only-one'],
      supervisors: ['sup-1', 'sup-2', 'sup-3'],
    });
    await handleRouting(job(), t.d);
    // 3 supervisors + the single eligible agent.
    expect(t.notify).toHaveBeenCalledTimes(4);
    for (const sup of ['sup-1', 'sup-2', 'sup-3']) {
      expect(t.notify).toHaveBeenCalledWith(expect.objectContaining({ recipientId: sup }));
    }
  });

  it('still releases the chat when there is nobody to alert', async () => {
    /*
     * Production has ZERO `WeCare Supervisor` accounts, so this is not a
     * hypothetical. The release is what the customer feels; the alert is
     * secondary and must never be able to block it.
     */
    const logged: string[] = [];
    const t = deps({ convo: owned, online: ['only-one'], roster: ['only-one'], supervisors: [] });
    (t.d as { log: (m: string, x?: unknown) => void }).log = (m) => logged.push(m);
    await handleRouting(job(), t.d);
    expect(t.assign).toHaveBeenCalledWith('c1', null);
    /* No supervisor exists to alert — but the agent is still told, which is the
       half that actually gets the customer answered. */
    expect(t.notify).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'no_agent' }));
    expect(t.notify).toHaveBeenCalledWith(
      expect.objectContaining({ recipientId: 'only-one', kind: 'assigned' }),
    );
    // Said out loud: an alert nobody receives must not look like one that was sent.
    expect(logged.join(' ')).toMatch(/nobody to alert/i);
  });

  it('still releases the chat when the alert itself fails', async () => {
    const t = deps({ convo: owned, online: ['only-one'], roster: ['only-one'] });
    t.notify.mockRejectedValue(new Error('notifications queue is down'));
    await handleRouting(job(), t.d);
    expect(t.assign).toHaveBeenCalledWith('c1', null);
  });

  it('says the ROSTER is the problem, not that everyone was tried', async () => {
    /*
     * The diagnostic that was missing. Without it the only evidence is a log
     * line that sounds like normal exhaustion, so the next person to hit this
     * re-investigates the ladder instead of the roster.
     */
    const logged: string[] = [];
    const t = deps({ convo: owned, online: ['only-one'], roster: ['only-one'] });
    (t.d as { log: (m: string, x?: unknown) => void }).log = (m) => logged.push(m);
    await handleRouting(job(), t.d);
    expect(logged.join(' ')).toMatch(/ROSTER TOO SMALL/);
  });

  it('still escalates normally the moment a second agent exists', async () => {
    // The same conversation, the same job — one more agent on the roster is the
    // whole difference between "broken" and "working".
    const t = deps({
      convo: owned,
      online: ['only-one', 'second'],
      roster: ['only-one', 'second'],
    });
    await handleRouting(job(), t.d);
    expect(t.assign).toHaveBeenCalledWith('c1', 'second');
  });

  it('reports exhaustion normally when the roster really was worked through', async () => {
    // Three agents, all three already offered it: that IS "everyone tried", and
    // must not be mislabelled a configuration problem.
    const logged: string[] = [];
    const t = deps({
      convo: { ...owned, assigned_agent: 'c' },
      online: [],
      roster: ['a', 'b', 'c'],
    });
    (t.d as { log: (m: string, x?: unknown) => void }).log = (m) => logged.push(m);
    await handleRouting(job({ attemptedAgentIds: ['a', 'b', 'c'] }), t.d);
    expect(logged.join(' ')).toMatch(/everyone available has been tried/);
    expect(logged.join(' ')).not.toMatch(/ROSTER TOO SMALL/);
  });
});

/*
 * OWNER, 2 Dec 2026: Sultan was offered chat 3edf38fd at 12:40:47; the 60 s ran
 * out at 12:41:47 and routing moved it to Nada - his reply landed at 12:41:51.
 * An agent typing in the chat holds it a little longer; bounded.
 */
describe('an agent typing a reply keeps the chat', () => {
  beforeEach(() => vi.clearAllMocks());
  const typingBy = (agent: string) => new Set([`routing:typing:c1=${agent}`]);
  const owned = { id: 'c1', assigned_agent: 'sultan', assigned_team: null, status: 'open' };

  it('holds the step instead of moving the chat', async () => {
    const t = deps({ online: ['sultan', 'nada'], convo: owned, keys: typingBy('sultan') });
    await handleRouting(job({ stage: 'escalate', attemptedAgentIds: ['sultan'] }), t.d);
    expect(t.assign).not.toHaveBeenCalled();
    expect(t.recordOutcome).not.toHaveBeenCalled();
    expect(t.schedule).toHaveBeenCalledWith(
      expect.objectContaining({ stage: 'escalate', typingHolds: 1 }),
      15_000,
    );
  });

  it('moves it as before when nobody is typing', async () => {
    const t = deps({ online: ['sultan', 'nada'], convo: owned });
    await handleRouting(job({ stage: 'escalate', attemptedAgentIds: ['sultan'] }), t.d);
    expect(t.recordOutcome).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'missed' }));
  });

  it('someone ELSE typing does not hold it for the agent who is silent', async () => {
    const t = deps({ online: ['sultan', 'nada'], convo: owned, keys: typingBy('nada') });
    await handleRouting(job({ stage: 'escalate', attemptedAgentIds: ['sultan'] }), t.d);
    expect(t.recordOutcome).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'missed' }));
  });

  it('never holds for ever: after 4 holds the chat moves', async () => {
    const t = deps({ online: ['sultan', 'nada'], convo: owned, keys: typingBy('sultan') });
    await handleRouting(
      job({ stage: 'escalate', attemptedAgentIds: ['sultan'], typingHolds: 4 }),
      t.d,
    );
    expect(t.recordOutcome).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'missed' }));
  });
});

/*
 * THE FIRST AGENT WHO COMES ONLINE TAKES THE WAITING CHATS (owner, 15 Dec
 * 2026): "the long term right procedure is to hand it to the first agent who
 * comes online". With nobody online a chat waits in the shared pool; the
 * gateway queues one `claim` per waiting chat when an agent signs in, and this
 * stage re-checks everything before handing it over.
 */
describe('claim: an agent came online and the pool has chats waiting', () => {
  beforeEach(() => vi.clearAllMocks());
  const unowned = { id: 'c1', assigned_agent: null, assigned_team: null, status: 'open' };

  it('hands a waiting chat to the agent who just came online, with the usual 60 s timer', async () => {
    const { d, assign, schedule, notify } = deps({
      online: ['sara'],
      roster: ['sara'],
      convo: unowned,
      outbound: 2,
    });
    await handleRouting(job({ stage: 'claim', claimAgentId: 'sara' }), d);
    expect(assign).toHaveBeenCalledWith('c1', 'sara');
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ recipientId: 'sara' }));
    expect(schedule).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'escalate',
        attemptedAgentIds: ['sara'],
        outboundCountAtSchedule: 2,
      }),
      ROUTING_FIRST_WAIT_MS,
    );
  });

  it('takes a chat the ladder already released to everyone', async () => {
    const keys = new Set(['routing:pooled:c1']);
    const { d, assign } = deps({ online: ['sara'], roster: ['sara'], convo: unowned, keys });
    await handleRouting(job({ stage: 'claim', claimAgentId: 'sara' }), d);
    expect(assign).toHaveBeenCalledWith('c1', 'sara');
  });

  it('leaves a chat somebody already took', async () => {
    const { d, assign, schedule } = deps({
      online: ['sara'],
      roster: ['sara', 'nada'],
      convo: { ...unowned, assigned_agent: 'nada' },
    });
    await handleRouting(job({ stage: 'claim', claimAgentId: 'sara' }), d);
    expect(assign).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });

  it('leaves a solved chat', async () => {
    const { d, assign } = deps({
      online: ['sara'],
      roster: ['sara'],
      convo: { ...unowned, status: 'solved' },
    });
    await handleRouting(job({ stage: 'claim', claimAgentId: 'sara' }), d);
    expect(assign).not.toHaveBeenCalled();
  });

  it('does nothing if the agent signed out again before the job ran', async () => {
    const { d, assign } = deps({ online: [], roster: ['sara'], convo: unowned });
    await handleRouting(job({ stage: 'claim', claimAgentId: 'sara' }), d);
    expect(assign).not.toHaveBeenCalled();
  });

  it('ONE AT A TIME: no second waiting chat while the agent owes a first reply', async () => {
    // Owner, 15 Dec 2026: "one by one, the time shouldn't start all at once".
    const { d, assign, schedule } = deps({
      online: ['sara'],
      roster: ['sara'],
      convo: unowned,
      owes: true,
    });
    await handleRouting(job({ stage: 'claim', claimAgentId: 'sara' }), d);
    expect(assign).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });

  it('never gives a chat to someone outside its team, or outside the routing roster', async () => {
    const { d, assign } = deps({
      online: ['supervisor'],
      roster: ['day-1'],
      convo: { ...unowned, assigned_team: 'day-shift' },
    });
    await handleRouting(job({ stage: 'claim', claimAgentId: 'supervisor' }), d);
    expect(assign).not.toHaveBeenCalled();
  });
});
