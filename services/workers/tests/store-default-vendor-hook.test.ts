import { describe, expect, it } from 'vitest';
// @ts-expect-error - a plain-JS Directus hook, no types
import hook, {
  withDefaultVendor,
} from '../../../directus/extensions/store-default-vendor/index.js';

/**
 * Owner, 2026-12-14: only the Administrator chooses a store's vendor; every
 * other new store gets Yiji by default (two prod stores had landed with none).
 */
type Row = Record<string, unknown>;

/** Just the knex chain the hook uses: where(fn) -> orderBy -> first. */
function fakeDb(vendors: Row[]) {
  return () => {
    let rows = vendors;
    const q = {
      where(fn: (b: { where: (c: string, v: unknown) => unknown }) => void) {
        const preds: Array<(r: Row) => boolean> = [];
        const b = {
          where: (c: string, v: unknown) => (preds.push((r) => r[c] === v), b),
          orWhereNull: (c: string) => (preds.push((r) => r[c] == null), b),
        };
        fn(b as never);
        rows = rows.filter((r) => preds.some((p) => p(r)));
        return q;
      },
      orderBy() {
        rows = [...rows].sort((a, b) => String(a.id).localeCompare(String(b.id)));
        return q;
      },
      async first() {
        return rows[0];
      },
    };
    return q;
  };
}

const VENDORS: Row[] = [
  { id: 'v-mock', platform: 'mock' },
  { id: 'v-yiji2', platform: 'yiji2' },
  { id: 'v-yiji', platform: 'yiji' },
];

describe('store-default-vendor hook', () => {
  it('a store created without a vendor gets the Yiji vendor', async () => {
    expect(await withDefaultVendor({ name: 'Faisaliyah Taif' }, fakeDb(VENDORS))).toEqual({
      name: 'Faisaliyah Taif',
      vendor: 'v-yiji',
    });
  });

  it('never picks Yiji v2 or a mock vendor; a NULL platform reads as yiji', async () => {
    const db = fakeDb([
      { id: 'a-mock', platform: 'mock' },
      { id: 'b-legacy', platform: null },
    ]);
    expect((await withDefaultVendor({ name: 'x' }, db)).vendor).toBe('b-legacy');
  });

  it("the Administrator's chosen vendor is kept", async () => {
    expect((await withDefaultVendor({ vendor: 'v-two' }, fakeDb(VENDORS))).vendor).toBe('v-two');
  });

  it('no Yiji vendor at all: the payload passes unchanged', async () => {
    const p = { name: 'x' };
    expect(await withDefaultVendor(p, fakeDb([{ id: 'm', platform: 'mock' }]))).toBe(p);
  });

  it('registers on store create and never blocks the save', async () => {
    const reg: Record<string, (p: unknown) => Promise<unknown>> = {};
    hook(
      { filter: (e: string, f: never) => (reg[e] = f) },
      {
        database: () => {
          throw new Error('db down');
        },
        logger: { warn: () => {} },
      },
    );
    const p = { name: 'x' };
    expect(await reg['stores.items.create']!(p)).toBe(p);
    // Brands and branch-notification rules get the same default.
    expect(Object.keys(reg).sort()).toEqual([
      'brands.items.create',
      'store_notify_rules.items.create',
      'stores.items.create',
    ]);
  });
});
