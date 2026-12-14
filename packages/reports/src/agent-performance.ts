/**
 * Agent performance, measured on CHATS.
 *
 * Two numbers the operations team asked for, both about the conversation and
 * neither about the ticket:
 *
 *   first response  the agent's first reply, measured from the customer's
 *                   first message — not from when the chat row was created,
 *                   which is the same instant only for chats the customer
 *                   opened by speaking first.
 *   time to solve   from the customer's first message to the moment the chat
 *                   was marked solved.
 *
 * Two rules run through everything here:
 *
 * 1. A chat with no agent reply has NO first-response time. It is counted and
 *    reported separately, never as a zero and never silently dropped: averaging
 *    it away as 0 would make the worst cases improve the number, and dropping
 *    it would hide them completely.
 * 2. Every average carries the count it came from. An average over three chats
 *    and one over three hundred must not look identical on a dashboard.
 */

import { businessSecondsBetween, type SlaBusinessHours } from '@yiji/shared-types';

/** One chat, reduced to the timestamps these measures need. */
export interface ChatTiming {
  conversationId: string;
  /** Directus id of the agent the chat is assigned to, or null. */
  agentId: string | null;
  /** Display name for that agent, resolved by the caller. */
  agentName: string;
  /** ISO time of the customer's first message. Null if they never wrote. */
  firstCustomerAt: string | null;
  /** ISO time of the agent's first reply. Null if nobody answered. */
  firstAgentAt: string | null;
  /** ISO time the chat was marked solved. Null while it is still open. */
  solvedAt: string | null;
  /**
   * Solve time starts no earlier than this (owner, 2026-12-14). Set when the
   * chat was assigned to an agent who was LOGGED OUT: they only learn of it
   * when they log in, so their clock starts at that login. Absent/null = the
   * customer's first message, as always.
   */
  solveClockFrom?: string | null;
  /**
   * True when the auto-assignment ladder passed this chat on before anybody
   * answered it. Absent is treated as false.
   *
   * NO LONGER REMOVES THE CHAT FROM THE TIMINGS. It used to, and on production
   * that emptied the metric entirely — every chat is broadcast or escalated, so
   * `passedOn` was true for ALL 46 of 46 conversations and the first-response
   * average was always `null` (owner-reported, 2026-09-30, as two blank
   * columns). The fairness it protected is now delivered by `firstAgentBy`
   * instead: the response is credited to the agent who actually SENT it, so
   * nobody carries a wait they did not cause AND nothing is dropped. Still
   * reported, because "how much of the queue gets chased" is worth seeing.
   */
  passedOn?: boolean;
  /**
   * The agent who sent the first reply, when known.
   *
   * The chat may no longer belong to them — the ladder moves chats, so
   * `agentId` is who holds it now. The timings are grouped by THIS field when it
   * is present, and fall back to `agentId` when it is not.
   */
  firstAgentBy?: string | null;
  /** The agent who picked it up AFTER it had been passed on, if any. */
  takenBy?: string | null;
  /**
   * WHO OPENED THE CHAT (owner, 2026-10-07). `'agent'` is an outreach the
   * customer may answer late or never, so its timings are read differently —
   * see `awaitingCustomer` and `agentInitiatedSummary`. Absent = customer.
   */
  initiatedBy?: 'agent' | 'customer' | null;
  /** For an agent-started chat: when the agent's first message went out. */
  firstOutreachAt?: string | null;
  /**
   * WORKING HOURS the agent-side durations count in (owner, 2026-10-08) — the
   * chat SLA policy's `business_hours`, so a report reads a chat the way the
   * SLA engine does: a customer who wrote at 05:35 and was answered at 08:52,
   * before the 09:00 shift, waited 0 working minutes, not 3h17m.
   *
   * Absent or null = round the clock, the behaviour before this existed. Every
   * function below also takes an optional `hours` argument that, when given,
   * overrides this for the whole population.
   */
  businessHours?: SlaBusinessHours | null;
}

/**
 * The population with `hours` stamped on every chat — or untouched when the
 * caller passed none, so each chat keeps whatever it already carries.
 */
export function withBusinessHours<T extends ChatTiming>(
  chats: readonly T[],
  hours: SlaBusinessHours | null | undefined,
): readonly T[] {
  return hours === undefined ? chats : chats.map((c) => ({ ...c, businessHours: hours }));
}

