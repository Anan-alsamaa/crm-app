import { afterEach, describe, expect, it } from 'vitest';
import {
  ANAN_TENANT,
  currentTenant,
  tenantBrand,
  tenantTimeZone,
  zonedDay,
  zonedIso,
  TenantSettingsSchema,
  hasAddon,
  publicTenantSettings,
  resolveTenantByHost,
  type TenantSettings,
} from '../src/tenant.js';

const clientB: TenantSettings = TenantSettingsSchema.parse({
  id: 'client-b',
  name: 'Client B',
  status: 'active',
  hostnames: ['crm.client-b.com', 'agent.client-b.com'],
  directusUrl: 'https://api.client-b.com',
  branding: { productName: 'B Care', brandColor: '#0A7C5A' },
  locale: { timezone: 'Asia/Dubai', countryCode: '971', localPrefix: '05', defaultLanguage: 'en' },
  addons: { yiji: false, sarapos: false, marketing: false, ai: true },
});

describe('our own settings (client "anan")', () => {
  it('reproduce today exactly: Riyadh, Saudi numbers, Arabic, Sara CRM, indigo', () => {
    expect(ANAN_TENANT.id).toBe('anan');
    expect(ANAN_TENANT.locale).toEqual({
      timezone: 'Asia/Riyadh',
      countryCode: '966',
      localPrefix: '05',
      defaultLanguage: 'ar',
    });
    expect(ANAN_TENANT.branding.productName).toBe('Sara CRM');
    expect(ANAN_TENANT.branding.brandColor).toBe('#4B3BD5');
  });

  it('keeps every add-on we use today switched on', () => {
    for (const a of ['yiji', 'sarapos', 'marketing', 'ai'] as const) {
      expect(hasAddon(ANAN_TENANT, a)).toBe(true);
    }
  });

  it('is valid against the schema', () => {
    expect(() => TenantSettingsSchema.parse(ANAN_TENANT)).not.toThrow();
  });
});

describe('schema', () => {
  it('fills safe defaults: add-ons OFF, Riyadh, status onboarding', () => {
    const t = TenantSettingsSchema.parse({
      id: 'new-co',
      name: 'New Co',
      hostnames: ['crm.new.co'],
      directusUrl: 'https://api.new.co',
    });
    expect(t.status).toBe('onboarding');
    expect(t.addons).toEqual({ yiji: false, sarapos: false, marketing: false, ai: false });
    expect(t.locale.timezone).toBe('Asia/Riyadh');
  });

  it('rejects an id that is not a lowercase slug (it becomes a queue/Redis prefix)', () => {
    expect(() =>
      TenantSettingsSchema.parse({
        id: 'Client B',
        name: 'x',
        hostnames: ['a.b'],
        directusUrl: 'https://a.b',
      }),
    ).toThrow();
  });

  it('rejects an unknown timezone', () => {
    expect(() =>
      TenantSettingsSchema.parse({
        id: 'xy',
        name: 'x',
        hostnames: ['a.b'],
        directusUrl: 'https://a.b',
        locale: { timezone: 'Mars/Olympus' },
      }),
    ).toThrow();
  });

  it('rejects a client without any hostname (it could never be reached)', () => {
    expect(() =>
      TenantSettingsSchema.parse({
        id: 'xy',
        name: 'x',
        hostnames: [],
        directusUrl: 'https://a.b',
      }),
    ).toThrow();
  });
});

describe('resolveTenantByHost', () => {
  const all = [ANAN_TENANT, clientB];

  it('finds a client by any of its hostnames, ignoring case, port and a trailing dot', () => {
    expect(resolveTenantByHost(all, 'agent.client-b.com')?.id).toBe('client-b');
    expect(resolveTenantByHost(all, 'CRM.Client-B.com:443')?.id).toBe('client-b');
    expect(resolveTenantByHost(all, 'crm.client-b.com.')?.id).toBe('client-b');
  });

  it('returns null for an unknown host - never falls back to another client', () => {
    expect(resolveTenantByHost(all, 'evil.example.com')).toBeNull();
    expect(resolveTenantByHost(all, '')).toBeNull();
  });

  it('does not match a host that merely ends with a client hostname', () => {
    expect(resolveTenantByHost(all, 'x-crm.client-b.com')).toBeNull();
    expect(resolveTenantByHost(all, 'evil.crm.client-b.com')).toBeNull();
  });

  it('never serves a suspended client', () => {
    const suspended = { ...clientB, status: 'suspended' as const };
    expect(resolveTenantByHost([ANAN_TENANT, suspended], 'crm.client-b.com')).toBeNull();
  });
});

