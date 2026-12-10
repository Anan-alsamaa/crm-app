import { describe, it, expect, vi } from 'vitest';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { YijiRefusedError, type CouponRemoveJob } from '@yiji/shared-types';
import { processCouponRemoveOrPullBack as processCouponRemoveJob } from '../src/processors/coupon-pull-back.js';
import type { YijiCouponRemover } from '../src/lib/yiji-coupon-remover.js';

/**
 * EMA-80 (owner, 2026-10-21): "Not Compensated" on a ticket takes its coupon
 * back. The record is KEPT and marked; a coupon in the customer's Yiji app is
 * removed there and VERIFIED gone from both lists; a coupon already USED is
 * never "removed" on paper. No test here talks to Yiji - every call is a mock.
 */

vi.mock('@directus/sdk', () => ({
  readItems: (collection: string, opts: unknown) => ({ op: 'readItems', collection, opts }),
  readItem: (collection: string, id: string, opts: unknown) => ({
    op: 'readItem',
    collection,
    id,
    opts,
  }),
  updateItem: (collection: string, id: string, payload: unknown) => ({
    op: 'updateItem',
    collection,
    id,
    payload,
  }),
}));

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

type Req = {
  op: string;
  collection: string;
  id?: string;
  opts?: { fields?: unknown[] };
  payload?: Record<string, unknown>;
};

const BASE = {
  id: 'ca-1',
  status: 'assigned',
  coupon_code: 'OPS-AB12CD34',
  title: '+966501234567',
  customer_phone: null,
  ticket: { id: 't1' },
  contact: { phone: '0501234567', external_customer_id: 'yiji-user-1' },
  yiji_coupon_user_id: '27507',
  yiji_coupon_id: '90203',
  removal_status: null,
  delivery_excluded: false,
};

/** A Directus fake: one coupon row, the ticket's other coupons, every write recorded. */
function fakeDirectus(
  row: Record<string, unknown> | null,
  siblings: Array<Record<string, unknown>> = [],
) {
  const state = { ...(row ?? {}) } as Record<string, unknown>;
  const writes: Array<{ collection: string; id: string; payload: Record<string, unknown> }> = [];
  const request = vi.fn(async (r: Req) => {
    if (r.op === 'readItem') return row ? { ...state } : null;
    if (r.op === 'readItems') {
      return [
        { id: state.id, status: state.status, removal_status: state.removal_status },
        ...siblings,
      ];
    }
    if (r.op === 'updateItem') {
      writes.push({ collection: r.collection, id: r.id!, payload: r.payload! });
      if (r.collection === 'coupon_approvals') Object.assign(state, r.payload);
      return {};
    }
    throw new Error(`unexpected ${r.op}`);
  });
  return { directus: { request } as never, writes, state };
}

function remover(over: Partial<YijiCouponRemover> = {}) {
  let held = ['27507', '99'];
  return {
    findCustomer: vi.fn(async () => 'yiji-user-1'),
    wallet: vi.fn(async () => ({ held: [...held], active: [...held] })),
    usedOnOrder: vi.fn(async () => null),
    removeGrant: vi.fn(async (g: string) => {
      held = held.filter((x) => x !== g);
    }),
    ...over,
  } satisfies YijiCouponRemover;
}

const job = (attemptsMade = 0, attempts = 5) =>
  ({
    data: {
      couponApprovalId: 'ca-1',
      removedBy: 'sup-1',
      reason: 'Customer chose a refund',
      mode: 'pull_back',
    },
    attemptsMade,
    opts: { attempts },
  }) as unknown as Job<CouponRemoveJob>;