export interface AgentPerformanceRow {
  agentId: string | null;
  agentName: string;
  /** Chats in range assigned to this agent. */
  chats: number;
  /** Chats where an agent replied at all. */
  answered: number;
  /**
   * Chats with no agent reply AT ALL — passed on or not. Reported, never
   * averaged in. Whether a customer has been answered is a fact rather than a
   * judgement about speed, so unlike the timings it is not scoped to `ownChats`.
   */
  unanswered: number;
  /**
   * Chats this agent was given cleanly and nobody had to chase — the ONLY
   * population the first-response figures below describe.
   *
   * A chat the ladder passed on carries the seconds the previous agents spent
   * not answering it, because first response is measured from the customer's
   * message and the customer does not care how many people it went through.
   * Charging that to whoever happened to be third measures the ladder rather
   * than the agent, so those chats are counted under `commonChats` instead.
   */
  ownChats: number;
  /**
   * Chats this agent picked up after somebody else had let them go.
   *
   * The number worth competing over: it is invisible in a response-time
   * average, and it rewards exactly the behaviour a shared queue needs.
   */
  commonChats: number;
  /** Chats marked solved in range. */
  solved: number;
  /** Mean seconds to first reply, over `answered` chats. Null when none. */
  avgFirstResponseSec: number | null;
  /** Median, which a single very old chat cannot drag. Null when none. */
  medianFirstResponseSec: number | null;
  /** Mean seconds from first message to solved, over `solved`. Null when none. */
  avgTimeToSolveSec: number | null;
  medianTimeToSolveSec: number | null;
}

/**
 * Seconds from `from` to `to`, counting only working hours when `hours` is
 * given (null = round the clock).
 *
 * A negative duration means the timestamps disagree about order — a clock skew
 * or a repaired row. Reporting it as a fast reply would be a lie in the
 * flattering direction, so it is discarded (null) rather than clamped to zero.
 */
const secondsBetween = (
  from: string,
  to: string,
  hours: SlaBusinessHours | null | undefined = null,
): number | null => businessSecondsBetween(from, to, hours);

const mean = (xs: number[]): number | null =>
  xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

/**
 * AN AGENT-STARTED CHAT THE CUSTOMER HAS NOT ANSWERED (owner, 2026-10-07).
 *
 * The agent did their part; there is nothing to respond to yet. Counting it as
 * "No reply yet" / unanswered — what every report did — blamed the agent for
 * the customer's silence and reported a chat closed the same day as "Still
 * open". Such chats leave the response-time and answered-in-time populations
 * and are reported in their own figures instead.
 */
export function awaitingCustomer(c: ChatTiming): boolean {
  return c.initiatedBy === 'agent' && !c.firstCustomerAt;
}

/**
 * First response for one chat, or null when it cannot be measured.
 *
 * In WORKING seconds when the chat (or the `hours` argument) carries working
 * hours — see `ChatTiming.businessHours`.
 */
export function firstResponseSec(
  c: ChatTiming,
  hours: SlaBusinessHours | null | undefined = c.businessHours,
): number | null {
  if (!c.firstCustomerAt || !c.firstAgentAt) return null;
  return positiveOrNull(secondsBetween(c.firstCustomerAt, c.firstAgentAt, hours));
}

/**
 * A duration, or null when the clock ran backwards.
 *
 * Real data has chats marked solved BEFORE the customer's first message — a
 * reopened chat, a bad import, a clock skew. One of them is worth about minus
 * twenty-five days, and a mean is happy to swallow that: the daily average
 * drops below zero and the trend line leaves the chart, which reads as a
 * rendering fault rather than as a bad row. A negative elapsed time is not a
 * slow measurement, it is no measurement.
 */
function positiveOrNull(sec: number | null): number | null {
  return sec == null || sec < 0 ? null : sec;
}

/**
 * Time to solve for one chat, or null when it is unsolved or unmeasurable.
 * Working seconds when working hours are known, like `firstResponseSec`.
 */
export function timeToSolveSec(
  c: ChatTiming,
  hours: SlaBusinessHours | null | undefined = c.businessHours,
): number | null {
  if (!c.firstCustomerAt || !c.solvedAt) return null;
  const from =
    c.solveClockFrom && Date.parse(c.solveClockFrom) > Date.parse(c.firstCustomerAt)
      ? c.solveClockFrom
      : c.firstCustomerAt;
  return positiveOrNull(secondsBetween(from, c.solvedAt, hours));
}

/**
 * Whether a chat met the promise, given a first-response target in seconds.
 *
 * A chat NOBODY answered has missed — that is the whole point of tracking it.
 * Returning "unknown" for those would let the worst cases sit outside both
 * populations and quietly improve the met-rate.
 */
