import { describe, expect, it } from 'vitest';
// @ts-expect-error - a plain-JS Directus hook, no types
import hook, {
  applyDefaultVendor,
} from '../../../directus/extensions/store-default-vendor/index.js';

/**
 * Owner, 2026-12-14: a store, brand or notification rule saved without a
 * vendor gets Yiji by default.
 *
 * 15 Dec 2026: it must run AFTER the save. As a create filter it added
 * `vendor` to the payload before Directus checked field permissions, so a
 * WeCare Supervisor (no write access to `vendor`) could not save any store.
 */
type Row = Record<string, unknown>;

/** The knex chains the hook uses: vendors lookup, and the guarded update. */
function fakeDb(vendors: Row[], rows: Row[] = []) {
  const db = (table: string) => {
    if (table === 'vendors') {
      let list = vendors;
      const q = {
        where(fn: (b: unknown) => void) {
          const preds: Array<(r: Row) => boolean> = [];
          const b = {
            where: (c: string, v: unknown) => (preds.push((r) => r[c] === v), b),
            orWhereNull: (c: string) => (preds.push((r) => r[c] == null), b),
          };
          fn(b);
          list = list.filter((r) => preds.some((p) => p(r)));
          return q;
        },
        orderBy() {
          list = [...list].sort((a, b) => String(a.id).localeCompare(String(b.id)));
          return q;
        },
        async first() {
          return list[0];
        },
      };
      return q;
    }
    let target = rows.filter((r) => r.table === table);
    const q = {
      where(c: string, v: unknown) {
        target = target.filter((r) => r[c] === v);
        return q;
      },
      whereNull(c: string) {
        target = target.filter((r) => r[c] == null);
        return q;
      },
      async update(patch: Row) {
        target.forEach((r) => Object.assign(r, patch));
        return target.length;
      },
    };
    return q;
  };
  return db;
}

const VENDORS: Row[] = [
  { id: 'v-mock', platform: 'mock' },
  { id: 'v-yiji2', platform: 'yiji2' },
  { id: 'v-yiji', platform: 'yiji' },
];

describe('store-default-vendor hook', () => {
  it('a store saved without a vendor gets the Yiji vendor, written after the save', async () => {
    const store = { table: 'stores', id: 's1', vendor: null };
    expect(
      await applyDefaultVendor(
        'stores',
        { name: 'Faisaliyah Taif' },
        's1',
        fakeDb(VENDORS, [store]),
      ),
    ).toBe(true);
    expect(store.vendor).toBe('v-yiji');
  });

  it('never picks Yiji v2 or a mock vendor; a NULL platform reads as yiji', async () => {
    const store = { table: 'stores', id: 's1', vendor: null };
    const db = fakeDb(
      [
        { id: 'a-mock', platform: 'mock' },
        { id: 'b-legacy', platform: null },
      ],
      [store],
    );
    await applyDefaultVendor('stores', {}, 's1', db);
    expect(store.vendor).toBe('b-legacy');
  });

  it('a chosen vendor is kept', async () => {
    const store = { table: 'stores', id: 's1', vendor: 'v-two' };
    expect(
      await applyDefaultVendor('stores', { vendor: 'v-two' }, 's1', fakeDb(VENDORS, [store])),
    ).toBe(false);
    expect(store.vendor).toBe('v-two');
  });

  it('never overwrites a vendor that is already on the row', async () => {
    const store = { table: 'stores', id: 's1', vendor: 'v-two' };
    await applyDefaultVendor('stores', {}, 's1', fakeDb(VENDORS, [store]));
    expect(store.vendor).toBe('v-two');
  });

  it('no Yiji vendor at all: nothing is written', async () => {
    const store = { table: 'stores', id: 's1', vendor: null };
    await applyDefaultVendor('stores', {}, 's1', fakeDb([{ id: 'm', platform: 'mock' }], [store]));
    expect(store.vendor).toBeNull();
  });

  it('is an ACTION (after the save), never a filter, and a failure never throws', async () => {
    const actions: Record<string, (m: unknown) => Promise<unknown>> = {};
    const filters: string[] = [];
    hook(
      {
        action: (e: string, f: never) => (actions[e] = f),
        filter: (e: string) => filters.push(e),
      },
      {
        database: () => {
          throw new Error('db down');
        },
        logger: { warn: () => {} },
      },
    );
    expect(filters).toEqual([]);
    await expect(
      actions['stores.items.create']!({ payload: { name: 'x' }, key: 's1' }),
    ).resolves.toBeUndefined();
    expect(Object.keys(actions).sort()).toEqual([
      'brands.items.create',
      'store_notify_rules.items.create',
      'stores.items.create',
    ]);
  });
});
