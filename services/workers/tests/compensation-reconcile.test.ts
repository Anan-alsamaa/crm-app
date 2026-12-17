import { describe, it, expect, vi } from 'vitest';
import pino from 'pino';
import {
  reconcileCompensationCases,
  changedFields,
  RECONCILE_OVERLAP_MS,
  RECONCILE_FIRST_LOOKBACK_MS,
  type CompensationReconcileDeps,
} from '../src/processors/compensation-reconcile.js';

/**
 * V2 CASE RECONCILIATION: rows a missed webhook left stale are corrected from
 * V2's list. Rows only - no message, no notification. In-memory fakes.
 */
const logger = pino({ level: 'silent' });
const NOW = Date.parse('2026-12-17T10:00:00Z');

function wire(id: number, over: Record<string, unknown> = {}) {
  return {
    id,
    status: 'proposed',
    row_key: 'DLY-T2',
    rule_code: 'DLY',
    customer_id: 77,
    expires_at: '2026-12-17T15:00:00Z',
    has_photos: false,
    ...over,
  };
}

function harness(pages: Array<{ as_of: string; cases: unknown[]; next_after_id?: number }>) {
  const rows = new Map<string, Record<string, unknown> & { id: string; case_id: string }>();
  const windows = new Map<string, string>();
  const calls: Array<Record<string, unknown>> = [];
  const list = vi.fn(async (q: Record<string, unknown>) => {
    calls.push(q);
    const p = pages.shift();
    if (!p) throw new Error('no page');
    return p as never;
  });
  const deps: CompensationReconcileDeps = {
    logger,
    now: () => NOW,
    vendors: async () => [{ id: 'v2' }],
    listFor: async () => list,
    caseById: async (id) => rows.get(id) ?? null,
    createCase: vi.fn(async (r) => {
      rows.set(r.case_id, {
        ...(r as Record<string, unknown>),
        id: `row-${r.case_id}`,
        case_id: r.case_id,
      });
    }),
    updateCase: vi.fn(async (id, patch) => {
      const r = [...rows.values()].find((x) => x.id === id)!;
      Object.assign(r, patch);
    }),
    window: {
      get: async (v) => windows.get(v) ?? null,
      set: async (v, s) => void windows.set(v, s),
    },
  };
  return { deps, rows, windows, calls, list };
}

describe('compensation reconcile', () => {
  it('creates a case it never heard of and corrects a stale status', async () => {
    const h = harness([
      {
        as_of: '2026-12-17T10:00:00Z',
        cases: [wire(1), wire(2, { status: 'expired' })],
      },
    ]);
    h.rows.set('2', {
      id: 'row-2',
      case_id: '2',
      status: 'proposed',
      last_event_at: '2026-12-17T08:00:00Z',
    });
    const [r] = await reconcileCompensationCases(h.deps);
    expect(r).toMatchObject({ created: 1, updated: 1, pages: 1 });
    expect(h.rows.get('1')).toMatchObject({ status: 'proposed', vendor: 'v2' });
    expect(h.rows.get('2')!.status).toBe('expired');
  });

  it('first run looks back three days; the window then moves to as_of minus five minutes', async () => {
    const h = harness([{ as_of: '2026-12-17T10:00:00Z', cases: [] }]);
    await reconcileCompensationCases(h.deps);
    expect(h.calls[0]!.updated_since).toBe(
      new Date(NOW - RECONCILE_FIRST_LOOKBACK_MS).toISOString(),
    );
    expect(h.windows.get('v2')).toBe(
      new Date(Date.parse('2026-12-17T10:00:00Z') - RECONCILE_OVERLAP_MS).toISOString(),
    );
  });

  it('reads every page by after_id and keeps the FIRST page as_of', async () => {
    const h = harness([
      { as_of: '2026-12-17T10:00:00Z', cases: [wire(1)], next_after_id: 1 },
      { as_of: '2026-12-17T10:00:05Z', cases: [wire(2)] },
    ]);
    const [r] = await reconcileCompensationCases(h.deps);
    expect(r!.pages).toBe(2);
    expect(h.calls[1]!.after_id).toBe('1');
    expect(h.windows.get('v2')).toBe('2026-12-17T09:55:00.000Z');
  });

  it('a failed page keeps the window where it was (read again next run)', async () => {
    const h = harness([{ as_of: '2026-12-17T10:00:00Z', cases: [wire(1)], next_after_id: 1 }]);
    h.windows.set('v2', '2026-12-17T09:00:00.000Z');
    const [r] = await reconcileCompensationCases(h.deps);
    expect(r!.failed).toMatchObject({ afterId: '1' });
    expect(h.windows.get('v2')).toBe('2026-12-17T09:00:00.000Z');
  });

  it('writes nothing when the row already matches (no audit noise)', async () => {
    const h = harness([{ as_of: '2026-12-17T10:00:00Z', cases: [wire(3)] }]);
    await reconcileCompensationCases(h.deps);
    (h.deps.updateCase as ReturnType<typeof vi.fn>).mockClear();
    h.windows.clear();
    const again = harness([{ as_of: '2026-12-17T10:10:00Z', cases: [wire(3)] }]);
    again.rows.set('3', h.rows.get('3')!);
    const [r] = await reconcileCompensationCases(again.deps);
    expect(r).toMatchObject({ created: 0, updated: 0 });
    expect(again.deps.updateCase).not.toHaveBeenCalled();
  });

  it('never takes back a decided case to waiting', async () => {
    const h = harness([
      { as_of: '2026-12-17T10:00:00Z', cases: [wire(4, { status: 'proposed' })] },
    ]);
    h.rows.set('4', {
      id: 'row-4',
      case_id: '4',
      status: 'approved',
      last_event_at: '2026-12-17T09:59:00Z',
    });
    await reconcileCompensationCases(h.deps);
    expect(h.rows.get('4')!.status).toBe('approved');
  });

  it('skips a vendor whose connector has no case API', async () => {
    const h = harness([]);
    h.deps.listFor = async () => null;
    expect(await reconcileCompensationCases(h.deps)).toEqual([]);
  });

  it('changedFields treats the same instant in two spellings as equal', () => {
    expect(
      changedFields(
        { id: 'r', case_id: '1', expires_at: '2026-12-17T15:00:00.000Z' },
        { expires_at: '2026-12-17T15:00:00Z', last_event_at: '2026-12-17T10:00:00Z' },
      ),
    ).toEqual({});
  });
});