export function metFirstResponse(
  c: ChatTiming,
  targetSec: number,
  hours: SlaBusinessHours | null | undefined = c.businessHours,
): boolean {
  const sec = firstResponseSec(c, hours);
  if (sec === null) return false;
  return sec <= targetSec;
}

/**
 * WHO A CHAT'S FIRST RESPONSE BELONGS TO, best evidence first.
 *
 * 1. `firstAgentBy` — the agent who actually sent the message. Read from
 *    `messages.sender_user`, so it is a fact rather than an inference.
 * 2. `takenBy` — who picked the chat up after it had been passed on, from the
 *    routing history. Right when the caller reads routing events but not
 *    `sender_user`.
 * 3. `agentId` — the assignee. The old behaviour, kept so a caller that supplies
 *    neither of the above is unchanged.
 *
 * The order matters: crediting a passed-on chat to its assignee charges them for
 * the seconds earlier agents spent not answering, which is the unfairness the
 * previous `passedOn` exclusion existed to prevent. This keeps that protection
 * without discarding the measurement — and discarding it is what emptied the
 * metric on production, where every chat is passed on.
 */
function responder(c: ChatTiming): string {
  return c.firstAgentBy ?? c.takenBy ?? c.agentId ?? '';
}

/**
 * Group chats by agent and reduce each group to one row.
 *
 * `hours` (optional): working hours every duration counts in, overriding what
 * each chat carries. Omitted = each chat's own `businessHours` (none = wall clock).
 */
export function agentPerformance(
  population: readonly ChatTiming[],
  hours?: SlaBusinessHours | null,
  /** Agent id -> display name, for agents who replied but hold no chat. */
  names?: ReadonlyMap<string, string>,
): AgentPerformanceRow[] {
  const chats = withBusinessHours(population, hours);
  const groups = new Map<string, ChatTiming[]>();
  for (const c of chats) {
    // Unassigned chats are their own row rather than being dropped: work nobody
    // picked up is exactly what a supervisor is looking for.
    const key = c.agentId ?? '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(c);
  }
  /*
   * AN AGENT WHO ANSWERED BUT HOLDS NOTHING STILL GETS A ROW.
   *
   * The ladder can hand a chat on after somebody replied to it, so an agent may
   * have real response times and no chat assigned to them in range. Grouping by
   * assignee alone would compute their average and then have nowhere to put it —
   * the work would simply not appear.
   */
  for (const c of chats) {
    const by = responder(c);
    if (by && !groups.has(by) && firstResponseSec(c) !== null) groups.set(by, []);
  }

  /*
   * THE RESPONSES EACH AGENT ACTUALLY MADE, indexed by the agent who SENT them.
   *
   * Built across ALL chats rather than inside each group, because the replier is
   * often not the assignee — the ladder moves chats — and a reply looked up only
   * within its own assignee's group would be filtered out of that group and
   * counted in nobody's. That is the "renders as a plausible zero" shape this
   * very report already suffered from once.
   *
   * WHY NOT THE OLD RULE. Timings used to be measured over chats the ladder had
   * NOT passed on. On production every chat is broadcast or escalated, so that
   * population was always empty and both first-response columns rendered blank
   * (owner-reported, 2026-09-30). Crediting the actual sender keeps the fairness
   * that rule was protecting — nobody carries a wait they did not cause — while
   * throwing no measurement away.
   */
  const responsesBy = new Map<string, number[]>();
  for (const c of chats) {
    const sec = firstResponseSec(c);
    if (sec === null) continue;
    const list = responsesBy.get(responder(c));
    if (list) list.push(sec);
    else responsesBy.set(responder(c), [sec]);
  }

  const rows: AgentPerformanceRow[] = [];
  for (const [key, group] of groups) {
    const agentId = key === '' ? null : key;
    const own = group.filter((c) => responder(c) === key);
    const responses = responsesBy.get(key) ?? [];
    const solves = group.map((c) => timeToSolveSec(c)).filter((n): n is number => n !== null);
    rows.push({
      agentId,
      /* Never blank: a row whose agent has no name is unreadable, and the
         caller cannot always resolve one (an account with no name set, a
         /users read that failed, a chat assigned to a filtered-out account).

         `group` CAN BE EMPTY — an agent who answered a chat that was then handed
         on holds nothing in range — so the name is taken from whichever chat
         they replied to, and `group[0]` is never indexed blind. */
      agentName:
        group[0]?.agentName?.trim() ||
        /* NEVER the name on a chat they only REPLIED to: `agentName` there is
           the chat's ASSIGNEE, so the replier's row was labelled with somebody
           else's name - two "Sultan" rows, one of them another agent
           (owner-reported, 2026-10-26). */
        names?.get(key)?.trim() ||
        chats.find((c) => c.agentId === key)?.agentName?.trim() ||
        group[0]?.agentId ||
        key ||
        'Unassigned',
      chats: group.length,
      answered: responses.length,
      // Every chat with no reply, passed on or not — see the note in
      // performanceSummary. Only the timings below are scoped to `own`.
      // An agent-started chat the customer never answered is not unanswered.
      unanswered: group.filter((c) => firstResponseSec(c) === null && !awaitingCustomer(c)).length,
      ownChats: own.length,
      // Credited from the routing history, not from who currently holds the
      // chat: the ladder may hand it on again afterwards. And to whoever SENT
      // the reply when that is known (2026-10-15): the ladder writes `answered`
      // against the agent it had offered the chat to, even when a colleague
      // answered it from the shared queue — on 14-15 Oct that credited Faisal,
      // Nada and "Agent" with chats Shatha answered and they never wrote in.
      commonChats: agentId
        ? chats.filter((c) => !!c.takenBy && (c.firstAgentBy ?? c.takenBy) === agentId).length
        : 0,
      solved: group.filter((c) => !!c.solvedAt).length,
      avgFirstResponseSec: mean(responses),
      medianFirstResponseSec: median(responses),
      avgTimeToSolveSec: mean(solves),
      medianTimeToSolveSec: median(solves),
    });
  }
  // Busiest first: a supervisor reads this to find where the load is.
  return rows.sort((a, b) => b.chats - a.chats || a.agentName.localeCompare(b.agentName));
}