describe('pulling a sent coupon back (owner, 10 Dec 2026)', () => {
  it('takes it out of the app (verified), KEEPS it withheld, and never touches the ticket', async () => {
    const { directus, writes, state } = fakeDirectus({ ...BASE });
    const y = remover();
    const out = await processCouponRemoveJob(job(), { directus, logger, remover: y });
    expect(out).toBe('pulled-back');
    expect(y.removeGrant).toHaveBeenCalledWith('27507');
    expect(y.wallet).toHaveBeenCalledTimes(2);
    expect(state).toMatchObject({
      status: 'approved',
      yiji_coupon_user_id: null,
      yiji_coupon_id: '90203',
      delivery_excluded: true,
      delivery_excluded_reason: 'Customer chose a refund',
      removal_status: 'pulled_back',
      removed_by: 'sup-1',
    });
    expect(writes.filter((w) => w.collection === 'tickets')).toEqual([]);
  });

  it('withholds FIRST, so a delivery that starts now stands down', async () => {
    const { directus, writes } = fakeDirectus({ ...BASE });
    await processCouponRemoveJob(job(), { directus, logger, remover: remover() });
    expect(writes[0]!.payload).toMatchObject({ delivery_excluded: true });
  });

  it('refuses a USED coupon and gives it back to the customer as it was', async () => {
    const { directus, state } = fakeDirectus({ ...BASE });
    const y = remover({ usedOnOrder: vi.fn(async () => '1415742') });
    const out = await processCouponRemoveJob(job(), { directus, logger, remover: y });
    expect(out).toBe('used');
    expect(y.removeGrant).not.toHaveBeenCalled();
    expect(state).toMatchObject({
      delivery_excluded: false,
      removal_status: 'used',
      yiji_coupon_user_id: '27507',
    });
  });

  it('a Yiji refusal leaves it with the customer, not withheld, reason recorded', async () => {
    const { directus, state } = fakeDirectus({ ...BASE });
    const y = remover({
      removeGrant: vi.fn(async () => {
        throw new YijiRefusedError('refused', 400, { message: 'no' });
      }),
    });
    const out = await processCouponRemoveJob(job(), { directus, logger, remover: y });
    expect(out).toBe('failed');
    expect(state).toMatchObject({ delivery_excluded: false, removal_status: 'failed' });
    expect(String(state.removal_detail)).toMatch(/still in the customer/);
  });

  it('still in the app after Yiji said yes = failed, not pulled back', async () => {
    const { directus, state } = fakeDirectus({ ...BASE });
    const y = remover({ removeGrant: vi.fn(async () => undefined) });
    expect(await processCouponRemoveJob(job(), { directus, logger, remover: y })).toBe('failed');
    expect(state.delivery_excluded).toBe(false);
  });

  it('works without a stored Yiji coupon id (older coupons): nothing is ever re-sent', async () => {
    const { directus, state } = fakeDirectus({ ...BASE, yiji_coupon_id: null });
    expect(await processCouponRemoveJob(job(), { directus, logger, remover: remover() })).toBe(
      'pulled-back',
    );
    expect(state.removal_status).toBe('pulled_back');
  });

  it('a coupon never sent is not "pulled back"; a second pull-back does nothing', async () => {
    const never = fakeDirectus({ ...BASE, yiji_coupon_user_id: null, status: 'approved' });
    expect(
      await processCouponRemoveJob(job(), { directus: never.directus, logger, remover: remover() }),
    ).toBe('not-sent');
    const again = fakeDirectus({
      ...BASE,
      yiji_coupon_user_id: null,
      removal_status: 'pulled_back',
      delivery_excluded: true,
    });
    expect(
      await processCouponRemoveJob(job(), { directus: again.directus, logger, remover: remover() }),
    ).toBe('already-pulled-back');
  });

  it('an old job without a mode is still a plain removal', async () => {
    const { directus, state } = fakeDirectus({ ...BASE });
    const j = job();
    delete (j.data as { mode?: string }).mode;
    expect(await processCouponRemoveJob(j, { directus, logger, remover: remover() })).toBe(
      'removed',
    );
    expect(state.removal_status).toBe('removed');
  });
});

describe('a pulled-back coupon is FINAL (owner, 10 Dec 2026)', () => {
  it('is never sent again: the push stands down exactly as for a removal', async () => {
    const { removalBlocksPush } = await import('../src/processors/coupon-push.js');
    const d = (v: string | null) =>
      ({ request: vi.fn(async () => ({ removal_status: v })) }) as never;
    expect(await removalBlocksPush(d('pulled_back'), 'ca-1', logger)).toBe(true);
    expect(await removalBlocksPush(d('removed'), 'ca-1', logger)).toBe(true);
    expect(await removalBlocksPush(d(null), 'ca-1', logger)).toBe(false);
    expect(await removalBlocksPush(d('failed'), 'ca-1', logger)).toBe(false);
  });
});
