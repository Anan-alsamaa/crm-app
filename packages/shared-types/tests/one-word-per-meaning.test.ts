import { describe, it, expect, beforeAll } from 'vitest';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findIssuingSide } from '../src/coupon-request.js';

/**
 * ONE WORD PER MEANING (owner, 2 Dec 2026: "please ensure we have one source of
 * truth and not 2 terms for the same value").
 *
 * Prod held "Operation" beside "Operations" and "Was compensated" (and agents'
 * names) beside "Compensated"; each report filter offered both spellings and
 * picking the rare one showed 0 rows. The server now stores the option_lists
 * word and refuses anything that is not on the list. These tests load the real
 * app-roles-sync extension with a fake option_lists table.
 */

type Hook = (payload: unknown, meta: unknown, context: unknown) => Promise<unknown>;
const filters = new Map<string, Hook>();

const LISTS: Record<string, string[]> = {
  issuing_side: ['Operations', 'Marketing', 'Customer Care', 'Pickappo'],
  compensation: ['Initial', 'Compensated', 'Not Compensated'],
};

function fakeDatabase(table: string) {
  let list = '';
  const q = {
    where(w: { list: string }) {
      list = w.list;
      return q;
    },
    select() {
      return Promise.resolve(
        table === 'option_lists' ? (LISTS[list] ?? []).map((value) => ({ value })) : [],
      );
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

const save = (event: string, payload: Record<string, unknown>) =>
  filters.get(event)!({ ...payload }, {}, { accountability: { admin: true } }) as Promise<
    Record<string, unknown>
  >;

describe('issuing side on a coupon', () => {
  it('stores the list word for an old spelling', async () => {
    expect(
      await save('coupon_approvals.items.create', { issuing_side: 'Operation' }),
    ).toMatchObject({
      issuing_side: 'Operations',
    });
    expect(
      await save('coupon_approvals.items.update', { issuing_side: 'MKT-Activity' }),
    ).toMatchObject({
      issuing_side: 'Marketing',
    });
    expect(
      await save('coupon_approvals.items.create', { issuing_side: ' customer care ' }),
    ).toMatchObject({
      issuing_side: 'Customer Care',
    });
  });

  it('refuses a word that is not on the list', async () => {
    await expect(
      save('coupon_approvals.items.create', { issuing_side: 'Ops team' }),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('not on the Issuing side list'),
    });
  });

  it('leaves a save that does not touch the field alone', async () => {
    expect(await save('coupon_approvals.items.update', { status: 'approved' })).toEqual({
      status: 'approved',
    });
  });
});

describe('compensation on a ticket', () => {
  it('stores Compensated / Not Compensated for the old wording', async () => {
    expect(await save('tickets.items.update', { compensation: 'Was compensated' })).toMatchObject({
      compensation: 'Compensated',
    });
    expect(
      await save('tickets.items.create', { compensation: 'was not compensated' }),
    ).toMatchObject({
      compensation: 'Not Compensated',
    });
  });

  it('refuses a person`s name', async () => {
    await expect(save('tickets.items.create', { compensation: 'Nada' })).rejects.toMatchObject({
      status: 400,
    });
  });
});

describe('the coupon prefix and Yiji id follow the same words', () => {
  it('resolves the old spellings', () => {
    expect(findIssuingSide('Operation')?.value).toBe('Operations');
    expect(findIssuingSide('MKT-Activity')?.value).toBe('Marketing');
  });
});
