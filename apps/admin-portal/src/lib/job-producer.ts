/**
 * Thin client that enqueues BullMQ jobs (contact imports + "run report now").
 *
 * The endpoint shape (`POST /jobs/import`, `POST /jobs/report`) is identical in
 * both environments — only the target + auth differ, set by VITE_JOB_PRODUCER_URL:
 *   - Dev:  the host-run producer (crm-app-infra/tools/job-producer) on :3031.
 *   - Prod: the socket-gateway's HTTP endpoint, which exposes the same authed
 *           routes (services/socket-gateway/src/index.ts).
 *
 * Auth: we always send the logged-in admin's Directus access token as a Bearer.
 * The gateway verifies it resolves to an Admin/Administrator role; the dev host
 * producer simply ignores the header (and accepts an optional x-producer-token).
 *
 * Throws on non-2xx so TanStack Query / mutations can surface the error.
 */
import { resolveUrl } from '@yiji/shared-config';
import { auth } from './directus.js';

/* Resolved at page load, not baked in — see resolveUrl. This is the endpoint
 * that enqueues a coupon push and a report run, so a build-time value would
 * have one environment's console enqueueing into another's queue. */
const PRODUCER_URL = resolveUrl(
  'JOB_PRODUCER_URL',
  import.meta.env.VITE_JOB_PRODUCER_URL as string | undefined,
  'http://localhost:3031',
);
const PRODUCER_TOKEN = (import.meta.env.VITE_JOB_PRODUCER_TOKEN as string | undefined) ?? '';

interface EnqueueResult {
  ok: boolean;
  jobId?: string;
  error?: string;
}

async function buildHeaders(): Promise<HeadersInit> {
  const h: Record<string, string> = { 'content-type': 'application/json' };
  if (PRODUCER_TOKEN) h['x-producer-token'] = PRODUCER_TOKEN;
  // Bearer = the current admin's Directus session token (prod gateway auth).
  const token = await auth.getToken().catch(() => null);
  if (token) h['authorization'] = `Bearer ${token}`;
  return h;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${PRODUCER_URL}${path}`, {
    method: 'POST',
    headers: await buildHeaders(),
    body: JSON.stringify(body),
  });
  let payload: EnqueueResult | null = null;
  try {
    payload = (await res.json()) as EnqueueResult;
  } catch {
    /* ignore */
  }
  if (!res.ok || !payload?.ok) {
    throw Object.assign(new Error(payload?.error ?? `job enqueue failed (${res.status})`), {
      status: res.status,
      payload,
    });
  }
  return payload as T;
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${PRODUCER_URL}${path}`, { headers: await buildHeaders() });
  let payload: (EnqueueResult & Record<string, unknown>) | null = null;
  try {
    payload = (await res.json()) as EnqueueResult & Record<string, unknown>;
  } catch {
    /* ignore */
  }
  if (!res.ok || !payload?.ok) {
    throw Object.assign(new Error(payload?.error ?? `request failed (${res.status})`), {
      status: res.status,
      payload,
    });
  }
  return payload as T;
}

export interface PendingBuild {
  version: string;
  commit: string;
  publishedAt: string;
  app: string;
  bundle: string;
  /**
   * One line saying what this release changes — the release tag's own subject.
   *
   * Optional: a staging build is published from a branch, which has no tag
   * annotation to read, and builds published before this existed carry none.
   * The banner names the surfaces instead.
   */
  summary?: string;
  /**
   * EVERY version this click would release, oldest first (owner, 2026-10-07).
   * Present when a newer build was parked on top of one still waiting.
   */
  changes?: Array<{ version: string; summary: string }>;
}

/** One Busy stretch (owner, 2026-10-11); ended_at null while it lasts. */
export interface BusyPeriod {
  id: string;
  agent: string | null;
  set_by: string | null;
  started_at: string;
  ended_at: string | null;
}

