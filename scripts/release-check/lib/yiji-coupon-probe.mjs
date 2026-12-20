/**
 * EMA-23 coupon-endpoint probe verdict.
 *
 * The worker posts coupons with the CRM's own Yiji account first and falls
 * back to the owner's admin token (YIJI_BACKUP_TOKEN) only when that account
 * is REFUSED (401/403) - see packages/shared-types/src/yiji-impl.ts adminPost.
 * The probe must judge the same way, or it fails while coupons are delivered
 * (17-20 Dec 2026: CRM account 403, backup token 400, prod coupons fine).
 *
 * 400 = reachable and permitted (the empty probe body is refused).
 *
 * @param {{ crm: number, backup?: number | null }} s HTTP statuses
 * @returns {{ ok: boolean, detail: string }}
 */
export function couponProbeVerdict({ crm, backup }) {
  const crmDetail = `CRM account HTTP ${crm}`;
  if (crm === 400) return { ok: true, detail: crmDetail };
  if (crm !== 401 && crm !== 403) return { ok: false, detail: crmDetail };
  if (backup == null) return { ok: false, detail: `${crmDetail}; no backup token to fall back to` };
  return { ok: backup === 400, detail: `${crmDetail}; backup token HTTP ${backup}` };
}
