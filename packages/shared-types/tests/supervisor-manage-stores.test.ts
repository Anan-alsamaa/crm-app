import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_PORTAL_PRIVILEGES,
  OWNER_PRIVILEGES,
  PRIVILEGE_GROUP,
  PRIVILEGE_PORTAL,
  effectivePrivileges,
} from '../src/privileges.js';

/**
 * STORES WITHOUT BRANDS (owner, 2026-12-08).
 *
 * The WeCare Supervisor must read, add and edit restaurants (stores), but must
 * not delete them, and must not see or change brands. `manage_restaurants`
 * bundles brands with stores, so a narrower `manage_stores` exists:
 *  - Directus grants stores read / create / update only - never brands, never
 *    delete (delete stays with `delete_restaurants`);
 *  - the Stores page opens for either privilege, the Brands page still needs
 *    `manage_restaurants`;
 *  - the Stores import never creates brands without `manage_restaurants`.
 * Nobody holds it until the owner ticks it for a role.
 */
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const SYNC = read('../../../directus/extensions/app-roles-sync/index.js');
const APP = read('../../../apps/admin-portal/src/App.tsx');
const STORES = read('../../../apps/admin-portal/src/features/restaurants/StoresPage.tsx');

describe('manage_stores: restaurants without brands', () => {
  it('is an owner-ticked admin-portal privilege that nobody holds by default', () => {
    expect(OWNER_PRIVILEGES).toContain('manage_stores');
    expect(PRIVILEGE_GROUP.manage_stores).toBe('admin');
    expect(PRIVILEGE_PORTAL.manage_stores).toBe('admin');
    expect(ADMIN_PORTAL_PRIVILEGES).toContain('manage_stores');
    for (const role of ['WeCare Supervisor', 'WeCare Admin', 'CEO', 'Administrator']) {
      expect(effectivePrivileges({}, role).manage_stores).toBe(false);
    }
    expect(effectivePrivileges({ manage_stores: true }, 'WeCare Supervisor').manage_stores).toBe(
      true,
    );
  });

  it('does not bring Delete with it', () => {
    const p = effectivePrivileges({ manage_stores: true }, 'WeCare Supervisor');
    expect(p.delete_restaurants).toBe(false);
    expect(p.manage_restaurants).not.toBe(true);
  });

  it('grants stores read / create / update in the database - nothing on brands, no delete', () => {
    const start = SYNC.indexOf('    manage_stores: [');
    expect(start).toBeGreaterThan(0);
    const block = SYNC.slice(start, SYNC.indexOf('],', start));
    expect(block).toMatch(/g\('stores', 'read'\)/);
    expect(block).toMatch(/g\('stores', 'create', \{\}, STORE_FIELDS_NO_YIJI_ID\)/);
    expect(block).toMatch(/g\('stores', 'update', \{\}, STORE_FIELDS_NO_YIJI_ID\)/);
    expect(block).not.toMatch(/'brands'/);
    expect(block).not.toMatch(/'delete'/);
  });

  it('opens the Stores page but not the Brands page', () => {
    const storesNav = APP.slice(APP.indexOf("to: '/stores'"), APP.indexOf("to: '/stores'") + 300);
    expect(storesNav).toMatch(/requiresAny: STORE_PRIVILEGES/);
    const brandsNav = APP.slice(APP.indexOf("to: '/brands'"), APP.indexOf("to: '/brands'") + 300);
    expect(brandsNav).toMatch(/requires: 'manage_restaurants'/);
    expect(APP).toMatch(
      /const STORE_PRIVILEGES = \['manage_restaurants', 'manage_stores'\] as const/,
    );
    const storesRoute = APP.slice(
      APP.indexOf('path="/stores"'),
      APP.indexOf('path="/stores"') + 200,
    );
    expect(storesRoute).toMatch(/<ProtectedRoute requiresAny=\{STORE_PRIVILEGES\}>/);
    const brandsRoute = APP.slice(
      APP.indexOf('path="/brands"'),
      APP.indexOf('path="/brands"') + 200,
    );
    expect(brandsRoute).toMatch(/<ProtectedRoute requires="manage_restaurants">/);
  });

  it('the Stores import creates brands only with manage_restaurants', () => {
    expect(STORES).toMatch(/const canManageBrands = can\('manage_restaurants'\);/);
    expect(STORES).toMatch(/canManageBrands\s*\?\s*await bulkBrands\.mutateAsync\(/);
    // Rows whose brand is unknown are skipped and reported, not imported brandless.
    expect(STORES).toMatch(/stores\.importUnknownBrand/);
  });
});
