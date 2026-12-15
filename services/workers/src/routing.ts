/**
 * Auto-assignment: give a new conversation to ONE agent, escalate if they stall.
 *
 * Without this every agent sees every incoming chat, which is the classic
 * diffusion-of-responsibility failure — three agents each assume another is
 * taking it, and the customer waits. Assigning to a named agent fixes that, but
 * creates the opposite risk: a single unavailable agent now blocks the queue. The
 * escalation ladder exists for exactly that.
 *
 *   assign     pick the idlest ONLINE agent, hand it over
 *   escalate   no reply in 60s → hand to the next idlest, skipping whoever failed
 *   broadcast  no reply in a further 30s → hand to the least-loaded agent
 *
 * EVERY conversation ends up owned. The ladder used to fall back to "release to
 * the whole pool" — writing a null assignee — in two places: when nobody was
 * online, and at the end of the ladder. Both recreate the exact failure the
 * feature exists to prevent, so both are gone. When no agent is online the chat
 * goes to whoever currently holds the fewest open ones; they find it waiting
 * when they log in, which is strictly better than nobody finding it at all.
 *
 * TEAMS scope the candidates. A chat assigned to a team is a handover — the
 * night shift passing work to the day shift — so the ladder only ever offers it
 * to agents on that team; picking the idlest agent across the whole company
 * would hand it straight back to the shift that just handed it over.
 *
 * "Replied" is detected by comparing the OUTBOUND message count against the count
 * captured when the timer was scheduled. Timestamps would need the gateway and
 * this service to agree on a clock; a counter needs no such agreement.
 *
 * Manual assignment always wins: if the conversation's assignee changed to
 * somebody this ladder did not choose, a human intervened and the ladder stops.
 */
import type { Redis, Cluster } from 'ioredis';
import {
  ROUTING_FIRST_WAIT_MS,
  ROUTING_SECOND_WAIT_MS,
  ROUTING_RECLAIM_WAIT_MS,
  ROUTING_SESSION_GAP_MS,
  normaliseConversationStatus,
  type RoutingJob,
} from '@yiji/shared-types';

/** Same key the gateway writes; see services/socket-gateway/src/presence-store.ts. */
const PRESENCE_KEY = 'presence:agents';
const PRESENCE_TTL_MS = 90_000;

/**
 * "THE LADDER ALREADY RELEASED THIS CHAT TO THE POOL IN THIS SESSION."
 *
 * Set when the last rung opens a chat to everyone; cleared when a new session
 * starts; expires after ROUTING_SESSION_GAP_MS (a later message is a new
 * session by then anyway). Without it every customer message into a pooled
 * chat ran the whole ladder again - measured on production 19 Nov, chat
 * f10a9a3e went Mohamed -> Sultan -> pool, four times in 16 minutes, one
 * round per customer line (owner, 25 Nov 2026: a chat in progress must not
 * move to another agent).
 */
/** One more look this long after a step, when its agent is typing a reply. */
export const ROUTING_TYPING_HOLD_MS = 15_000;
/** At most this many holds per step: one extra minute, never for ever. */
export const ROUTING_TYPING_MAX_HOLDS = 4;
const pooledKey = (conversationId: string) => `routing:pooled:${conversationId}`;

