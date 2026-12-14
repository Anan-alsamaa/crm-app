/**
 * Directus hook: store-default-vendor (owner, 2026-12-14).
 *
 * "The vendor is only visible to the administrator. For all stores created by
 * others, keep vendor as Yiji default - we only have Yiji now, and maybe in
 * future we'll have other vendors or not."
 *
 * The store form never set a vendor, so stores added from the portal landed
 * with NO vendor (Casapasta Lab 26 Nov, Faisaliyah Taif 14 Dec). Only the
 * Administrator sees and picks the vendor now; every other create - a WeCare
 * Supervisor's form, the CSV import, the API - arrives without one and gets
 * the default here. No role gains write access to `vendor` for this.
 *
 * Also brands and branch-notification rules (owner, 2026-12-14, "fix all
 * such issues"): their forms never set a vendor either, so the next one
 * would have landed blank, as 2 notify rules on prod had. Coupon approvals,
 * late-order decisions and notifications are stamped by their writers.
 *
 * Default = the Yiji vendor: platform 'yiji', or NULL (which reads as yiji,
 * see collections.ts). Never yiji2, never a mock vendor. Each environment has
 * exactly one; ordered by id only so the pick is stable if that ever changes.
 */

export async function defaultVendorId(database) {
  const row = await database('vendors')
    .where((q) => q.where('platform', 'yiji').orWhereNull('platform'))
    .orderBy('id')
    .first('id');
  return row?.id ?? null;
}

/** The create payload with a vendor; untouched when one was chosen. */
export async function withDefaultVendor(payload, database) {
  if (!payload || typeof payload !== 'object' || payload.vendor) return payload;
  const id = await defaultVendorId(database);
  return id ? { ...payload, vendor: id } : payload;
}

/** Master data whose forms never set a vendor. */
export const DEFAULT_VENDOR_COLLECTIONS = ['stores', 'brands', 'store_notify_rules'];

export default ({ filter }, { database, logger }) => {
  for (const collection of DEFAULT_VENDOR_COLLECTIONS) {
    filter(`${collection}.items.create`, async (payload) => {
      try {
        return await withDefaultVendor(payload, database);
      } catch (err) {
        // Never block a save over the default: the row is still valid.
        logger.warn(
          `[store-default-vendor] ${collection}: default skipped: ${err?.message ?? err}`,
        );
        return payload;
      }
    });
  }
};