/** Split chats into the two populations the report shows side by side. */
export function splitBySla(
  chats: readonly ChatTiming[],
  targetSec: number,
  hours?: SlaBusinessHours | null,
): { met: ChatTiming[]; missed: ChatTiming[] } {
  const met: ChatTiming[] = [];
  const missed: ChatTiming[] = [];
  for (const c of chats) {
    // Nothing to answer yet: neither in time nor late.
    if (awaitingCustomer(c)) continue;
    (metFirstResponse(c, targetSec, hours === undefined ? c.businessHours : hours)
      ? met
      : missed
    ).push(c);
  }
  return { met, missed };
}

export interface AgentInitiatedSummary {
  /** Chats an agent started. */
  started: number;
  /** ...that the customer answered. */
  customerReplied: number;
  /** Percentage answered by the customer. Null when none were started. */
  replyRatePct: number | null;
  /** Median seconds from the agent's first message to the customer's reply. */
  medianCustomerReplySec: number | null;
  /** Closed without the customer ever writing back. */
  closedWithoutReply: number;
  /**
   * Median seconds from the customer's reply to solved — the handling time,
   * which a customer who answers a day later cannot stretch.
   */
  medianHandlingSec: number | null;
}

/**
 * THE KPI FOR AGENT-STARTED CHATS (owner, 2026-10-07): "first response time
 * wouldn't be very practical to measure such chats; time to solve would still
 * make sense, but not fully, as the customer might reply after a long time."
 *
 * So for these chats: did the customer answer (rate), how fast did they, and —
 * once they did — how long the agent took to close it. First response for an
 * agent-started chat is the agent's reply AFTER the customer's reply, which
 * `firstResponseSec` already measures.
 */
export function agentInitiatedSummary(
  population: readonly ChatTiming[],
  hours?: SlaBusinessHours | null,
): AgentInitiatedSummary {
  const chats = withBusinessHours(population, hours);
  const started = chats.filter((c) => c.initiatedBy === 'agent');
  const replied = started.filter((c) => !!c.firstCustomerAt);
  const replyTimes = replied
    .map((c) =>
      c.firstOutreachAt
        ? positiveOrNull(secondsBetween(c.firstOutreachAt, c.firstCustomerAt!))
        : null,
    )
    .filter((n): n is number => n !== null);
  const handling = replied.map((c) => timeToSolveSec(c)).filter((n): n is number => n !== null);
  return {
    started: started.length,
    customerReplied: replied.length,
    replyRatePct: started.length ? Math.round((replied.length / started.length) * 100) : null,
    medianCustomerReplySec: median(replyTimes),
    closedWithoutReply: started.filter((c) => !c.firstCustomerAt && !!c.solvedAt).length,
    medianHandlingSec: median(handling),
  };
}

/** `92` -> "1m 32s". Null renders as a dash by the caller, never as "0s". */
export function formatDuration(sec: number | null): string | null {
  if (sec === null) return null;
  const s = Math.round(sec);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
