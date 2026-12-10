import { describe, expect, it } from 'vitest';
import { pullBackApplies } from '../src/features/coupon-approvals/PullBackControl';

const sent = {
  id: 'c1',
  yiji_coupon_user_id: '45530',
  yiji_coupon_id: '90203',
  yiji_used_order: null,
  removal_status: null,
  delivery_excluded: false,
};

describe('"Send to Yiji" on a coupon already sent (owner, 10 Dec 2026)', () => {
  it('offers the pull-back on a coupon in the customer’s app', () => {
    expect(pullBackApplies(sent)).toBe('sent');
  });

  it('offers send-again on a pulled-back coupon', () => {
    expect(
      pullBackApplies({
        ...sent,
        yiji_coupon_user_id: null,
        removal_status: 'pulled_back',
        delivery_excluded: true,
      }),
    ).toBe('pulled-back');
  });

  it('never for a used, removed or mid-removal coupon, or one without its Yiji id', () => {
    expect(pullBackApplies({ ...sent, yiji_used_order: '1415742' })).toBeNull();
    for (const s of ['removed', 'not_on_yiji', 'pending', 'used']) {
      expect(pullBackApplies({ ...sent, removal_status: s })).toBeNull();
    }
    expect(pullBackApplies({ ...sent, yiji_coupon_id: null })).toBeNull();
  });

  it('never for a coupon that was not sent (the plain withhold box covers that)', () => {
    expect(pullBackApplies({ ...sent, yiji_coupon_user_id: null })).toBeNull();
  });

  it('a failed pull-back still shows the coupon as sent, so it can be tried again', () => {
    expect(pullBackApplies({ ...sent, removal_status: 'failed' })).toBe('sent');
  });
});
