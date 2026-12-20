import { afterEach, describe, expect, it } from 'vitest';
import {
  setStagingCouponBranch,
  yijiCouponPayload,
  type CouponApprovalRow,
} from '../src/processors/coupon-push.js';
import { brandIdForOrder } from '../src/processors/customer-push.js';

/*
 * STAGING (owner, 2026-12-20): "all coupons on test/staging should go to my
 * number and for the branch casapasta lab". The phone half is
 * COUPON_REDIRECT_PHONE; this is the branch half, COUPON_REDIRECT_RESTAURANT.
 */
const ROW = {
  id: 'ca-1',
  status: 'approved',
  coupon_code: 'OPS-ABC23456',
  coupon_value: '1',
  coupon_percent: null,
  max_discount: '1',
  usage_limit: '1',
  total_discount_limit: '1',
  valid_from: '2026-12-20',
  valid_to: '2026-12-27',
  title: 'x',
  issuing_side: 'Customer Care',
  delivery_type: 'All',
  coupon_type: 'Private',
  discount_category: 'Amount',
  brand_id: 'Poshak',
  restaurant_id: '117',
  item_name: null,
  no_other_discounts: false,
  reason: 'r',
  contact: { name: 'n', phone: '0500000000', external_customer_id: 'y-1' },
  ticket: { order_id: '1187929' },
  yiji_coupon_user_id: null,
} as unknown as CouponApprovalRow;

const coupon = (p: unknown) =>
  (p as { couponUser: { coupon: Record<string, unknown> } }).couponUser.coupon;
const LCP = brandIdForOrder('La Casa Pasta').brandId;

afterEach(() => setStagingCouponBranch(undefined));

describe('staging coupon branch redirect', () => {
  it('sends a redirected coupon for the test branch, over the row and over the order', () => {
    setStagingCouponBranch('La Casa Pasta:97');
    const p = yijiCouponPayload(
      ROW,
      { restaurantId: 107, brandId: 1 },
      {
        redirectCouponsTo: '0508315325',
      },
    );
    expect(coupon(p)).toMatchObject({ restaurantId: 97, brandId: LCP });
  });

  it('never applies without the phone redirect (production has none)', () => {
    setStagingCouponBranch('La Casa Pasta:97');
    expect(coupon(yijiCouponPayload(ROW))).toMatchObject({ restaurantId: 117 });
  });

  it('is off when unset', () => {
    expect(setStagingCouponBranch('')).toBeNull();
    const p = yijiCouponPayload(ROW, null, { redirectCouponsTo: '0508315325' });
    expect(coupon(p)).toMatchObject({ restaurantId: 117 });
  });

  it('refuses a malformed value or an unknown brand at startup', () => {
    expect(() => setStagingCouponBranch('La Casa Pasta')).toThrow(/restaurant id/);
    expect(() => setStagingCouponBranch('Nowhere Grill:97')).toThrow(/unknown Yiji brand/);
  });
});
