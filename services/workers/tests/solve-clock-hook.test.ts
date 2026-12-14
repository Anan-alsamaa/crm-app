import { describe, expect, it } from 'vitest';
// @ts-expect-error - a plain-JS Directus hook, no types
import hook, { onAssign, onLogin } from '../../../directus/extensions/solve-clock/index.js';

/**
 * Owner, 2026-12-14: a chat assigned to a LOGGED-OUT agent starts that agent's
 * solve time at their next login. The hook marks the chat on assignment and
 * stamps it on login; the reports read the stamp.
 */
type Row = Record<string, unknown>;

/** Just the knex chains the hook uses, over in-memory tables. */
function fakeDb(tables: Record<string, Row[]>) {
  return (name: string) => {
    let rows = tables[name]!;
    const q = {
      where(a: string | Row, b?: unknown) {
        rows =
          typeof a === 'string'
            ? rows.filter((r) => r[a] === b)
            : rows.filter((r) => Object.entries(a).every(([k, v]) => r[k] === v));
        return q;
      },
      andWhere(col: string, op: string, val: Date) {
        if (op === '>') rows = rows.filter((r) => (r[col] as Date) > val);
        return q;
      },
      whereIn(col: string, vals: unknown[]) {
        rows = rows.filter((r) => vals.includes(r[col]));
        return q;
      },
      whereNull(col: string) {
        rows = rows.filter((r) => r[col] == null);
        return q;
      },
      async first() {
        return rows[0];
      },
      async select() {
        return rows;
      },
      async update(patch: Row) {
        rows.forEach((r) => Object.assign(r, patch));
        return rows.length;
      },
    };
    return q;
  };
}

const NOW = new Date('2026-12-10T15:59:37Z');
const LATER = new Date('2026-12-14T06:21:43Z');

function world(sessions: Row[] = []) {
  return {
    directus_sessions: sessions,
    conversations: [
      {
        id: 'c1',
        assigned_agent: null,
        solved_at: null,
        assignee_awaiting_login: false,
        solve_clock_from: null,
      },
    ] as Row[],
  };
}

describe('solve-clock hook', () => {
  it('assigned while logged out -> stamped at the next login', async () => {
    const t = world();
    const db = fakeDb(t);
    expect((await onAssign(db, ['c1'], 'nada', NOW)).awaiting).toBe(true);
    expect(t.conversations[0]!.assignee_awaiting_login).toBe(true);
    t.conversations[0]!.assigned_agent = 'nada'; // the PATCH itself lands
    expect(await onLogin(db, 'nada', LATER)).toBe(1);
    expect(t.conversations[0]).toMatchObject({
      assignee_awaiting_login: false,
      solve_clock_from: LATER,
    });
  });

  it('assigned while logged in -> no stamp, solve time unchanged', async () => {
    const t = world([{ token: 'x', user: 'nada', expires: new Date('2026-12-17T00:00:00Z') }]);
    const db = fakeDb(t);
    expect((await onAssign(db, ['c1'], 'nada', NOW)).awaiting).toBe(false);
    await onLogin(db, 'nada', LATER);
    expect(t.conversations[0]!.solve_clock_from).toBeNull();
  });

  it('an expired session counts as logged out', async () => {
    const t = world([{ token: 'x', user: 'nada', expires: new Date('2026-12-01T00:00:00Z') }]);
    expect((await onAssign(fakeDb(t), ['c1'], 'nada', NOW)).awaiting).toBe(true);
  });

  it('re-saving the same assignee is not an assignment: an earlier stamp stays', async () => {
    const t = world();
    t.conversations[0]!.assigned_agent = 'nada';
    t.conversations[0]!.solve_clock_from = LATER;
    expect((await onAssign(fakeDb(t), ['c1'], 'nada', NOW)).changed).toEqual([]);
    expect(t.conversations[0]!.solve_clock_from).toBe(LATER);
  });

  it('reassigning to someone online clears the previous stamp', async () => {
    const t = world([{ token: 'y', user: 'sultan', expires: new Date('2026-12-17T00:00:00Z') }]);
    Object.assign(t.conversations[0]!, { assigned_agent: 'nada', solve_clock_from: LATER });
    await onAssign(fakeDb(t), ['c1'], 'sultan', NOW);
    expect(t.conversations[0]).toMatchObject({
      assignee_awaiting_login: false,
      solve_clock_from: null,
    });
  });

  it('a chat already solved is not stamped at login', async () => {
    const t = world();
    const db = fakeDb(t);
    await onAssign(db, ['c1'], 'nada', NOW);
    t.conversations[0]!.assigned_agent = 'nada';
    t.conversations[0]!.solved_at = '2026-12-12T10:00:00Z';
    expect(await onLogin(db, 'nada', LATER)).toBe(0);
  });

  it('registers the update filter and the login action, and never blocks a save', async () => {
    const reg: Record<string, (...a: unknown[]) => unknown> = {};
    hook(
      {
        filter: (e: string, f: never) => (reg[e] = f),
        action: (e: string, f: never) => (reg[e] = f),
      },
      {
        database: () => {
          throw new Error('db down');
        },
        logger: { warn: () => {} },
      },
    );
    const payload = { assigned_agent: 'nada' };
    expect(await reg['conversations.items.update']!(payload, { keys: ['c1'] })).toBe(payload);
    await expect(reg['auth.login']!({ user: 'nada', status: 'success' })).resolves.toBeUndefined();
  });
});
