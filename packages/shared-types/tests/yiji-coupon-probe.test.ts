import { describe, expect, it } from 'vitest';
import { couponProbeVerdict } from '../../../scripts/release-check/lib/yiji-coupon-probe.mjs';

/*
 * The release check's Yiji coupon probe must ask the way the worker asks:
 * the CRM's own Yiji account first, the admin backup token only when that
 * account is refused (yiji-impl.ts adminPost). 400 = reachable and permitted.
 */
describe('couponProbeVerdict', () => {
  it('passes when the CRM account is permitted', () => {
    expect(couponProbeVerdict({ crm: 400 })).toEqual({ ok: true, detail: 'CRM account HTTP 400' });
  });

  it('passes when the CRM account is refused but the backup token is permitted', () => {
    const v = couponProbeVerdict({ crm: 403, backup: 400 });
    expect(v.ok).toBe(true);
    expect(v.detail).toMatch(/CRM account HTTP 403.*backup token HTTP 400/);
  });

  it('fails when both are refused', () => {
    expect(couponProbeVerdict({ crm: 403, backup: 401 }).ok).toBe(false);
  });

  it('fails when the CRM account is refused and there is no backup token', () => {
    const v = couponProbeVerdict({ crm: 403 });
    expect(v.ok).toBe(false);
    expect(v.detail).toMatch(/no backup token/);
  });

  it('never tries the backup on a non-refusal answer', () => {
    expect(couponProbeVerdict({ crm: 500, backup: 400 })).toEqual({
      ok: false,
      detail: 'CRM account HTTP 500',
    });
  });
});
