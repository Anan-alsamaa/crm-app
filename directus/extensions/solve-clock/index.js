/**
 * Directus hook: solve-clock (owner, 2026-12-14).
 *
 * "If the agent is assigned a chat while logged out already, then the solve
 * time starts from when they log in, as they actually get to know a chat is
 * assigned to them after the login."
 *
 * Case that prompted it: a chat was assigned to Nada at 18:59 on a Thursday,
 * two hours after she had logged out. She next logged in on Monday at 09:21 and
 * solved it at 09:49, but the report charged her ~67 working hours.
 *
 * Two moments:
 *  1. ASSIGNMENT - a PATCH that really changes `assigned_agent` clears any
 *     earlier stamp, and marks the chat `assignee_awaiting_login` when the new
 *     assignee has no live Directus session (logged out, or never logged in).
 *  2. LOGIN - on a successful login, every unsolved chat of that agent still
 *     awaiting it gets `solve_clock_from = now`.
 *
 * The reports start the agent's solve time at `solve_clock_from` when it is
 * later than the customer's first message (see timeToSolveSec). The customer's
 * own wait and the first-response SLA are untouched.
 *
 * Direct database writes, not ItemsService: these are bookkeeping columns and
 * must not trigger this hook, notify-on-change, or a revision row again.
 */

/** Live session = an unexpired refresh token row. Logout deletes the row. */
export async function hasLiveSession(database, userId, now = new Date()) {
  const row = await database('directus_sessions')
    .where('user', userId)
    .andWhere('expires', '>', now)
    .first('token');
  return Boolean(row);
}

/** The ids whose stored assignee differs from `agent` (a re-save is not an assignment). */
export async function changedAssignee(database, ids, agent) {
  const rows = await database('conversations').whereIn('id', ids).select('id', 'assigned_agent');
  return rows.filter((r) => (r.assigned_agent ?? null) !== (agent ?? null)).map((r) => r.id);
}

export async function onAssign(database, ids, agent, now = new Date()) {
  const changed = await changedAssignee(database, ids, agent);
  if (changed.length === 0) return { changed, awaiting: false };
  const awaiting = agent ? !(await hasLiveSession(database, agent, now)) : false;
  await database('conversations')
    .whereIn('id', changed)
    .update({ assignee_awaiting_login: awaiting, solve_clock_from: null });
  return { changed, awaiting };
}

export async function onLogin(database, userId, now = new Date()) {
  return database('conversations')
    .where({ assigned_agent: userId, assignee_awaiting_login: true })
    .whereNull('solved_at')
    .update({ assignee_awaiting_login: false, solve_clock_from: now });
}

export default ({ filter, action }, { database, logger }) => {
  /* A FILTER, so the stored assignee is read BEFORE the update lands: only a
     real change of assignee resets the clock. Never blocks the save. */
  filter('conversations.items.update', async (payload, meta) => {
    try {
      if (payload && typeof payload === 'object' && 'assigned_agent' in payload) {
        const ids = Array.isArray(meta?.keys) ? meta.keys : [];
        if (ids.length) await onAssign(database, ids, payload.assigned_agent ?? null);
      }
    } catch (err) {
      logger.warn(`[solve-clock] assignment stamp skipped: ${err?.message ?? err}`);
    }
    return payload;
  });

  action('auth.login', async (meta) => {
    try {
      if (meta?.status && meta.status !== 'success') return;
      if (!meta?.user) return;
      await onLogin(database, meta.user);
    } catch (err) {
      logger.warn(`[solve-clock] login stamp skipped: ${err?.message ?? err}`);
    }
  });
};