describe('publicTenantSettings (what a browser may see)', () => {
  it('exposes branding, locale, add-ons and the API address only', () => {
    const pub = publicTenantSettings(clientB);
    expect(Object.keys(pub).sort()).toEqual([
      'addons',
      'branding',
      'directusUrl',
      'id',
      'locale',
      'name',
    ]);
  });
});

describe('currentTenant / tenantBrand (browser)', () => {
  const g = globalThis as { __CRM_TENANT__?: unknown };
  afterEach(() => {
    delete g.__CRM_TENANT__;
  });

  it('with nothing injected, the page is ours: Sara CRM name and logo, exactly as today', () => {
    expect(currentTenant().id).toBe('anan');
    expect(tenantBrand()).toEqual({
      productName: 'Sara CRM',
      icon: '/sara-crm-icon.svg',
      lockup: '/sara-crm-lockup.svg',
    });
  });

  it('uses an injected client and its own logo from its own Directus', () => {
    g.__CRM_TENANT__ = {
      ...publicTenantSettings(clientB),
      branding: { ...clientB.branding, logoFileId: 'abc-123' },
    };
    expect(currentTenant().id).toBe('client-b');
    expect(tenantBrand()).toEqual({
      productName: 'B Care',
      icon: 'https://api.client-b.com/assets/abc-123',
      lockup: 'https://api.client-b.com/assets/abc-123',
    });
  });

  it('refuses bad injected settings instead of running as us', () => {
    g.__CRM_TENANT__ = { id: 'client-b' };
    expect(() => currentTenant()).toThrow();
  });
});

describe('timezone helpers', () => {
  it('Riyadh gives exactly the +03:00 stamps the reports use today', () => {
    expect(zonedIso('2026-12-09', '08:00:00', 'Asia/Riyadh')).toBe('2026-12-09T08:00:00+03:00');
    expect(zonedIso('2026-12-10', '04:00:00', 'Asia/Riyadh')).toBe('2026-12-10T04:00:00+03:00');
    expect(zonedIso('2026-12-09', '23:59:59', 'Asia/Riyadh')).toBe('2026-12-09T23:59:59+03:00');
  });

  it('other zones, including daylight saving', () => {
    expect(zonedIso('2026-12-09', '08:00:00', 'Asia/Dubai')).toBe('2026-12-09T08:00:00+04:00');
    expect(zonedIso('2026-01-15', '08:00:00', 'Europe/London')).toBe('2026-01-15T08:00:00+00:00');
    expect(zonedIso('2026-07-15', '08:00:00', 'Europe/London')).toBe('2026-07-15T08:00:00+01:00');
    expect(zonedIso('2026-07-15', '08:00:00', 'America/New_York')).toBe(
      '2026-07-15T08:00:00-04:00',
    );
  });

  it('the stamp means the stated local time', () => {
    const iso = zonedIso('2026-07-15', '08:00:00', 'Europe/London');
    expect(new Date(iso).toISOString()).toBe('2026-07-15T07:00:00.000Z');
  });

  it('zonedDay matches the old "+3h then take the date" Riyadh rule', () => {
    for (const iso of ['2026-12-09T20:59:59Z', '2026-12-09T21:00:00Z', '2026-12-09T00:00:00Z']) {
      const old = new Date(Date.parse(iso) + 3 * 3_600_000).toISOString().slice(0, 10);
      expect(zonedDay(iso, 'Asia/Riyadh')).toBe(old);
    }
  });

  it('our page runs on Riyadh time', () => {
    expect(tenantTimeZone()).toBe('Asia/Riyadh');
  });
});