export interface RoutingDeps {
  redis: Redis | Cluster;
  /** Minimal Directus surface, injected so this stays unit-testable. */
  directus: {
    getConversation(id: string): Promise<{
      id: string;
      assigned_agent: string | null;
      assigned_team: string | null;
      status: string;
    } | null>;
    countOutboundMessages(conversationId: string): Promise<number>;
    /**
     * Set the owner. `null` RELEASES the conversation to the unassigned pool,
     * which is where a reclaim puts a chat when nobody can take it — an
     * offline owner hides it, no owner makes it visible to everyone.
     */
    assign(conversationId: string, agentId: string | null): Promise<void>;
    /**
     * Agent ids eligible for this conversation, LEAST BUSY FIRST, where "busy"
     * is their count of open conversations. Scoped to `teamId` when the chat
     * carries one.
     *
     * Routing walks this list and takes the first agent who is ONLINE, so
     * the most free agent who is here gets the chat. Nobody online means
     * nobody: the chat waits in the shared pool.
     */
    agentsByLoad(teamId: string | null): Promise<string[]>;
    /**
     * True while the agent owns an open chat nobody has answered yet. A pool
     * claim waits until it is false: one waiting chat at a time.
     */
    owesFirstReply(agentId: string): Promise<boolean>;
    /**
     * Append the outcome of one offer. This is the ONLY place the system learns
     * that an agent was given a conversation and did not answer it — the ladder
     * silently moves on, so without a record "missed" is unmeasurable after the
     * fact.
     */
    recordOutcome(row: {
      conversationId: string;
      agentId: string;
      /** `handed_over` = the agent chose to hand it on when signing out: not a miss. */
      outcome: 'answered' | 'missed' | 'handed_over';
      stage: RoutingJob['stage'] | 'handover';
      secondsHeld: number;
    }): Promise<void>;
    /**
     * Who to tell when a chat runs out of agents to offer it to.
     *
     * Resolved by ROLE against the live database rather than by privilege: the
     * one time this was done by privilege it reached nobody at all. Optional so
     * an older wiring keeps working — the ladder still releases the chat, it
     * just cannot raise the alarm.
     */
    supervisorIds?(): Promise<string[]>;
    /** The agent's display name; optional so an older wiring still routes. */
    agentName?(id: string): Promise<string | null>;
  };
  /**
   * Raise a supervisor alert. Optional and deliberately best-effort: failing to
   * notify must never stop the chat being released, which is the part the
   * customer feels.
   */
  notify?(input: {
    recipientId: string;
    conversationId: string;
    title: string;
    body: string;
    /**
     * WHICH notification this is — and, crucially, how its job is keyed.
     *
     * `no_agent` is the supervisor alert: once per conversation, so its job id
     * is deterministic and a ladder that runs twice cannot alert twice.
     *
     * `assigned` is the handover telling an agent the chat is theirs. It must
     * NOT share that keying. BullMQ ignores an `add()` whose job id already
     * exists, completed or not, so a deterministic id per conversation+agent
     * would silently swallow the second and every later handover to the same
     * agent on the same chat — a chat passed back to somebody an hour later
     * would arrive in the same silence this whole change exists to end.
     */
    kind: 'assigned' | 'no_agent' | 'moved_away';
  }): Promise<void>;
  /** Enqueue the next stage after `delayMs`. */
  schedule(job: RoutingJob, delayMs: number): Promise<void>;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

/**
 * Who should get this conversation next.
 *
 * Online agents first, idlest first — someone at their desk answers sooner than
 * someone who is not. Then, only if that comes up empty, the least-loaded agent
 * whether or not they are online, because a chat with an owner who is currently
 * away still gets found; a chat with no owner gets found by nobody.
 *
 * `eligible` is the team roster when the chat has a team, and everyone
 * otherwise. Passing it in (rather than filtering afterwards) is what stops a
 * team handover being answered by the shift that handed it over.
 */
/**
 * Is this agent present right now?
 *
 * The reclaim timer runs 90 s after a socket dropped, and in that time the
 * agent may have signed back in. Asking again at run time is what makes the
 * delay a grace period rather than a countdown to losing your conversation.
 *
 * DELIBERATELY DOES NOT SWEEP THE TTL, and that is the whole point of this
 * function existing separately from the membership test inside `nextAgent`.
 *
 * The set's score is the agent's last ACTIVITY, refreshed only when they send
 * a message — so the TTL sweep that `nextAgent` performs evicts an agent who
 * is signed in and reading but has not typed for 90 seconds. Sweeping here
 * would therefore take a live conversation away from an agent sitting at their
 * desk, which is exactly the behaviour the owner ruled out (2026-09-10): a
 * chat moves only if the agent LOGGED OUT and did not come back, never because
 * they were quiet.
 *
 * `online()` adds on connect, `offline()` removes on disconnect and sign-out,
 * and since 26 Nov 2026 the gateway re-adds every agent it holds a socket for
 * every 45 s - so "in the set and refreshed within the TTL" means "holds a
 * session", however long ago they last typed. (It does not SWEEP: removing
 * entries is the gateway's and `nextAgent`'s business.)
 */
async function isSignedIn(redis: Redis | Cluster, agentId: string): Promise<boolean> {
  /*
   * PRESENT AND RECENT (26 Nov 2026). The gateway now re-scores every agent it
   * holds a socket for every 45 s, so the score means "still connected", not
   * "last typed": a quiet agent at their desk is always within the TTL. Recency
   * is what stops a leftover entry (a socket that closed between two ticks)
   * from passing for a signed-in agent - the same test the gateway's own
   * `isOnline` applies.
   */
  const score = await redis.zscore(PRESENCE_KEY, agentId);
  return score !== null && Number(score) > Date.now() - PRESENCE_TTL_MS;
}

async function nextAgent(
  redis: Redis | Cluster,
  attempted: string[],
  eligible: string[],
  /**
   * An agent who should keep this chat if they are still online and eligible -
   * the CURRENT OWNER, when a customer starts a new session in a chat somebody
   * already holds (reopened, or back after hours). The "least loaded" rule
   * would sort them behind a colleague carrying one fewer chat, and they are
   * the one agent guaranteed to be carrying THIS one (owner, 2026-09-16).
   *
   * Preference, not a guarantee: they must still be online and eligible, and
   * must not be in the skip-list. When they are not, the ladder moves on.
   */
  prefer?: string | null,
): Promise<string | null> {
  const skip = new Set(attempted);
  /**
   * An EMPTY eligible list means nobody is eligible — not everybody.
   *
   * This used to fall back to `null` ("no restriction"), so a deployment with
   * no Agent-role users would hand the chat to whoever happened to be online:
   * an Administrator, or any account holding a socket. That is the same failure
   * as routing to a service account, reached by a different door. With nobody
   * eligible the honest outcome is nobody — the caller then leaves the chat in
   * the unassigned pool, where every agent can see and rescue it, and logs that
   * the roster is misconfigured.
   */
  const allowed = new Set(eligible);

  await redis.zremrangebyscore(PRESENCE_KEY, '-inf', Date.now() - PRESENCE_TTL_MS);
  const online = new Set(await redis.zrange(PRESENCE_KEY, 0, -1));

  /*
   * AMONG THE ONLINE AGENTS, TAKE THE LEAST LOADED — not whoever Redis lists
   * first.
   *
   * This used to be `online.find(...)`, which walks the presence set in SCORE
   * order. That score is last ACTIVITY, and it only moves when an agent sends a
   * message — so an agent who is signed in and quiet keeps the same score for
   * ever and sits at the head of the set permanently. Every new chat therefore
   * went to the same person while their colleagues sat idle: reported
   * 2026-09-14 with two consecutive customers both routed to Amjad and nothing
   * to Nada or Shatha, who were equally online.
   *
   * `eligible` is already ordered least-loaded-first by `agentsByLoad`, which
   * is the definition of "most idle" the owner asked for. Walking THAT order
   * and keeping the first online candidate gives both properties at once:
   * present, and carrying the fewest open chats.
   */
  // The owner keeps their own chat while they are still here. Checked against
  // exactly the same conditions as anybody else — online, eligible, not skipped
  // — so this can only ever change WHICH eligible agent is chosen, never widen
  // who is eligible.
  if (prefer && !skip.has(prefer) && allowed.has(prefer) && online.has(prefer)) return prefer;

  const onlineHit = eligible.find((id) => !skip.has(id) && allowed.has(id) && online.has(id));
  if (onlineHit) return onlineHit;

  /*
   * NOBODY ONLINE: NOBODY (owner, 15 Dec 2026: "the chat must be assigned as
   * per the mechanism only to the most free agent who is online").
   *
   * This used to fall back to the least-loaded agent whether or not they were
   * signed in. Chat 3ae8fcfd went to Naif at 10:10, seven hours after his
   * shift; Nada answered it and it still was not hers, so it dropped out of her
   * list. Returning null leaves the chat in the shared pool: every agent sees
   * it and the first reply takes it. Giving a chat to an OFFLINE colleague is a
   * manual decision only - the night agent handing over to the morning shift.
   */
  return null;
}

/**
 * NOBODY LEFT TO OFFER IT TO — so make it everyone's, and say so out loud.
 *
 * The chat is released to the unassigned pool rather than left pinned to the
 * agent who did not answer. Those are not the same thing: an owned chat is
 * filtered out of "unassigned" views and looks handled, so leaving it owned
 * hides it from the very people who could rescue it. Unassigned, every agent —
 * INCLUDING the one who was holding it — can see and take it.
 *
 * Then alert a supervisor, because this is the state nobody is watching by
 * definition: the roster is exhausted, so no amount of waiting produces an
 * owner. Best-effort and after the release, so a notification failure cannot
 * cost the customer their place in the queue.
 */
async function releaseToPoolAndAlert(
  deps: RoutingDeps,
  convo: { id: string },
  reason: string,
  extra: Record<string, unknown>,
  /** Everyone who could take it now. They are the point of releasing it. */
  eligible: string[] = [],
): Promise<void> {
  const { directus, notify, log, redis } = deps;
  await directus.assign(convo.id, null);
  log(reason, { id: convo.id, ...extra });
  // Best-effort: a missing marker only means the next message re-offers it.
  await redis.set(pooledKey(convo.id), '1', 'PX', ROUTING_SESSION_GAP_MS).catch(() => undefined);

  if (!notify) return;

  /*
   * TELL THE AGENTS, NOT JUST A SUPERVISOR (owner, 2026-09-16).
   *
   * Releasing a chat to the pool makes it everyone's — and this told only
   * supervisors, so the agents who could actually pick it up learned nothing.
   * A customer sat in a queue that every agent was entitled to answer and none
   * of them knew existed.
   *
   * Sent to every eligible agent, which is what makes their portal beep: the
   * sound fires on a notification addressed to them. The supervisor alert
   * below still goes out — it answers a different question ("why did nobody
   * answer this?") and is the only warning that the ladder ran out of people.
   */
  await Promise.all(
    eligible.map((recipientId) =>
      notify({
        recipientId,
        conversationId: convo.id,
        title: 'A chat is waiting for anyone',
        body: 'Nobody has picked this up. It is open to every agent — take it if you can.',
        kind: 'assigned',
      }).catch(() => undefined),
    ),
  );

  if (!directus.supervisorIds) return;
  try {
    const supervisors = await directus.supervisorIds();
    if (supervisors.length === 0) {
      // Worth a line of its own: an alert nobody receives is indistinguishable
      // from an alert that was never raised, and that silence is what made the
      // previous "notify the admins" bug invisible for so long.
      log('routing: nobody to alert — no supervisor or admin accounts exist', { id: convo.id });
      return;
    }
    await Promise.all(
      supervisors.map((recipientId) =>
        notify({
          recipientId,
          conversationId: convo.id,
          title: 'Chat waiting with no agent',
          body: 'Nobody answered and there was no one else to offer it to. It is now unassigned and visible to every agent.',
          kind: 'no_agent',
        }).catch(() => undefined),
      ),
    );
  } catch {
    // Alerting is the secondary duty here; the release above already happened.
  }
}

/**
 * Hand the chat to an agent AND TELL THEM.
 *
 * `directus.assign` writes a column, nothing more. That is invisible: the
 * agent portal's beep is wired to `inbox:activity`, which the gateway emits
 * when a MESSAGE arrives — so a chat the ladder moved made no sound at all.
 * The second agent inherited a waiting customer in silence, and the only reason
 * it ever seemed to work is that a customer often writes again straight after,
 * which rings the bell for a different reason (owner, 2026-09-16).
 *
 * A notification row is the right carrier rather than a socket emit: the
 * workers hold no socket, and a row survives the agent not being connected at
 * the instant the ladder ran — which is the whole point of a 60-second timer.
 * The bell polls and refreshes on inbox activity, so it surfaces either way.
 *
 * Best-effort, and always AFTER the assignment: a notification failure must
 * never cost the customer their place in the queue.
 */
async function assignAndNotify(
  deps: RoutingDeps,
  conversationId: string,
  agentId: string,
  body: string,
): Promise<void> {
  const { directus, notify, log } = deps;
  await directus.assign(conversationId, agentId);
  if (!notify) return;
  try {
    await notify({
      recipientId: agentId,
      conversationId,
      title: 'A chat was assigned to you',
      body,
      kind: 'assigned',
    });
  } catch {
    // The assignment above is what matters and has already happened.
    log('routing: could not notify the new assignee', { id: conversationId, agent: agentId });
  }
}

/**
 * THE AGENT WHO WENT IS TOLD WHERE THEIR CHAT WENT (owner, 29 Nov 2026).
 * 2 Dec: Sultan went offline at 14:51 and his chat moved to Nada 90 s later -
 * correct, but nobody told him. The notice waits in his bell for his return.
 */
async function tellPreviousOwner(
  deps: RoutingDeps,
  conversationId: string,
  previous: string,
  /** Null = nobody was free: it went to the unassigned queue. */
  to: string | null,
  chosen: boolean,
): Promise<void> {
  const { notify, log } = deps;
  if (!notify) return;
  const name = to
    ? ((await deps.directus.agentName?.(to).catch(() => null)) ?? 'another agent')
    : 'the unassigned queue, for the next free agent';
  try {
    await notify({
      recipientId: previous,
      conversationId,
      title: chosen ? 'Your chat was handed over' : 'Your chat was moved while you were away',
      body: chosen
        ? `You signed out, so this chat went to ${name}.`
        : `You were offline for 90 seconds, so this chat went to ${name}.`,
      kind: 'moved_away',
    });
  } catch {
    log('routing: could not tell the previous owner', { id: conversationId, agent: previous });
  }
}

export async function handleRouting(job: RoutingJob, deps: RoutingDeps): Promise<void> {
  const { redis, directus, schedule, log } = deps;
  const convo = await directus.getConversation(job.conversationId);

  /*
   * Gone, or already wrapped up — nothing to route.
   *
   * Compared through `normaliseConversationStatus` rather than against literals.
   * The live vocabulary is `open` / `solved`; `closed` and `resolved` are
   * RETIRED names that this guard was still checking for, so a conversation
   * marked `solved` read as routable and could be assigned to somebody after it
   * had been finished. Found by a reclaim test asserting a solved chat is left
   * alone. Historical rows still carry the retired values, which is exactly
   * what the normaliser is for.
   */
  if (!convo || normaliseConversationStatus(convo.status) === 'solved') {
    log('routing: conversation not routable', { id: job.conversationId });
    return;
  }

  /*
   * The pool this chat may be offered to: its team's roster, or everyone.
   *
   * AN EMPTY TEAM FALLS BACK TO EVERYONE (owner, 2026-09-27).
   *
   * Scoping to a team is a routing preference; leaving a customer unowned is a
   * failure. When the team has nobody eligible the ladder used to find an empty
   * roster, log "NO ELIGIBLE AGENTS" and stop — so the chat stayed unassigned,
   * which every agent can see, and it read as "the chat was sent to all agents
   * with no assignment". Measured in production: conversation 70391d73 is
   * scoped to the "Support" team, that team has ZERO members (all eight agents
   * carry no team at all), and every customer message into it since 2026-09-15
   * hit that dead end. The chat at 08:13 the same morning, with no team, routed
   * perfectly through all three rungs.
   *
   * Preferring the team still holds — the fallback only runs when the team
   * yields nobody, and it says so loudly, because an empty team is a roster
   * problem somebody has to fix. Routing slightly outside the intended team is
   * strictly better than a customer nobody is answering.
   */
  let eligible = await directus.agentsByLoad(convo.assigned_team);
  if (convo.assigned_team && eligible.length === 0) {
    eligible = await directus.agentsByLoad(null);
    log('routing: TEAM HAS NO ELIGIBLE AGENTS — falling back to the whole roster', {
      id: convo.id,
      team: convo.assigned_team,
      fallbackAgents: eligible.length,
    });
  }

  /*
   * RECLAIM — the owner's connection dropped mid-conversation.
   *
   * Everything below assumes "nobody has answered yet"; this stage is the one
   * case where a chat that IS owned must move. It is scheduled by the gateway
   * when an agent's socket goes away, and it deliberately runs late
   * (ROUTING_RECLAIM_WAIT_MS) so an agent who reloads or crosses a network
   * boundary keeps their chat.
   *
   * It re-checks EVERYTHING at run time rather than trusting the schedule:
   * ownership may have changed, and the agent may simply be back.
   */
  if (job.stage === 'reclaim') {
    const previous = job.previousAgentId;
    if (!previous) {
      log('routing: reclaim without a previous owner, ignoring', { id: convo.id });
      return;
    }
    /* Somebody else already owns it — a human moved it, or the agent came back
       and handed it on. Their decision outranks this timer. */
    if (convo.assigned_agent !== previous) {
      log('routing: reclaim superseded, standing down', { id: convo.id });
      return;
    }
    /* THEY CAME BACK. The whole point of the delay: a reload or a network
       change must not cost an agent their conversation. */
    if (await isSignedIn(redis, previous)) {
      log('routing: previous owner is signed back in, keeping the chat', {
        id: convo.id,
        agent: previous,
      });
      return;
    }
    // Never hand it back to the agent who just vanished.
    const agent = await nextAgent(redis, [previous, ...job.attemptedAgentIds], eligible);
    if (!agent) {
      /* Nobody to take it. Leaving it with an offline agent would hide it, so
         it goes to the unassigned pool where every agent can see and rescue
         it — the same choice `assign` makes when the roster is empty. */
      await directus.assign(convo.id, null);
      await directus.recordOutcome({
        conversationId: convo.id,
        agentId: previous,
        outcome: job.immediate ? 'handed_over' : 'missed',
        stage: job.immediate ? 'handover' : 'reclaim',
        secondsHeld: job.immediate ? 0 : Math.round(ROUTING_RECLAIM_WAIT_MS / 1000),
      });
      await tellPreviousOwner(deps, convo.id, previous, null, job.immediate === true);
      log('routing: owner offline and nobody to take it — released to the pool', {
        id: convo.id,
        previous,
      });
      return;
    }
    // Inherited from somebody who went offline — the agent had no part in this
    // and no message arrives to announce it, so it is the quietest handover of
    // the three.
    await assignAndNotify(
      deps,
      convo.id,
      agent,
      job.immediate
        ? 'A chat was handed to you because the agent handling it signed out.'
        : 'A chat was moved to you because the agent handling it went offline.',
    );
    /* Measured, per the owner's request: every handover leaves a row saying
       whose chat moved, to whom, and why. `routing_events` is what the reports
       already read. A hand-over the agent CHOSE on sign-out is not a miss and
       never counts as one. */
    await directus.recordOutcome({
      conversationId: convo.id,
      agentId: previous,
      outcome: job.immediate ? 'handed_over' : 'missed',
      stage: job.immediate ? 'handover' : 'reclaim',
      secondsHeld: job.immediate ? 0 : Math.round(ROUTING_RECLAIM_WAIT_MS / 1000),
    });
    await tellPreviousOwner(deps, convo.id, previous, agent, job.immediate === true);
    log('routing: reclaimed from an offline agent', {
      id: convo.id,
      from: previous,
      to: agent,
      immediate: job.immediate === true,
    });
    return;
  }

  /*
   * CLAIM - hand ONE waiting chat from the shared pool to an online agent
   * (owner, 15 Dec 2026: "could be assigned to the first agent online, but one
   * by one, the time shouldn't start all at once").
   *
   * Queued by the gateway when an agent signs in, replies, or solves or moves
   * a chat. Everything is re-checked here, because the chat may have been
   * taken in the meantime and the agent may already have left: still open,
   * still unowned, the agent still signed in, eligible for this chat (routing
   * roster, and its team), and NOT still owing a first reply on another chat.
   * Anything else stands down without a write. Then it is an ordinary
   * assignment, with the usual 60 s before the ladder moves on.
   */
  if (job.stage === 'claim') {
    const agent = job.claimAgentId;
    if (!agent || convo.assigned_agent) {
      log('routing: claim - already owned, standing down', { id: convo.id, agent });
      return;
    }
    if (!eligible.includes(agent) || !(await isSignedIn(redis, agent))) {
      log('routing: claim - agent not eligible or no longer online, standing down', {
        id: convo.id,
        agent,
      });
      return;
    }
    /* One at a time: the next waiting chat comes once this one is answered. */
    if (await directus.owesFirstReply(agent)) {
      log('routing: claim - agent still owes a first reply, the next chat waits', {
        id: convo.id,
        agent,
      });
      return;
    }
    await redis.del(pooledKey(convo.id)).catch(() => undefined);
    await assignAndNotify(deps, convo.id, agent, 'A customer is waiting. Open the chat to reply.');
    const outbound = await directus.countOutboundMessages(convo.id);
    await schedule(
      {
        conversationId: convo.id,
        stage: 'escalate',
        attemptedAgentIds: [agent],
        outboundCountAtSchedule: outbound,
      },
      ROUTING_FIRST_WAIT_MS,
    );
    log('routing: claimed from the pool by an agent who came online', { id: convo.id, agent });
    return;
  }

  if (job.stage === 'assign') {
    // A new session starts the pool question afresh.
    if (job.sessionStarted) await redis.del(pooledKey(convo.id)).catch(() => undefined);
    if (convo.assigned_agent) {
      /*
       * OWNED. THE LADDER BELONGS TO THE FIRST MESSAGE OF A SESSION - AND TO
       * NOTHING ELSE (owner, 2026-11-16: "once an agent handles it, it should
       * not be applied to each and every message the customer sends").
       *
       * From 14 Sep to 16 Nov this branch re-armed the ladder on EVERY
       * customer message into an owned chat (60 s to the owner, then the
       * next agent, then the pool). Measured on production the evening of
       * 15 Nov, chat 46a5441c: the customer sent ten short lines in two
       * minutes while the agent was reading and answering; ten timers ran at
       * once, the chat was "escalated" to its own owner nine times, released
       * to nobody seven times and handed to a colleague twice - one second
       * before the owner's reply landed. The owner has no team, so each
       * hand-off cut his read access and his screen went blank. 71 assignment
       * writes on that one chat, 1,312 notifications in a day.
       *
       * So: an owned chat is left alone - unless THIS message started a new
       * session, which the gateway decides where it stores the message (a
       * solved chat reopened, or a return after ROUTING_SESSION_GAP_MS of
       * silence). Then the first-message rungs run again, exactly as for a
       * new chat, with the current owner getting first refusal while they are
       * online - the thread is theirs, and a customer who comes back should
       * meet the person who knows the case. An owner who is not signed in
       * keeps nothing: the customer is waiting now.
       */
      if (!job.sessionStarted) {
        log(
          'routing: owned - the ladder belongs to the first message of a session, standing down',
          {
            id: convo.id,
            agent: convo.assigned_agent,
          },
        );
        return;
      }
      const owner = convo.assigned_agent;
      /*
       * THE CUSTOMER IS CARRYING ON, NOT COMING BACK (owner, 25 Nov 2026: "when
       * an agent is chatting with the customer, also after the first response,
       * when chat is in process, the chat gets reassigned to other agent. This
       * shouldn't happen.").
       *
       * The agent marks the chat solved, the customer writes "thanks" or one
       * more question a few minutes later, and that reopen counted as a new
       * session: the owner got 60 s, then the chat went to a colleague and the
       * pool. Measured on production 18-25 Nov: 15 of the 32 hand-offs after a
       * reply were this (chats 70f4f45f, 07e1a554, 722c276a...). Within the
       * session gap the owner simply keeps it while signed in - no timer. A
       * signed-out owner, or a return after the gap, still runs the ladder.
       */
      if (job.resumedWithinGap && (await isSignedIn(redis, owner))) {
        log('routing: reopened within the session gap - kept with its signed-in owner', {
          id: convo.id,
          agent: owner,
        });
        return;
      }
      const chosen = await nextAgent(redis, [], eligible, owner);
      if (!chosen) {
        /* Nobody online, the owner included (an online owner is preferred
           above). Left with a signed-out owner the chat is hidden from everyone
           who is here, so it goes to the shared pool instead. */
        await directus.assign(convo.id, null);
        log('routing: new session, owner signed out and nobody online - released to the pool', {
          id: convo.id,
          previous: owner,
          team: convo.assigned_team,
        });
        return;
      }
      const baseline = await directus.countOutboundMessages(convo.id);
      if (chosen !== owner) {
        await assignAndNotify(
          deps,
          convo.id,
          chosen,
          'A customer came back and the agent who handled them is away. Please reply.',
        );
      }
      /* The owner is not told twice: the customer's message already rang the
         inbox bell for them. The timer is the same 60 s as for a new chat. */
      await schedule(
        {
          conversationId: convo.id,
          stage: 'escalate',
          attemptedAgentIds: [chosen],
          outboundCountAtSchedule: baseline,
        },
        ROUTING_FIRST_WAIT_MS,
      );
      log('routing: new session in an owned chat - first-message ladder armed', {
        id: convo.id,
        owner,
        agent: chosen,
      });
      return;
    }
    /* RELEASED TO EVERYONE ALREADY: it stays in the pool, which every agent
       sees, until somebody takes it or a new session starts (see pooledKey). */
    if (!job.sessionStarted && (await redis.exists(pooledKey(convo.id)).catch(() => 0)) > 0) {
      log('routing: already released to every agent this session - left in the pool', {
        id: convo.id,
      });
      return;
    }
    const agent = await nextAgent(redis, job.attemptedAgentIds, eligible);
    if (!agent) {
      // Nobody eligible is online (or no agents exist at all). The chat stays
      // in the shared pool, where every agent sees it and the first reply
      // takes it.
      log('routing: nobody online - conversation left in the shared pool', {
        id: convo.id,
        team: convo.assigned_team,
      });
      return;
    }
    await assignAndNotify(deps, convo.id, agent, 'A customer is waiting. Open the chat to reply.');
    const outbound = await directus.countOutboundMessages(convo.id);
    await schedule(
      {
        conversationId: convo.id,
        stage: 'escalate',
        attemptedAgentIds: [...job.attemptedAgentIds, agent],
        outboundCountAtSchedule: outbound,
      },
      ROUTING_FIRST_WAIT_MS,
    );
    log('routing: assigned', { id: convo.id, agent });
    return;
  }

  // --- escalate / broadcast both first ask: did anyone actually reply? ---
  const outboundNow = await directus.countOutboundMessages(convo.id);
  const held = job.stage === 'escalate' ? ROUTING_FIRST_WAIT_MS : ROUTING_SECOND_WAIT_MS;
  const offeredTo = job.attemptedAgentIds[job.attemptedAgentIds.length - 1];

  if (outboundNow > job.outboundCountAtSchedule) {
    if (offeredTo) {
      await directus.recordOutcome({
        conversationId: convo.id,
        agentId: offeredTo,
        outcome: 'answered',
        stage: job.stage,
        secondsHeld: Math.round(held / 1000),
      });
    }
    log('routing: agent replied, escalation cancelled', { id: convo.id });
    return;
  }

  /*
   * STILL TYPING? WAIT (owner, 2 Dec 2026). The clock alone decided "no reply":
   * Sultan was offered a chat at 12:40:47, the 60 s ran out at 12:41:47 and it
   * moved to Nada - his reply landed at 12:41:51. The gateway marks an agent
   * who is typing in a chat (typing:start, ~12 s); if that is the agent this
   * step is holding for, give them a little longer instead of moving the chat.
   * Bounded, so a forgotten half-typed box cannot hold a customer for ever.
   */
  if (offeredTo && (job.typingHolds ?? 0) < ROUTING_TYPING_MAX_HOLDS) {
    // Any failure reads as "not typing": the ladder must never stall on Redis.
    const typing = await Promise.resolve()
      .then(() => redis.get(`routing:typing:${convo.id}`))
      .catch(() => null);
    if (typing === offeredTo) {
      await schedule({ ...job, typingHolds: (job.typingHolds ?? 0) + 1 }, ROUTING_TYPING_HOLD_MS);
      log('routing: agent is typing a reply, holding', { id: convo.id, agent: offeredTo });
      return;
    }
  }

  // Reaching here means the timer expired with no reply — a miss for whoever
  // was holding it.
  if (offeredTo) {
    await directus.recordOutcome({
      conversationId: convo.id,
      agentId: offeredTo,
      outcome: 'missed',
      stage: job.stage,
      secondsHeld: Math.round(held / 1000),
    });
  }

  /*
   * A human reassigned it to somebody outside our ladder - respect that and
   * stop. `offeredTo` is the agent this timer was armed for (every timer names
   * one since the re-arm path went, 2026-11-16), so the question is simply:
   * was this chat moved away from whoever the ladder last handed it to?
   */
  if (offeredTo && convo.assigned_agent && convo.assigned_agent !== offeredTo) {
    log('routing: reassigned by a human, standing down', { id: convo.id });
    return;
  }

  if (job.stage === 'escalate') {
    /*
     * Nobody replied for the full 60 seconds. Whoever was holding it is in
     * the skip-list (`attemptedAgentIds`), so the next-idlest online agent
     * gets the 30-second rung. The owner's first refusal lives in `assign`,
     * where a new session in an owned chat is armed for them by name.
     */
    const agent = await nextAgent(redis, job.attemptedAgentIds, eligible);
    if (!agent) {
      /*
       * Nobody new to hand it to, so it stays where it is and the ladder stops.
       *
       * SAY WHICH OF THE TWO THIS IS. The message used to be "everyone tried",
       * which reads identically whether the roster holds twenty agents or one —
       * and when production briefly had a single routable agent, that line was
       * the only evidence, so a correct ladder looked like a broken one to the
       * team testing it (reported 2026-09-10).
       *
       * A roster at or below the number already attempted is a CONFIGURATION
       * problem: no amount of waiting produces another agent. Logged as a
       * warning with the counts, so it is visible without reading the code.
       */
      /*
       * Fewer than two eligible agents is a CONFIGURATION problem: the ladder
       * cannot escalate to anybody, ever, no matter how long it waits.
       *
       * Deliberately NOT `eligible.length <= attempted.length` — with three
       * agents all legitimately tried that comparison is also true, and would
       * mislabel healthy exhaustion as a misconfigured roster. Caught by the
       * test below, which is exactly why it is there.
       */
      const exhausted = eligible.length < 2;
      /*
       * RELEASE IT — do not leave it with the agent who did not answer.
       *
       * This used to log and return, so the chat stayed pinned to that agent
       * for ever. With a single agent online that is the common case, not an
       * edge case: they miss it, the ladder finds nobody else, and the chat sat
       * owned-but-unanswered where no "unassigned" view would ever surface it.
       *
       * Unassigned is strictly better and is what the owner asked for: every
       * agent can see it, INCLUDING the one who was holding it — they have not
       * had it taken away, it has been opened up. Then tell a supervisor,
       * because by definition nobody is watching this state.
       */
      await releaseToPoolAndAlert(
        deps,
        convo,
        exhausted
          ? 'routing: ROSTER TOO SMALL to escalate — released to every agent and alerted a supervisor'
          : 'routing: everyone available has been tried — released to every agent and alerted a supervisor',
        {
          eligibleAgents: eligible.length,
          alreadyOffered: job.attemptedAgentIds.length,
          team: convo.assigned_team,
        },
        eligible,
      );
      return;
    }
    await assignAndNotify(
      deps,
      convo.id,
      agent,
      'A customer has been waiting and the chat was passed to you. Please reply.',
    );
    await schedule(
      {
        conversationId: convo.id,
        stage: 'broadcast',
        attemptedAgentIds: [...job.attemptedAgentIds, agent],
        outboundCountAtSchedule: outboundNow,
      },
      ROUTING_SECOND_WAIT_MS,
    );
    log('routing: escalated', { id: convo.id, agent });
    return;
  }

  /*
   * stage === 'broadcast' — THE LAST RUNG RELEASES IT TO EVERYONE.
   *
   * The rule (owner, 2026-09-12): first agent has 60s, the next-most-free has
   * 30s, and after that the chat is shown to EVERY logged-in agent so whoever
   * is free can take it.
   *
   * This previously handed it to a third named agent instead. That was a
   * deliberate change — the concern was diffusion of responsibility, a chat
   * nobody owns being a chat nobody answers — but it is not the behaviour the
   * owner specified, and it had a worse failure of its own: with four agents
   * the ladder silently never reached the fourth, and a customer waited on one
   * person who had already ignored them twice.
   *
   * Unassigned is VISIBLE, not hidden: the inbox query admits
   * `assigned_agent _null` for every agent, so the pool is the one state the
   * whole team can see and act on.
   */
  /* The miss against whoever was holding it is ALREADY recorded above, for
     both stages — recording it again here would double-count the same agent
     in the routing report.

     ALERT A SUPERVISOR HERE TOO, not only at the escalate dead-end.

     This rung used to release the chat silently. The alert was wired only to
     the escalate branch, which needs a roster too small to escalate — with the
     eight agents production actually has, that branch never runs, so in the
     whole life of the feature not one supervisor alert was ever raised (the
     notifications table held zero rows in BOTH environments, and no
     `releaseToPoolAndAlert` line ever appeared in the worker logs). Meanwhile
     THIS rung fires on every unanswered chat.

     The owner's rule is about the state, not the route that reached it: when a
     chat ends up waiting with nobody owning it, tell a supervisor. Both rungs
     land in that state, so both announce it. */
  await releaseToPoolAndAlert(
    deps,
    convo,
    'routing: released to every agent — whoever is free can take it, and a supervisor was alerted',
    {
      eligibleAgents: eligible.length,
      alreadyOffered: job.attemptedAgentIds.length,
      team: convo.assigned_team,
    },
    eligible,
  );
}
