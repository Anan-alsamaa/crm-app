import type { Queue } from 'bullmq';
import type { Logger } from 'pino';
import {
  caseFieldsFromWire,
  type CompensationCasePatch,
  type Yiji2CompensationCasePage,
} from '@yiji/shared-types';
import { describeError } from '../lib/errors.js';
import { rowPatch } from './compensation-yiji2-events.js';

/**
 * V2 CASE RECONCILIATION (owner, 17 Dec 2026: "yes as per your suggestion").
 *
 * A webhook V2 sent while the CRM was down, or one that failed every retry,
 * would leave a case row stale: still "waiting" on the Compensation cases
 * page after V2 decided or expired it. Every few minutes this reads V2's
 * `GET /compensation-cases?updated_since=` and brings the rows in line.
 *
 * It ONLY corrects rows. It sends no customer message and notifies nobody:
 * those belong to the event that carried them, and a second send from here
 * could reach the customer twice.
 *
 * - The window starts at the previous run's `as_of` (V2's clock) minus five
 *   minutes, and moves only after every page of a run was read. A failed run
 *   is read again next time; a case read twice changes nothing.
 * - Pages are read one after another (V2 allows two list calls at once).
 * - A row is written only when a value differs: the audit trail is most of
 *   the database, and a no-op write every ten minutes would grow it.
 */
export const COMPENSATION_RECONCILE_JOB = 'compensation-reconcile';
export const COMPENSATION_RECONCILE_SCHEDULER = 'compensation-reconcile';
export const DEFAULT_COMPENSATION_RECONCILE_MS = 10 * 60_000;
/** V2's advice: overlap runs by five minutes of V2's clock. */
export const RECONCILE_OVERLAP_MS = 5 * 60_000;
/** The first run (no window yet) looks back this far. */
export const RECONCILE_FIRST_LOOKBACK_MS = 3 * 86_400_000;
const PAGE_LIMIT = 50;
/** 200 pages x 50 = 10 000 cases per run; past that, the next run continues. */
const MAX_PAGES = 200;

type StoredRow = Record<string, unknown> & { id: string; case_id: string };

export interface CompensationReconcileDeps {
  logger: Logger;
  /** The ACTIVE yiji2 vendors (an inactive one is never called). */
  vendors(): Promise<Array<{ id: string }>>;
  /** That vendor's case list, or null when its connector has none. */
  listFor(
    vendorId: string,
  ): Promise<
    | ((q: {
        updated_since?: string;
        after_id?: string;
        limit?: number;
      }) => Promise<Yiji2CompensationCasePage>)
    | null
  >;
  caseById(caseId: string): Promise<StoredRow | null>;
  createCase(row: CompensationCasePatch & { case_id: string; vendor: string }): Promise<void>;
  updateCase(id: string, patch: CompensationCasePatch): Promise<void>;
  window: {
    get(vendorId: string): Promise<string | null>;
    set(vendorId: string, updatedSince: string): Promise<void>;
  };
  now?: () => number;
}

export interface VendorReconcileResult {
  vendorId: string;
  pages: number;
  read: number;
  created: number;
  updated: number;
  /** Set when the run stopped early; the window did not move. */
  failed?: { afterId: string | null; error: string };
}

/** Normalised for comparison: dates as epoch ms, objects as JSON. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return a == null && b == null;
  if (typeof a === 'string' && typeof b === 'string') {
    const da = Date.parse(a);
    const db = Date.parse(b);
    if (/^\d{4}-\d\d-\d\dT/.test(a) && !Number.isNaN(da) && da === db) return true;
    return false;
  }
  if (typeof a === 'number' || typeof b === 'number') return Number(a) === Number(b);
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Only the values that differ from the stored row (never `last_event_at` alone). */
export function changedFields(
  stored: StoredRow,
  patch: CompensationCasePatch,
): CompensationCasePatch {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'last_event_at') continue;
    if (!same(stored[k], v)) out[k] = v;
  }
  if (Object.keys(out).length > 0 && 'last_event_at' in patch)
    out.last_event_at = patch.last_event_at;
  return out as CompensationCasePatch;
}

