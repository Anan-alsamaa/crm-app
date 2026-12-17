import {
  yiji2RequestKey,
  type CompensationCaseRow,
  type Yiji2AgentComplaintCode,
} from '@yiji/shared-types';
import { resolveUrl } from '@yiji/shared-config';
import { auth } from './directus.js';

/**
 * YIJI V2 COMPENSATION CASES - the agent portal's client (owner, 18 Nov 2026).
 *
 * Calls the AI gateway (never V2): the gateway checks the agent's own session,
 * the ticket and the `log_compensation_cases` / `approve_compensation_cases`
 * switch (read fresh on every call), then calls V2 with
 * the partner credential it alone holds. Every write carries an
 * Idempotency-Key derived from the dialog's nonce AND the request's material
 * fields (`requestKey`): a double click or an identical retry never acts
 * twice on V2, and a retry with a changed amount, reason, result or category
 * is a new request (review follow-up, 18 Nov 2026).
 */

const GATEWAY_URL = resolveUrl(
  'AI_GATEWAY_URL',
  import.meta.env.VITE_AI_GATEWAY_URL as string | undefined,
  'http://localhost:8081',
);

export interface TicketCases {
  ticketId: string;
  /** The ticket belongs to a Yiji v2 vendor. */
  v2: boolean;
  /** The ticket's V2 order number, when it has one (enables "Log V2 complaint"). */
  orderNumber: string | null;
  /** The caller holds approve_compensation_cases (or is the Administrator). */
  canAct: boolean;
  /**
   * The caller holds log_compensation_cases (or is the Administrator). Absent
   * from an older gateway, where logging followed `canAct`.
   */
  canLog?: boolean;
  /** Four eyes: the case ids THIS caller logged - they may not approve or reject them. */
  ownCases?: string[];
  cases: CompensationCaseRow[];
}

/** A refusal, in the gateway's words: `reason` on a 409 is V2's. */
/** A customer photo from V2: the link works for 10 minutes; never stored. */
export interface CasePhoto {
  id: string;
  url: string;
  expiresAt: string | null;
}

export class CaseActionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly reason: string | null,
    readonly detail: string | null,
    /** The case as V2 now has it (sent back after a 409). */
    readonly fresh: CompensationCaseRow | null,
    /** `case_on_other_ticket`: that ticket, only when the caller may read it. */
    readonly ticketId: string | null = null,
    /** `invalid_affected_items`: which rule the pick broke (`items_required`, ...). */
    readonly problem: string | null = null,
  ) {
    super(code);
    this.name = 'CaseActionError';
  }
}

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const token = await auth.getToken();
  const res = await fetch(`${GATEWAY_URL}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new CaseActionError(
      res.status,
      String(json.error ?? `http_${res.status}`),
      typeof json.reason === 'string' ? json.reason : null,
      typeof json.message === 'string'
        ? json.message
        : typeof json.problem === 'string'
          ? json.problem
          : typeof json.field === 'string'
            ? json.field
            : null,
      (json.case as CompensationCaseRow | undefined) ?? null,
      typeof json.ticketId === 'string' ? json.ticketId : null,
      typeof json.problem === 'string' ? json.problem : null,
    );
  }
  return (json as { data: T }).data;
}

/** A fresh key for one action (8-100 of [A-Za-z0-9_-]). */
export function newIdempotencyKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * The key of ONE request: the form's nonce + case + action + body (without
 * the key itself). Same request -> same key; any changed field -> a new key.
 */
export function requestKey(
  nonce: string,
  caseId: string | null,
  action: CaseAction | 'log',
  body: Record<string, unknown>,
): string {
  return yiji2RequestKey(nonce, { caseId, action, body });
}

export type CaseAction = 'approve' | 'reject' | 'evidence' | 'verification';

/**
 * One line of the ticket's V2 order, for the affected-items picker
 * (`GET /commerce/compensation-cases/order-items`). `orderItemId` is V2's
 * order LINE id (`order_item_id`), never the catalogue id.
 */
export interface V2OrderLine {
  orderItemId: string;
  name: string;
  nameAr: string | null;
  modifiers: string[];
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number | null;
}

export interface V2OrderLines {
  ticketId: string;
  orderNumber: string;
  currency: string;
  lines: V2OrderLine[];
}

/** One picked line as the gateway takes it; `quantity` is 1..the line's quantity. */
export interface AffectedItemPick {
  orderItemId: string;
  quantity: number;
}

export const compensationCases = {
  forTicket: (ticketId: string) =>
    call<TicketCases>(
      'GET',
      `/commerce/compensation-cases?ticketId=${encodeURIComponent(ticketId)}`,
    ),
  refresh: (caseId: string, ticketId: string | null) =>
    call<{ case: CompensationCaseRow; photos?: CasePhoto[] | null; photoCount?: number | null }>(
      'GET',
      `/commerce/compensation-cases/${encodeURIComponent(caseId)}${ticketId ? `?ticketId=${encodeURIComponent(ticketId)}` : ''}`,
    ),
  /** The Compensation cases page (owner, 17 Dec 2026: no ticket per case). */
  queue: (view: 'open' | 'decided') =>
    call<{ view: string; cases: CompensationCaseRow[] }>(
      'GET',
      `/commerce/compensation-cases/queue?view=${view}`,
    ),
  act: (
    caseId: string,
    action: CaseAction,
    body: {
      ticketId?: string;
      idempotencyKey: string;
      reason: string;
      amountMinor?: number;
      result?: 'confirmed' | 'not_confirmed';
    },
  ) =>
    call<{ case: CompensationCaseRow }>(
      'POST',
      `/commerce/compensation-cases/${encodeURIComponent(caseId)}/${action}`,
      body,
    ),
  orderLines: (ticketId: string) =>
    call<V2OrderLines>(
      'GET',
      `/commerce/compensation-cases/order-items?ticketId=${encodeURIComponent(ticketId)}`,
    ),
  logComplaint: (body: {
    ticketId: string;
    idempotencyKey: string;
    category: Yiji2AgentComplaintCode;
    affectedItems?: AffectedItemPick[];
    hasPhotos: boolean;
    text?: string;
  }) =>
    call<{ case: CompensationCaseRow; ticketId: string | null; onThisTicket: boolean }>(
      'POST',
      '/commerce/compensation-cases',
      body,
    ),
};
