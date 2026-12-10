import { describe, expect, it } from 'vitest';
import {
  COUPON_REMOVAL_STATUSES,
  CouponRemoveJob,
  couponCountsAsCompensation,
  couponIsRemoved,
  ticketCompensationFor,
} from '../src/index.js';

describe('pulling a sent coupon back (owner, 10 Dec 2026)', () => {
  it('is a removal status of its own', () => {
    expect(COUPON_REMOVAL_STATUSES).toContain('pulled_back');
  });

  it('is not "removed": the coupon is kept and may be sent again', () => {
    expect(couponIsRemoved({ removal_status: 'pulled_back' })).toBe(false);
  });

  it('keeps the ticket Compensated (the customer was refunded instead)', () => {
    const row = { status: 'approved', removal_status: 'pulled_back' };
    expect(couponCountsAsCompensation(row)).toBe(true);
    expect(ticketCompensationFor([row])).toBe('Compensated');
  });

  it('removal stays the default job; pull_back must be asked for', () => {
    const base = { couponApprovalId: 'c1', removedBy: 'u1', reason: 'refund' };
    expect(CouponRemoveJob.parse(base).mode).toBe('remove');
    expect(CouponRemoveJob.parse({ ...base, mode: 'pull_back' }).mode).toBe('pull_back');
    expect(CouponRemoveJob.safeParse({ ...base, mode: 'delete' }).success).toBe(false);
  });
});