/** The Agent KPI "Busy time" report, read by the gateway. */
export async function busyReport(f: {
  from?: string;
  to?: string;
  agentId?: string;
}): Promise<BusyPeriod[]> {
  const q = new URLSearchParams();
  if (f.from) q.set('from', f.from);
  if (f.to) q.set('to', f.to);
  if (f.agentId) q.set('agentId', f.agentId);
  const res = await get<{ data?: BusyPeriod[] }>(`/jobs/busy/report?${q}`);
  return res.data ?? [];
}

export const jobProducer = {
  /* No `enqueueImport`. The contact-CSV import it fed was removed from the
   * console: it bulk-loaded customers from a spreadsheet, in the one portal
   * where nobody who talks to customers can reach it. Customers arrive here by
   * chatting, by ordering, or from the Yiji app.
   *
   * The gateway's /jobs/import endpoint and the workers' `imports` queue are
   * still wired up and are now unreachable — nothing calls them. They are inert
   * rather than harmful, and pulling queue plumbing out of two services is a
   * change worth making on its own rather than alongside this one. */
  /** Enqueue a "run now" for a saved report (workers `reports` queue → ReportJob). */
  enqueueReport(reportId: string): Promise<EnqueueResult> {
    return post<EnqueueResult>('/jobs/report', { reportId });
  },
  /**
   * Tell Yiji about an approved coupon (workers `coupons` queue → CouponPushJob).
   *
   * Only the id travels: the worker re-reads the approval with its own token and
   * refuses anything that is not actually approved, so this cannot be used to
   * push a coupon nobody granted or terms other than the ones on record.
   */
  enqueueCouponPush(couponApprovalId: string): Promise<EnqueueResult> {
    return post<EnqueueResult>('/jobs/coupon-push', { couponApprovalId });
  },

  /**
   * Owner, 2026-10-27: an APPROVED coupon was edited - its replacement row is
   * already created. The gateway checks `edit_approved_coupons` and stamps who
   * asked; the workers check it was not used and swap the two.
   */
  replaceCoupon(body: {
    couponApprovalId: string;
    replacementId: string;
    reason: string;
  }): Promise<EnqueueResult> {
    return post<EnqueueResult>('/jobs/coupon-replace', body);
  },

  /**
   * Edit an approved coupon IN PLACE from the Coupon approvals page (owner,
   * 2026-11-15: this page, not the ticket). Same coupon, same code; the gateway
   * checks `edit_approved_coupons` and the workers switch the coupon off on
   * Yiji while it changes, read it back and only then update the row.
   */
  editCoupon(body: {
    couponApprovalId: string;
    editRequestId: string;
    terms: Record<string, unknown>;
    reason: string;
    /** The coupon's terms as the editor opened them (couponTermsVersion). */
    basedOn: string;
  }): Promise<EnqueueResult> {
    return post<EnqueueResult>('/jobs/coupon-edit', body);
  },

  /*
   * Pull a SENT coupon back (owner, 10 Dec 2026): "Send to Yiji" switched off
   * on a coupon already in the customer's app. Kept, withheld; the ticket stays
   * Compensated. The gateway checks `edit_approved_coupons`.
   */
  pullBackCoupon(body: { couponApprovalId: string; reason: string }): Promise<EnqueueResult> {
    return post<EnqueueResult>('/jobs/coupon-pull-back', body);
  },

  /*
   * RELEASES — a deploy publishes a build; the administrator releases it.
   *
   * Until "Update now" is pressed, a deployed build sits in the bucket
   * unreferenced and nobody sees it. This is how the console asks what is
   * waiting, and how it applies one (owner, 2026-09-16).
   */

  /** What is published and waiting, and what production is serving. */
  listReleases(): Promise<{ ok: true; pending: PendingBuild[]; live: PendingBuild | null }> {
    return get('/jobs/releases');
  },

  /**
   * UPDATE NOW. Copies the newest published build over the live entry point and
   * clears the CDN cache. The gateway re-checks `admin_access` — this client
   * only decides whether to offer the button.
   */
  applyRelease(): Promise<EnqueueResult & { released?: boolean; version?: string }> {
    return post('/jobs/releases/apply', {});
  },
};
