import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * A BRAND OR BRANCH IN USE IS NEVER DELETED (owner, 29 Nov 2026).
 *
 * On 28 Sep the brands (and 141 branches) were deleted and re-created with new
 * ids; every Area Manager role still named the old brand ids and silently saw
 * no tickets for two months (Fahd, Poshak). These tests load the real
 * app-roles-sync extension with a fake database and call its delete guards.
 */

type Hook = (payload: unknown, meta: unknown, context: unknown) => Promise<unknown>;
const filters = new Map<string, Hook>();

let roles: Array<{ name: string; brands: unknown; stores: unknown }> = [];
let storesPerBrand: Record<string, number> = {};
let ticketsPerStore: Record<string, number> = {};

function fakeDatabase(table: string) {
  let ids: string[] = [];
  const q = {
    async select() {
      return table === 'app_roles' ? roles : [];
    },
    whereIn(_col: string, values: string[]) {
      ids = values;
      return q;
    },
    count() {
      return q;
    },
    async first() {
      const per = table === 'stores' ? storesPerBrand : table === 'tickets' ? ticketsPerStore : {};
      return { n: String(ids.reduce((s, id) => s + (per[id] ?? 0), 0)) };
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
    { filter: (event: string, fn: Hook) => filters.set(event, fn), action: () => {} },
    {
      services: { RolesService: class {}, PoliciesService: class {}, PermissionsService: class {} },
      database: fakeDatabase,
      getSchema: async () => ({}),
      logger: { info: () => {}, warn: () => {} },
    },
  );
});

beforeEach(() => {
  roles = [
    // Stored either way Directus hands JSON back: parsed, or as a string.
    { name: 'Poshak Area Manager', brands: ['b-poshak'], stores: null },
    { name: 'Casapasta Area Manager', brands: JSON.stringify(['b-casa']), stores: null },
    { name: 'Branch Viewer', brands: null, stores: ['s-tied'] },
  ];
  storesPerBrand = { 'b-poshak': 12, 'b-casa': 40 };
  ticketsPerStore = { 's-busy': 42 };
});

const admin = { accountability: { user: 'u-admin', admin: true } };
const del = (event: string, keys: unknown) => filters.get(event)!(keys, {}, admin);

describe('deleting a brand', () => {
  it('is refused while a role uses it - for the Administrator too', async () => {
    await expect(del('brands.items.delete', ['b-poshak'])).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining('Poshak Area Manager'),
    });
    // A role whose brands are stored as a JSON string is still found.
    await expect(del('brands.items.delete', ['b-casa'])).rejects.toMatchObject({
      message: expect.stringContaining('Casapasta Area Manager'),
    });
  });

  it('is refused while branches belong to it', async () => {
    storesPerBrand['b-unused-by-roles'] = 3;
    await expect(del('brands.items.delete', ['b-unused-by-roles'])).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining('3 branch'),
    });
  });

  it('is allowed for a brand nothing uses', async () => {
    await expect(del('brands.items.delete', ['b-empty'])).resolves.toEqual(['b-empty']);
  });
});

describe('deleting a branch', () => {
  it('is refused while it has tickets, and says to close it instead', async () => {
    await expect(del('stores.items.delete', ['s-busy'])).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(/42 ticket.*closed instead/),
    });
  });

  it('is refused while a role is tied to it', async () => {
    await expect(del('stores.items.delete', ['s-tied'])).rejects.toMatchObject({
      message: expect.stringContaining('Branch Viewer'),
    });
  });

  it('is allowed for a branch with no tickets and no role', async () => {
    await expect(del('stores.items.delete', 's-new')).resolves.toBe('s-new');
  });
});
