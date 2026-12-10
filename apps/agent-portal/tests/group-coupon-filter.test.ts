import { describe, expect, it } from 'vitest';
import { groupCouponFilter } from '../src/features/coupons/group-order-check';

type Row = {
  id: string;
  status: string;
  replaced_by?: string | null;
  delivery_excluded?: boolean | null;
  removal_status?: string | null;
  group_order_id?: string | null;
  order_id?: string | null;
  ticket?: { order_id?: string | null } | null;
};

/* A tiny evaluator for exactly the operators the filter uses. */
function matches(row: Record<string, unknown>, f: Record<string, unknown>): boolean {
  return Object.entries(f).every(([k, v]) => {
    if (k === '_and') return (v as Record<string, unknown>[]).every((x) => matches(row, x));
    if (k === '_or') return (v as Record<string, unknown>[]).some((x) => matches(row, x));
    const cond = v as Record<string, unknown>;
    const val = row[k];
    if (!('_eq' in cond || '_neq' in cond || '_in' in cond || '_null' in cond)) {
      return matches((val ?? {}) as Record<string, unknown>, cond);
    }
    if ('_eq' in cond) return val === cond._eq;
    if ('_neq' in cond) return val !== cond._neq;
    if ('_in' in cond) return (cond._in as unknown[]).includes(val);
    return cond._null ? val === null || val === undefined : val !== null && val !== undefined;
  });
}

const filter = groupCouponFilter({ masterId: '1415740', ids: ['1415740', '1415742'] });
const live: Row = { id: 'a', status: 'assigned', group_order_id: '1415740' };
const counts = (r: Row) => matches(r as unknown as Record<string, unknown>, filter);

describe('which coupons block a new coupon on a group order', () => {
  it('a live coupon on the group blocks (one coupon per group order)', () => {
    expect(counts(live)).toBe(true);
    expect(counts({ ...live, status: 'pending' })).toBe(true);
    expect(counts({ ...live, status: 'approved', delivery_excluded: false })).toBe(true);
  });

  it('a coupon taken back from the customer no longer blocks', () => {
    expect(counts({ ...live, removal_status: 'removed' })).toBe(false);
    expect(counts({ ...live, removal_status: 'not_on_yiji' })).toBe(false);
    expect(counts({ ...live, removal_status: 'pending' })).toBe(false);
  });

  it('a removal that did not happen still blocks (used, or Yiji refused)', () => {
    expect(counts({ ...live, removal_status: 'used' })).toBe(true);
    expect(counts({ ...live, removal_status: 'failed' })).toBe(true);
  });

  it('a coupon withheld from Yiji does not block', () => {
    expect(counts({ ...live, delivery_excluded: true })).toBe(false);
  });

  it('replaced, rejected and other groups do not block', () => {
    expect(counts({ ...live, replaced_by: 'b' })).toBe(false);
    expect(counts({ ...live, status: 'rejected' })).toBe(false);
    expect(counts({ ...live, group_order_id: '999' })).toBe(false);
  });

  it('matches by sub-order id or by the ticket order too', () => {
    expect(counts({ id: 'c', status: 'assigned', order_id: '1415742' })).toBe(true);
    expect(counts({ id: 'd', status: 'assigned', ticket: { order_id: '1415742' } })).toBe(true);
  });

  it('never counts the coupon being edited', () => {
    const f = groupCouponFilter({ masterId: '1415740', ids: ['1415740'], excludeId: 'a' });
    expect(matches(live as unknown as Record<string, unknown>, f)).toBe(false);
  });
});