async function reconcileVendor(
  vendorId: string,
  deps: CompensationReconcileDeps,
): Promise<VendorReconcileResult | null> {
  const list = await deps.listFor(vendorId);
  if (!list) return null;
  const now = deps.now?.() ?? Date.now();
  const updatedSince =
    (await deps.window.get(vendorId)) ?? new Date(now - RECONCILE_FIRST_LOOKBACK_MS).toISOString();
  const result: VendorReconcileResult = { vendorId, pages: 0, read: 0, created: 0, updated: 0 };
  let asOf: string | null = null;
  let afterId: string | null = null;
  try {
    for (;;) {
      const page = await list({
        updated_since: updatedSince,
        ...(afterId ? { after_id: afterId } : {}),
        limit: PAGE_LIMIT,
      });
      result.pages += 1;
      asOf ??= page.as_of;
      for (const wire of page.cases) {
        result.read += 1;
        const incoming = caseFieldsFromWire(wire as unknown as Record<string, unknown>);
        const caseId = incoming.case_id;
        if (!caseId) continue;
        const stored = await deps.caseById(caseId);
        const patch = rowPatch(stored as never, incoming, page.as_of);
        if (!stored) {
          await deps.createCase({ ...patch, case_id: caseId, vendor: vendorId });
          result.created += 1;
          continue;
        }
        const diff = changedFields(stored, patch);
        if (Object.keys(diff).length === 0) continue;
        await deps.updateCase(stored.id, diff);
        result.updated += 1;
      }
      const next = page.next_after_id;
      if (next === undefined || next === null || next === '') break;
      afterId = String(next);
      if (result.pages >= MAX_PAGES) {
        /* Too many changes for one run: keep the window, continue next run. */
        throw new Error(`more than ${MAX_PAGES} pages in one run`);
      }
    }
  } catch (err) {
    result.failed = { afterId, error: describeError(err) };
    deps.logger.error(
      { vendorId, afterId, pages: result.pages, err: result.failed.error },
      'compensation reconcile stopped - the window did not move; tell V2 the after_id if it repeats',
    );
    return result;
  }
  if (asOf && !Number.isNaN(Date.parse(asOf))) {
    await deps.window.set(
      vendorId,
      new Date(Date.parse(asOf) - RECONCILE_OVERLAP_MS).toISOString(),
    );
  }
  if (result.created || result.updated)
    deps.logger.warn(
      { ...result },
      'compensation reconcile corrected case rows a webhook had not (check the V2 webhook)',
    );
  return result;
}

export async function reconcileCompensationCases(
  deps: CompensationReconcileDeps,
): Promise<VendorReconcileResult[]> {
  const out: VendorReconcileResult[] = [];
  for (const v of await deps.vendors()) {
    try {
      const r = await reconcileVendor(v.id, deps);
      if (r) out.push(r);
    } catch (err) {
      deps.logger.error(
        { vendorId: v.id, err: describeError(err) },
        'compensation reconcile could not start for this vendor',
      );
    }
  }
  return out;
}

/**
 * Register (or remove) the reconcile job. A scheduler upserted by id, so a
 * changed `COMPENSATION_RECONCILE_MS` replaces the old one; `0` removes it.
 */
export async function scheduleCompensationReconcile(
  queue: Pick<Queue, 'upsertJobScheduler' | 'removeJobScheduler'>,
  everyMs: number,
): Promise<void> {
  if (!(everyMs > 0)) {
    await queue.removeJobScheduler(COMPENSATION_RECONCILE_SCHEDULER);
    return;
  }
  await queue.upsertJobScheduler(
    COMPENSATION_RECONCILE_SCHEDULER,
    { every: everyMs },
    {
      name: COMPENSATION_RECONCILE_JOB,
      data: {},
      opts: { removeOnComplete: true, removeOnFail: true, attempts: 1 },
    },
  );
}
