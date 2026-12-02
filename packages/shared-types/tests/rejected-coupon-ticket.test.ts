import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * A REJECTED COUPON LEAVES THE TICKET NOT COMPENSATED (owner, 2 Dec 2026:
 * Compensation said 264, Ticket breakdown 267). 12 November tickets still said
 * "Compensated" after their only coupon request was rejected. Loads the real
 * app-roles-sync extension with a fake database and a fake ItemsService.
 */
type Action = (meta: unknown) => Promise<void>;
const actions = new Map<string, Action>();

let coupons: Array<{ id: string; ticket: string; status: string; removed_at: string | null }> = [];
let tickets: Record<string, string> = {};
const updates: Array<[string, Record<string, unknown>]> = [];

function fakeDatabase(table: string) {
  const where: Record<string, unknown> = {};
  let ids: string[] | null = null;
  let notRejected = false;
  let notRemoved = false;
  const rows = () =>
    coupons.filter(
      (c) =>
        (!ids || ids.includes(c.id)) &&
        (where.ticket === undefined || c.ticket === where.ticket) &&
        (!notRejected || c.status !== 'rejected') &&
        (!notRemoved || c.removed_at === null),
    );
  let counting = false;
  const q = {
    whereIn(_c: string, v: string[]) {
      ids = v;
      return q;
    },
    where(w: Record<string, unknown>) {
      Object.assign(where, w);
      return q;
    },
    whereNot() {
      notRejected = true;
      return q;
    },
    whereNull() {
      notRemoved = true;
      return q;
    },
    count() {
      counting = true;
      return q;
    },
    async select() {
      return rows();
    },
    async first() {
      if (table === 'tickets') return { compensation: tickets[where.id as string] ?? null };
      return counting ? { n: String(rows().length) } : rows()[0];
    },
  };
  return q;
}

beforeAll(async () => {
  const path = fileURLToPath(
    new URL('../../../directus/extensions/app-roles-sync/index.js', import.meta.url),
  );
  const mod = (await import(pathToFileURL(path).href)) as {
    default: (hooks: unknown, ctx: unknown) => void;
  };
  mod.default(
    { filter: () => {}, action: (event: string, fn: Action) => actions.set(event, fn) },
    {
      services: {
        RolesService: class {},
        PoliciesService: class {},
        PermissionsService: class {},
        ItemsService: class {
          async updateOne(id: string, data: Record<string, unknown>) {
            updates.push([id, data]);
          }
        },
      },
      database: fakeDatabase,
      getSchema: async () => ({}),
      logger: { info: () => {}, warn: () => {} },
    },
  );
});

beforeEach(() => {
  updates.length = 0;
  tickets = { t1: 'Compensated', t2: 'Compensated' };
  coupons = [
    { id: 'c1', ticket: 't1', status: 'rejected', removed_at: null },
    { id: 'c2', ticket: 't2', status: 'rejected', removed_at: null },
    { id: 'c3', ticket: 't2', status: 'assigned', removed_at: null },
  ];
});

const reject = (keys: string[]) =>
  actions.get('coupon_approvals.items.update')!({ keys, payload: { status: 'rejected' } });

describe('rejecting a coupon request', () => {
  it('sets the ticket to Not Compensated when no live coupon is left', async () => {
    await reject(['c1']);
    expect(updates).toEqual([['t1', { compensation: 'Not Compensated' }]]);
  });

  it('leaves a ticket that still has another live coupon', async () => {
    await reject(['c2']);
    expect(updates).toEqual([]);
  });

  it('a removed coupon is not live', async () => {
    coupons[2]!.removed_at = '2026-11-20T10:00:00Z';
    await reject(['c2']);
    expect(updates).toEqual([['t2', { compensation: 'Not Compensated' }]]);
  });

  it('never touches anything on an approval', async () => {
    await actions.get('coupon_approvals.items.update')!({
      keys: ['c3'],
      payload: { status: 'approved' },
    });
    expect(updates).toEqual([]);
  });
});
