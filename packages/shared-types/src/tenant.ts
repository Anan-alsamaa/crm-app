/**
 * Client (tenant) settings: the source of truth for who a client is and how the
 * CRM behaves for them. See docs/MULTI-TENANT.md.
 *
 * One application serves every client; each client has its own database and
 * Directus. Everything that used to be built in for us (Riyadh time, Saudi
 * numbers, the Sara CRM name and indigo, Yiji/SaraPOS) is a setting here, and
 * our own row (`anan`) reproduces today's behaviour exactly.
 */
import { z } from 'zod';

export const TENANT_ADDONS = ['yiji', 'sarapos', 'marketing', 'ai'] as const;
export type TenantAddon = (typeof TENANT_ADDONS)[number];

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Lowercase host, no port, no trailing dot. */
export function normalizeHost(host: string | null | undefined): string {
  return (host ?? '').trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
}

export const TenantSettingsSchema = z.object({
  /** Slug; also the queue and Redis key prefix, so it must stay short and safe. */
  id: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/),
  name: z.string().min(1),
  status: z.enum(['onboarding', 'active', 'suspended']).default('onboarding'),
  hostnames: z.array(z.string().min(1).transform(normalizeHost)).min(1),
  /** The client's Directus, as browsers reach it. */
  directusUrl: z.string().url(),
  branding: z
    .object({
      productName: z.string().min(1).default('CRM'),
      logoFileId: z.string().nullable().default(null),
      brandColor: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .default('#4B3BD5'),
    })
    .default({}),
  locale: z
    .object({
      timezone: z.string().refine(isTimeZone, 'unknown timezone').default('Asia/Riyadh'),
      /** International dialling code without "+", e.g. 966. */
      countryCode: z
        .string()
        .regex(/^\d{1,4}$/)
        .default('966'),
      /** How local mobile numbers start, e.g. 05. */
      localPrefix: z
        .string()
        .regex(/^\d{1,4}$/)
        .default('05'),
      defaultLanguage: z.enum(['ar', 'en']).default('ar'),
    })
    .default({}),
  /** New clients start with every add-on OFF; the owner turns on what they bought. */
  addons: z
    .object({
      yiji: z.boolean().default(false),
      sarapos: z.boolean().default(false),
      marketing: z.boolean().default(false),
      ai: z.boolean().default(false),
    })
    .default({}),
});

export type TenantSettings = z.infer<typeof TenantSettingsSchema>;

/** Us, in production. Must reproduce today's behaviour exactly. */
export const ANAN_TENANT: TenantSettings = TenantSettingsSchema.parse({
  id: 'anan',
  name: 'Anan',
  status: 'active',
  hostnames: ['crm.anan.sa', 'crm-admin.anan.sa', 'crm-agent.anan.sa', 'crm-marketing.anan.sa'],
  directusUrl: 'https://crm-api.anan.sa',
  branding: { productName: 'Sara CRM', brandColor: '#4B3BD5' },
  locale: { timezone: 'Asia/Riyadh', countryCode: '966', localPrefix: '05', defaultLanguage: 'ar' },
  addons: { yiji: true, sarapos: true, marketing: true, ai: true },
});

export function hasAddon(t: Pick<TenantSettings, 'addons'>, addon: TenantAddon): boolean {
  return t.addons[addon] === true;
}

/**
 * The client a request belongs to, by the hostname it arrived on. Exact match
 * only, and never a fallback: an unknown or suspended host gets no client, so a
 * misconfigured address can never show one client's data to another.
 */
export function resolveTenantByHost(
  tenants: readonly TenantSettings[],
  host: string | null | undefined,
): TenantSettings | null {
  const h = normalizeHost(host);
  if (!h) return null;
  return tenants.find((t) => t.status !== 'suspended' && t.hostnames.includes(h)) ?? null;
}

/** The slice a browser may see: no status, no internal details. */
export function publicTenantSettings(t: TenantSettings) {
  return {
    id: t.id,
    name: t.name,
    directusUrl: t.directusUrl,
    branding: t.branding,
    locale: t.locale,
    addons: t.addons,
  };
}
export type PublicTenantSettings = ReturnType<typeof publicTenantSettings>;

/** The public slice, as a browser may receive it (no status). */
export const PublicTenantSettingsSchema = TenantSettingsSchema.pick({
  id: true,
  name: true,
  directusUrl: true,
  branding: true,
  locale: true,
  addons: true,
});

/**
 * The client this browser page belongs to. Until hosting injects a client
 * (`globalThis.__CRM_TENANT__`), every page is ours, exactly as today. An
 * injected value that does not validate THROWS: a page must never quietly run
 * as another client (or against our Directus) because its settings were bad.
 */
export function currentTenant(): PublicTenantSettings {
  const injected = (globalThis as { __CRM_TENANT__?: unknown }).__CRM_TENANT__;
  if (injected === undefined) return publicTenantSettings(ANAN_TENANT);
  const parsed = PublicTenantSettingsSchema.safeParse(injected);
  if (!parsed.success) throw new Error('Invalid client settings for this page');
  return parsed.data;
}

/** Name and logo files to show. A client without its own logo gets our mark. */
export function tenantBrand(t: PublicTenantSettings = currentTenant()) {
  const custom = t.branding.logoFileId
    ? `${t.directusUrl.replace(/\/$/, '')}/assets/${encodeURIComponent(t.branding.logoFileId)}`
    : null;
  return {
    productName: t.branding.productName,
    icon: custom ?? '/sara-crm-icon.svg',
    lockup: custom ?? '/sara-crm-lockup.svg',
  };
}

/** UTC offset of a zone at a moment, as `+03:00` (DST-aware). */
export function zoneOffset(timeZone: string, at: Date): string {
  const part = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
    .formatToParts(at)
    .find((p) => p.type === 'timeZoneName')?.value;
  // "GMT+03:00"; the zone's own UTC is written plain "GMT".
  const m = /^GMT([+-]\d{2}:\d{2})$/.exec(part ?? '');
  return m ? m[1]! : '+00:00';
}

/**
 * A local wall-clock time in a zone as an ISO stamp with its offset:
 * ('2026-12-09', '08:00:00', 'Asia/Riyadh') -> '2026-12-09T08:00:00+03:00'.
 */
export function zonedIso(ymd: string, hms: string, timeZone: string): string {
  const guess = Date.parse(`${ymd}T${hms}Z`);
  const first = zoneOffset(timeZone, new Date(guess));
  const sign = first.startsWith('-') ? -1 : 1;
  const [h, mi] = first.slice(1).split(':').map(Number);
  const local = guess - sign * ((h ?? 0) * 60 + (mi ?? 0)) * 60_000;
  return `${ymd}T${hms}${zoneOffset(timeZone, new Date(local))}`;
}

/** The calendar day (YYYY-MM-DD) an instant falls on in a zone. */
export function zonedDay(at: Date | string | number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(at));
}

/** This page's client timezone (ours: Asia/Riyadh). */
export function tenantTimeZone(): string {
  return currentTenant().locale.timezone;
}
