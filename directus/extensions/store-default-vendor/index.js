/**
 * Directus hook: store-default-vendor (owner, 2026-12-14).
 *
 * "For all stores created by others, keep vendor as Yiji default - we only
 * have Yiji now, and maybe in future we'll have other vendors or not."
 *
 * The store form never set a vendor, so stores added from the portal landed
 * with NO vendor (Casapasta Lab 26 Nov, Faisaliyah Taif 14 Dec). Brands and
 * branch-notification rules had the same gap. Every create that arrives
 * without a vendor gets the default here.
 *
 * RUNS AFTER THE SAVE, NOT BEFORE IT (15 Dec 2026). The first version was a
 * `filter` that added the vendor to the create payload. Directus runs filters
 * BEFORE its field-permission check, so the added `vendor` counted as a field
 * the user was writing - and a role without write access to `vendor` (WeCare
 * Supervisor) had the WHOLE store refused: Nada still could not save a store.
 * An `action` runs once the row exists and writes the default straight to the
 * database, so no role needs write access to `vendor` for it.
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

/**
 * Give a just-created row the default vendor when it was saved without one.
 * Only a row whose vendor is still empty is touched, so a chosen vendor is
 * never overwritten. Returns whether a default was written.
 */
export async function applyDefaultVendor(collection, payload, key, database) {
  if (!key || (payload && payload.vendor)) return false;
  const id = await defaultVendorId(database);
  if (!id) return false;
  await database(collection).where('id', key).whereNull('vendor').update({ vendor: id });
  return true;
}

/** Master data whose forms do not always set a vendor. */
export const DEFAULT_VENDOR_COLLECTIONS = ['stores', 'brands', 'store_notify_rules'];

export default ({ action }, { database, logger }) => {
  for (const collection of DEFAULT_VENDOR_COLLECTIONS) {
    action(`${collection}.items.create`, async ({ payload, key }) => {
      try {
        await applyDefaultVendor(collection, payload, key, database);
      } catch (err) {
        // The row is saved either way; a missing default is a data gap, not a failure.
        logger.warn(
          `[store-default-vendor] ${collection}: default skipped: ${err?.message ?? err}`,
        );
      }
    });
  }
};
