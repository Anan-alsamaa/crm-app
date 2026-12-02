import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import React from 'react';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../src/lib/directus.js', () => ({ directus: { request } }));

// Capture the QUERY each read is built with, not just its result — the date
// range is applied server-side, so the only way to prove it is to look at the
// filter we hand the SDK.
vi.mock('@directus/sdk', () => ({
  readItems: (collection: string, opts: unknown) => ({ collection, opts }),
  readUsers: (opts: unknown) => ({ collection: 'directus_users', opts }),
  aggregate: (collection: string, opts: unknown) => ({ collection, opts, aggregate: true }),
}));

import {
  useComplaintMetrics,
  emptyComplaintFilters,
  UNASSIGNED_AGENT,
  type ComplaintFilters,
} from '../src/features/dashboard/complaints-api.js';

function wrapper() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
}

const NOW = new Date('2026-07-15T12:00:00.000Z').getTime();
const iso = (d: string) => new Date(d).toISOString();

beforeEach(() => {
  request.mockReset();
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
});

/**
 * Answer each directus read BY COLLECTION, not by position.
 *
 * This used to be a chain of `mockResolvedValueOnce` in the order the hook
 * happens to issue its queries, with a comment warning that adding a query
 * without adding a line here "silently shifts every later mock onto the wrong
 * result". It is not silent — all 29 tests fail at once — but the failure says
 * "expected false to be true" twenty-nine times and names nothing, so the
 * warning was right about the part that matters: the diagnosis is on the
 * reader.
 *
 * Dispatching on the collection removes the ordering coupling entirely. A new
 * read defaults to `[]` and the suite keeps passing; a read of something these
 * tests care about is named here and cannot land on the wrong answer.
 */
function mockData(opts: {
  tickets?: unknown[];
  stores?: unknown[];
  users?: unknown[];
  csat?: unknown[];
  conversations?: unknown[];
  routing?: unknown[];
  messages?: unknown[];
  couponApprovals?: unknown[];
  /** Collections whose read should REJECT, for the permission-gap cases. */
  fail?: string[];
}) {
  const byCollection: Record<string, unknown[]> = {
    tickets: opts.tickets ?? [],
    stores: opts.stores ?? [],
    directus_users: opts.users ?? [],
    csat_responses: opts.csat ?? [],
    conversations: opts.conversations ?? [],
    routing_events: opts.routing ?? [],
    messages: opts.messages ?? [],
    coupon_approvals: opts.couponApprovals ?? [],
  };
  const failing = new Set(opts.fail ?? []);
  request.mockImplementation((q: unknown) => {
    const collection = (q as { collection?: string })?.collection ?? '';
    // The message counts are an aggregate over `messages`; everything else is
    // a plain read. Both arrive here carrying their collection name.
    if (failing.has(collection)) return Promise.reject(new Error('forbidden'));
    return Promise.resolve(byCollection[collection] ?? []);
  });
}

const STORES = [
  {
    id: 'st1',
    code: 'LCP-002',
    name: 'Dhahran Mall',
    city: 'Khobar',
    area_manager: 'Aly',
    chain_manager: 'Ahmed',
    yiji_restaurant_id: null,
    brand: { id: 'br1', code: 'LCP', name: 'Casa Pasta' },
  },
  {
    id: 'st2',
    code: 'PSK-014',
    name: 'Doha Plaza',
    city: 'Dammam',
    area_manager: null,
    chain_manager: null,
    yiji_restaurant_id: null,
    brand: { id: 'br2', code: 'PSK', name: 'Pasketti' },
  },
];

const USERS = [
  { id: 'u1', first_name: 'Amjad', last_name: null, email: 'a@x.com' },
  // A second agent who owns nothing in most fixtures — the agent filter must
  // still offer them.
  { id: 'u2', first_name: 'Nada', last_name: null, email: 'n@x.com' },
];

/** A ticket with sensible defaults; override what the test is about. */
function ticket(over: Record<string, unknown> = {}) {
  return {
    id: 't' + Math.random().toString(36).slice(2, 7),
    status: 'closed',
    date_created: iso('2026-07-01T09:00:00Z'),
    resolved_at: null,
    closed_at: iso('2026-07-01T15:00:00Z'),
    first_responded_at: iso('2026-07-01T09:30:00Z'),
    first_response_due_at: iso('2026-07-01T10:00:00Z'),
    assigned_agent: 'u1',
    conversation: null,
    store: 'st1',
    complaint_type: 'Missing item',
    service_type: 'Delivery',
    complaint_source: 'Comp. WhatsApp',
    compensation: 'Compensated',
    coupon_value: 10,
    order_snapshot: null,
    ...over,
  };
}

async function run(filters: ComplaintFilters = emptyComplaintFilters) {
  const { result } = renderHook(() => useComplaintMetrics(filters), { wrapper: wrapper() });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  return result.current.data!;
}

describe('ticket dashboard — compensation', () => {
  /*
   * THE TICKET-SIDE MONEY IS GONE, and these two tests went with it.
   *
   * They guarded a headline that summed `tickets.coupon_value` across the
   * range, and a per-month split of the same. That sum counts every riyal ever
   * typed into the column: amounts on coupons that were REFUSED, amounts still
   * awaiting a decision, and amounts nobody raised an approval for at all. On
   * real data it read 779 against the 254 actually approved — the two sat on
   * one dashboard looking like they should agree.
   *
   * What the business gave away is what it APPROVED, which comes from
   * `coupon_approvals` (couponWorth, covered in the reports package). Keeping a
   * test for the ticket-side total would keep the wrong number alive and
   * waiting to be re-displayed.
   *
   * What survives is the COUNT, which is a different fact and still true.
   */
  it('counts the tickets an agent marked Compensated, and no longer totals their money', async () => {
    mockData({
      tickets: [
        ticket({ coupon_value: 25, compensation: 'Compensated' }),
        ticket({ coupon_value: 15, compensation: 'Compensated' }),
        // A value with no Compensated mark: money in the column is not the
        // same claim as "this complaint was settled", which is why the count
        // reads the flag rather than the amount.
        ticket({ coupon_value: 40, compensation: null }),
      ],
      stores: STORES,
      users: USERS,
    });
    const d = await run();
    expect(d.total).toBe(3);
    expect(d.compensated).toBe(2);
    expect(d).not.toHaveProperty('compensation');
    expect(d).not.toHaveProperty('avgCompensation');
    expect(d.months.every((m) => !('compensation' in m))).toBe(true);
  });
});

describe('ticket dashboard — branch attribution', () => {
  it('prefers the branch the agent picked over the order snapshot', async () => {
    mockData({
      tickets: [
        ticket({
          store: 'st2',
          // A snapshot pointing at the OTHER branch must not win: someone chose
          // st2 by hand, and the order may not be what the ticket is about.
          order_snapshot: { restaurantName: 'Dhahran Mall', brandName: 'Casa Pasta' },
        }),
      ],
      stores: STORES,
      users: USERS,
    });
    const d = await run();
    expect(d.byRestaurant.rows[0]?.label).toBe('PSK-014 Doha Plaza');
    expect(d.byCity.rows[0]?.label).toBe('Dammam');
  });

  it('falls back to the order snapshot for tickets raised before the branch field existed', async () => {
    mockData({
      tickets: [
        ticket({
          store: null,
          order_snapshot: { restaurantName: 'Dhahran Mall', brandName: 'Casa Pasta' },
        }),
      ],
      stores: STORES,
      users: USERS,
    });
    const d = await run();
    expect(d.byRestaurant.rows[0]?.label).toBe('LCP-002 Dhahran Mall');
    expect(d.unattributed).toBe(0);
  });

  it('counts a ticket with no branch at all rather than dropping it', async () => {
    mockData({
      tickets: [ticket({ store: null, order_snapshot: null }), ticket()],
      stores: STORES,
      users: USERS,
    });
    const d = await run();
    // Still in the total — a by-branch cut that silently shrinks the total is
    // how a dashboard lies.
    expect(d.total).toBe(2);
    expect(d.unattributed).toBe(1);
  });
});

describe('ticket dashboard — filters', () => {
  it('filters by brand, city and restaurant using the resolved branch', async () => {
    const tickets = [ticket({ store: 'st1' }), ticket({ store: 'st2' }), ticket({ store: 'st2' })];
    mockData({ tickets, stores: STORES, users: USERS });
    expect((await run({ ...emptyComplaintFilters, brand: 'br2' })).total).toBe(2);

    mockData({ tickets, stores: STORES, users: USERS });
    expect((await run({ ...emptyComplaintFilters, city: 'Khobar' })).total).toBe(1);

    mockData({ tickets, stores: STORES, users: USERS });
    expect((await run({ ...emptyComplaintFilters, store: 'st2' })).total).toBe(2);
  });

  /*
   * WHOSE TICKETS (owner, 2026-09-16).
   *
   * The rest of this bar narrows by WHERE a complaint came from; the agent
   * filter narrows by who owns it. The distinction that matters, and the one a
   * naive implementation gets wrong, is that "All agents" and "Unassigned" are
   * different questions: work nobody has picked up is a real thing to go
   * looking for, and folding it into the default hides it.
   */
  it('narrows to one agent', async () => {
    const tickets = [
      ticket({ assigned_agent: 'u1' }),
      ticket({ assigned_agent: 'u2' }),
      ticket({ assigned_agent: null }),
    ];
    mockData({ tickets, stores: STORES, users: USERS });
    expect((await run({ ...emptyComplaintFilters, agent: 'u1' })).total).toBe(1);
  });

  it('treats Unassigned as its own filter, not as everybody', async () => {
    const tickets = [
      ticket({ assigned_agent: 'u1' }),
      ticket({ assigned_agent: null }),
      ticket({ assigned_agent: null }),
    ];
    mockData({ tickets, stores: STORES, users: USERS });
    expect((await run({ ...emptyComplaintFilters, agent: UNASSIGNED_AGENT })).total).toBe(2);
  });

  it('counts everybody when no agent is chosen', async () => {
    const tickets = [ticket({ assigned_agent: 'u1' }), ticket({ assigned_agent: null })];
    mockData({ tickets, stores: STORES, users: USERS });
    expect((await run(emptyComplaintFilters)).total).toBe(2);
  });

  it('composes with the location filters — one question, not three', async () => {
    const tickets = [
      ticket({ store: 'st1', assigned_agent: 'u1' }),
      ticket({ store: 'st2', assigned_agent: 'u1' }),
      ticket({ store: 'st1', assigned_agent: 'u2' }),
    ];
    mockData({ tickets, stores: STORES, users: USERS });
    expect((await run({ ...emptyComplaintFilters, agent: 'u1', store: 'st1' })).total).toBe(1);
  });

  it('offers every agent as an option, not just those with tickets in range', async () => {
    // Otherwise the filter removes itself: an agent with nothing this month
    // cannot be selected, so "why does this person have no tickets?" becomes
    // unanswerable.
    mockData({ tickets: [ticket({ assigned_agent: 'u1' })], stores: STORES, users: USERS });
    const d = await run(emptyComplaintFilters);
    expect(d.agentOptions.map((a) => a.id)).toContain('u2');
  });

  /*
   * THE WINDOW IS A BUSINESS DAY, not a calendar day (owner, 2026-09-30).
   *
   * This used to assert `T00:00:00` -> `T23:59:59`, which was wrong at BOTH
   * edges: it counted the early hours of the opening day, which belong to the
   * night before, and cut off the tail after midnight, which is the busiest
   * part of a restaurant's evening. The symptom was never an error — just a
   * total that was quietly short.
   */
  it('sends a BUSINESS-day window: 08:00 on the first day to 04:00 after the last', async () => {
    mockData({ tickets: [], stores: STORES, users: USERS });
    await run({ ...emptyComplaintFilters, from: '2026-01-01', to: '2026-07-31' });

    const ticketsQuery = request.mock.calls
      .map((c) => c[0] as { collection: string; opts: { filter?: Record<string, unknown> } })
      .find((q) => q.collection === 'tickets');
    const window = {
      _gte: '2026-01-01T08:00:00+03:00',
      // 04:00 the NEXT morning — a ticket raised at 01:00 on 01/08 belongs to
      // 31/07's night and must still be inside the range.
      _lte: '2026-08-01T04:00:00+03:00',
    };
    expect(ticketsQuery?.opts.filter).toEqual({
      _or: [
        { complaint_date: window },
        { _and: [{ complaint_date: { _null: true } }, { date_created: window }] },
      ],
    });
  });

  /*
   * THE IMPORT DAY (owner, 2026-10-05). 7,912 historical tickets were imported
   * with one creation stamp, so a `date_created` window counted nine months of
   * history as "today" and showed none of it on the months it describes. The
   * dashboard asks when the complaint HAPPENED, and dates its trend by it too.
   */
  it('windows and dates tickets by complaint_date, not by when they were imported', async () => {
    mockData({
      tickets: [
        ticket({
          id: 'imported',
          date_created: '2026-10-05T09:00:00Z',
          complaint_date: '2026-02-14T19:00:00Z',
        }),
      ],
      stores: STORES,
      users: USERS,
    });
    const d = await run({ ...emptyComplaintFilters, from: '2026-02-01', to: '2026-02-28' });
    const ticketsQuery = request.mock.calls
      .map((c) => c[0] as { collection: string; opts: { filter?: Record<string, unknown> } })
      .find((q) => q.collection === 'tickets');
    expect(ticketsQuery?.opts.filter).not.toHaveProperty('date_created');
    expect(JSON.stringify(ticketsQuery?.opts.filter)).toContain('complaint_date');
    expect(d.rows[0]?.date).toBe('2026-02-14');
  });

  it('sends no date filter at all when the range is left open', async () => {
    mockData({ tickets: [], stores: STORES, users: USERS });
    await run();
    const ticketsQuery = request.mock.calls
      .map((c) => c[0] as { collection: string; opts: { filter?: unknown } })
      .find((q) => q.collection === 'tickets');
    expect(ticketsQuery?.opts.filter).toBeUndefined();
  });
});

describe('ticket dashboard — status, satisfaction and agents', () => {
  it('counts open work and SLA-breached tickets separately', async () => {
    mockData({
      tickets: [
        ticket({ status: 'new' }),
        ticket({ status: 'pending' }),
        ticket({ status: 'closed' }),
        // Unanswered and past its due time — the "in trouble" signal that
        // stands in for his Escalated status.
        ticket({
          status: 'open',
          first_responded_at: null,
          first_response_due_at: iso('2026-07-14T09:00:00Z'),
        }),
      ],
      stores: STORES,
      users: USERS,
    });
    const d = await run();
    expect(d.open).toBe(3);
    expect(d.closed).toBe(1);
    expect(d.overdue).toBe(1);
  });

  it('breaks status down into the two ticket states only', async () => {
    // Owner, 2026-10-07: pending and solved, throughout. Stored rows keep the
    // retired spellings, so they must fold in rather than show as their own bars.
    mockData({
      tickets: [
        ticket({ status: 'new' }),
        ticket({ status: 'open' }),
        ticket({ status: 'pending' }),
        ticket({ status: 'closed' }),
        ticket({ status: 'resolved' }),
      ],
      stores: STORES,
      users: USERS,
    });
    const d = await run();
    expect(d.byStatus.rows.map((r) => [r.key, r.count])).toEqual([
      ['pending', 3],
      ['solved', 2],
    ]);
    expect(new Set(d.rows.map((r) => r.status))).toEqual(new Set(['pending', 'solved']));
  });

  it('rates satisfaction over CHATS the customer rated, not over tickets', async () => {
    mockData({
      tickets: [
        ticket({ status: 'closed', conversation: 'c1' }),
        ticket({ status: 'closed', conversation: 'c2' }),
        ticket({ status: 'closed', conversation: null }),
      ],
      stores: STORES,
      users: USERS,
      csat: [
        { id: 'r1', score: 5, conversation: 'c1' },
        { id: 'r2', score: 2, conversation: 'c2' },
      ],
      /* The board counts ratings against the chats it can SEE, so the rated
         conversations have to exist in this fixture — otherwise the denominator
         is empty and the assertion below would pass for the wrong reason. */
      conversations: [
        { id: 'c1', status: 'solved', assigned_agent: 'u1' },
        { id: 'c2', status: 'solved', assigned_agent: 'u1' },
      ],
    });
    const d = await run();
    expect(d.closed).toBe(3);
    /*
     * THE DENOMINATOR IS CHATS (owner, 2026-09-14).
     *
     * This asserted satisfaction over CLOSED TICKETS. Production then showed
     * why that was wrong: three real customer ratings and exactly one ticket —
     * open — so the tile read "No ratings yet" while customers had plainly
     * rated. A CSAT answer belongs to the conversation it was given on,
     * whether or not anybody raised a ticket from it.
     *
     * Both ratings here are on conversations the board can see, so both count;
     * the ticket that carries no conversation is irrelevant to this number.
     */
    expect(d.rated).toBe(2);
    expect(d.satisfied).toBe(1);
    expect(d.satisfiedPct).toBe(50);
    /*
     * THE MEAN, over the same chats as the count beside it.
     *
     * The tile led with `satisfiedPct` alone — the share scoring 4 or 5 — which
     * is true and nearly unreadable: it hides the denominator and flattens a 5
     * and a 4 into one thing. Production's three ratings (4, 4, 2) read as
     * "67%", which tells nobody what customers actually said. 5 and 2 average
     * to 3.5, and that is the number people mean when they ask how the ratings
     * look.
     */
    expect(d.avgScore).toBe(3.5);
    // The health strip is still a TICKET composition and must keep summing.
    expect(d.health.closedUnrated).toBe(1);
  });

  it('reports null satisfaction rather than 0% when nothing was rated', async () => {
    mockData({ tickets: [ticket({ status: 'closed' })], stores: STORES, users: USERS });
    const d = await run();
    expect(d.satisfiedPct).toBeNull();
    // Null, never 0: an unrated desk has no average, and printing "0.0 / 5"
    // would accuse the team of the worst possible score.
    expect(d.avgScore).toBeNull();
  });

  it('builds the agent table with solved rate, time to close and cost', async () => {
    mockData({
      tickets: [
        ticket({
          assigned_agent: 'u1',
          status: 'closed',
          date_created: iso('2026-07-01T00:00:00Z'),
          closed_at: iso('2026-07-01T04:00:00Z'),
          coupon_value: 30,
        }),
        ticket({ assigned_agent: 'u1', status: 'open', coupon_value: 0 }),
      ],
      stores: STORES,
      users: USERS,
    });
    const d = await run();
    const a = d.agents.find((x) => x.id === 'u1')!;
    expect(a.name).toBe('Amjad');
    expect(a.logged).toBe(2);
    expect(a.solved).toBe(1);
    expect(a.open).toBe(1);
    expect(a.solvedPct).toBe(50);
    expect(a.avgHoursToClose).toBe(4);
    // No per-agent money: it was the same ticket-side sum, cut by agent.
  });

  it('keeps unassigned tickets visible instead of hiding them from the table', async () => {
    mockData({ tickets: [ticket({ assigned_agent: null })], stores: STORES, users: USERS });
    const d = await run();
    expect(d.agents.map((a) => a.name)).toContain('Unassigned');
  });
});

describe('ticket dashboard — breakdowns', () => {
  it('ranks each breakdown biggest first and ignores blanks', async () => {
    mockData({
      tickets: [
        ticket({ complaint_type: 'Late order', service_type: 'Delivery' }),
        ticket({ complaint_type: 'Late order', service_type: 'Delivery' }),
        ticket({ complaint_type: 'Missing item', service_type: null }),
      ],
      stores: STORES,
      users: USERS,
    });
    const d = await run();
    expect(d.byType.rows.map((r) => [r.label, r.count])).toEqual([
      ['Late order', 2],
      ['Missing item', 1],
    ]);
    // The null service type is not a category called "".
    expect(d.byServiceType.rows).toEqual([{ key: 'Delivery', label: 'Delivery', count: 2 }]);
  });

  it('offers filter options from the store master, not from what happens to have tickets', async () => {
    mockData({ tickets: [ticket({ store: 'st1' })], stores: STORES, users: USERS });
    const d = await run();
    // st2 has no tickets yet but must still be filterable — otherwise you
    // cannot ask "did this branch have any?".
    expect(d.storeOptions.map((s) => s.name)).toEqual([
      'LCP-002 Dhahran Mall',
      'PSK-014 Doha Plaza',
    ]);
    expect(d.brandOptions.map((b) => b.name)).toEqual(['Casa Pasta', 'Pasketti']);
    expect(d.cityOptions).toEqual(['Dammam', 'Khobar']);
  });
});

describe('ticket dashboard — the dimensions his dashboard slices by', () => {
  it('breaks down by area manager and by agent', async () => {
    mockData({
      tickets: [
        ticket({ store: 'st1', assigned_agent: 'u1' }),
        ticket({ store: 'st1', assigned_agent: null }),
        ticket({ store: 'st2', assigned_agent: 'u1' }),
      ],
      stores: STORES,
      users: USERS,
    });
    const d = await run();
    // st2 has no area manager, so only st1's two tickets carry an area.
    expect(d.byArea.rows).toEqual([{ key: 'Aly', label: 'Aly', count: 2 }]);
    expect(d.byAgent.rows.map((r) => [r.label, r.count])).toEqual([
      ['Amjad', 2],
      ['Unassigned', 1],
    ]);
  });

  it('filters by area manager', async () => {
    mockData({
      tickets: [ticket({ store: 'st1' }), ticket({ store: 'st2' })],
      stores: STORES,
      users: USERS,
    });
    expect((await run({ ...emptyComplaintFilters, area: 'Aly' })).total).toBe(1);
  });

  it('never asks Directus for a customer phone number', async () => {
    // The dashboard reports on where tickets come from, not on who made
    // them. It displayed no number and now filters on none, so pulling one into
    // an aggregate payload would be collecting data for nothing.
    mockData({ tickets: [ticket({})], stores: STORES, users: USERS });
    await run();
    // `request` receives the built query, so this checks what actually goes to
    // Directus rather than what the component thinks it asked for.
    const asked = JSON.stringify(request.mock.calls);
    expect(asked).toContain('tickets');
    expect(asked).not.toContain('contact.phone');
  });

  it('offers area options from the store master', async () => {
    mockData({ tickets: [], stores: STORES, users: USERS });
    const d = await run();
    expect(d.areaOptions).toEqual(['Aly']);
  });
});

describe('ticket dashboard — chat performance', () => {
  const CONVERSATIONS = [
    { id: 'c1', status: 'open', assigned_agent: 'u1' },
    { id: 'c2', status: 'closed', assigned_agent: 'u1' },
    { id: 'c3', status: 'open', assigned_agent: null },
  ];

  it('reports offered / answered / timed-out and the average wait per agent', async () => {
    mockData({
      tickets: [],
      stores: STORES,
      users: USERS,
      conversations: CONVERSATIONS,
      routing: [
        { id: 'r1', agent: 'u1', outcome: 'answered', seconds_held: 60 },
        { id: 'r2', agent: 'u1', outcome: 'answered', seconds_held: 120 },
        { id: 'r3', agent: 'u1', outcome: 'missed', seconds_held: 30 },
      ],
      messages: [{ sender_user: 'u1', count: 7 }],
    });
    const d = await run();
    const a = d.chatAgents.find((x) => x.id === 'u1')!;
    expect(a.offered).toBe(3);
    expect(a.answered).toBe(2);
    expect(a.missed).toBe(1);
    // Only ANSWERED events count toward the wait — a timed-out offer says
    // nothing about how long that agent made the customer wait.
    expect(a.avgWaitMinutes).toBe(1.5);
    expect(a.messages).toBe(7);
    expect(a.chatsHandled).toBe(2);
    expect(a.chatsSolved).toBe(1);
  });

  it('reads the alternate Directus aggregate shape for message counts', async () => {
    mockData({
      tickets: [],
      stores: STORES,
      users: USERS,
      conversations: CONVERSATIONS,
      messages: [{ group: { sender_user: 'u1' }, count: { '*': 12 } }],
    });
    const d = await run();
    expect(d.chatAgents.find((x) => x.id === 'u1')?.messages).toBe(12);
  });

  it('survives an aggregate the server refuses rather than blanking the page', async () => {
    mockData({ stores: STORES, users: USERS, conversations: CONVERSATIONS, fail: ['messages'] });
    const d = await run();
    expect(d.chatAgents.find((x) => x.id === 'u1')?.messages).toBe(0);
    expect(d.chatAgents.find((x) => x.id === 'u1')?.chatsHandled).toBe(2);
  });

  it('carries each agent chat workload onto the tickets table too', async () => {
    mockData({
      tickets: [ticket({ assigned_agent: 'u1' })],
      stores: STORES,
      users: USERS,
      conversations: CONVERSATIONS,
    });
    const d = await run();
    const a = d.agents.find((x) => x.id === 'u1')!;
    expect(a.chatsOpen).toBe(1);
    expect(a.chatsSolved).toBe(1);
  });
});

describe('ticket dashboard — service health composition', () => {
  it('splits the range into satisfied / unsatisfied / unrated / open / overdue', async () => {
    mockData({
      tickets: [
        ticket({ status: 'closed', conversation: 'c1' }),
        ticket({ status: 'closed', conversation: 'c2' }),
        ticket({ status: 'closed', conversation: null }),
        ticket({ status: 'open' }),
        ticket({
          status: 'open',
          first_responded_at: null,
          first_response_due_at: iso('2026-07-14T09:00:00Z'),
        }),
      ],
      stores: STORES,
      users: USERS,
      csat: [
        { id: 'r1', score: 5, conversation: 'c1' },
        { id: 'r2', score: 1, conversation: 'c2' },
      ],
    });
    const d = await run();
    expect(d.health.closedSatisfied).toBe(1);
    expect(d.health.closedUnsatisfied).toBe(1);
    expect(d.health.closedUnrated).toBe(1);
    // The overdue one is NOT double-counted as plain open — the strip has to
    // add up to the total or it is not a composition.
    expect(d.health.openNotOverdue).toBe(1);
    expect(d.health.overdue).toBe(1);
    const sum =
      d.health.closedSatisfied +
      d.health.closedUnsatisfied +
      d.health.closedUnrated +
      d.health.openNotOverdue +
      d.health.overdue;
    expect(sum).toBe(d.total);
  });

  it('averages the customer wait across every answered conversation', async () => {
    mockData({
      tickets: [],
      stores: STORES,
      users: USERS,
      routing: [
        { id: 'r1', agent: 'u1', outcome: 'answered', seconds_held: 30 },
        { id: 'r2', agent: 'u2', outcome: 'answered', seconds_held: 90 },
        { id: 'r3', agent: 'u2', outcome: 'missed', seconds_held: 300 },
      ],
    });
    const d = await run();
    expect(d.health.chatsAnswered).toBe(2);
    expect(d.health.avgChatWaitMinutes).toBe(1);
  });
});

describe('ticket dashboard — unsolved work per agent', () => {
  it('ranks who is holding open tickets, not who logged the most', async () => {
    mockData({
      tickets: [
        // Amjad logs a lot but finishes everything.
        ticket({ assigned_agent: 'u1', status: 'closed' }),
        ticket({ assigned_agent: 'u1', status: 'closed' }),
        ticket({ assigned_agent: 'u1', status: 'closed' }),
        // Sara logs less but is sitting on two.
        ticket({ assigned_agent: 'u2', status: 'open' }),
        ticket({ assigned_agent: 'u2', status: 'pending' }),
      ],
      stores: STORES,
      users: [...USERS, { id: 'u2', first_name: 'Sara', last_name: null, email: 's@x.com' }],
    });
    const d = await run();
    // The busiest agent leads "by agent"...
    expect(d.byAgent.rows[0]?.label).toBe('Amjad');
    // ...but is absent from the unsolved list entirely, which is the point.
    expect(d.byOpenAgent.rows).toEqual([{ key: 'u2', label: 'Sara', count: 2 }]);
    expect(d.open).toBe(2);
  });

  it('leaves the unsolved list empty when everything is closed', async () => {
    mockData({
      tickets: [ticket({ status: 'closed' }), ticket({ status: 'resolved' })],
      stores: STORES,
      users: USERS,
    });
    const d = await run();
    expect(d.byOpenAgent.rows).toEqual([]);
  });

  it('names unassigned open tickets rather than dropping them', async () => {
    mockData({
      tickets: [ticket({ assigned_agent: null, status: 'open' })],
      stores: STORES,
      users: USERS,
    });
    const d = await run();
    expect(d.byOpenAgent.rows).toEqual([{ key: '', label: 'Unassigned', count: 1 }]);
  });

  it('does not cap the unsolved list — every agent holding work must show', async () => {
    const users = Array.from({ length: 14 }, (_, i) => ({
      id: `a${i}`,
      first_name: `Agent${i}`,
      last_name: null,
      email: null,
    }));
    mockData({
      tickets: users.map((u) => ticket({ assigned_agent: u.id, status: 'open' })),
      stores: STORES,
      users,
    });
    const d = await run();
    // The ranked "by agent" cut still tops out (12, matching his); the chase
    // list does not — and it reports how many it hid.
    expect(d.byAgent.rows).toHaveLength(12);
    expect(d.byAgent.distinct).toBe(14);
    expect(d.byOpenAgent.rows).toHaveLength(14);
  });
});

/*
 * YIJI VS NON-YIJI FOLLOWS THE FILTERS (owner, 2026-10-26).
 *
 * The card counted the whole customer base whatever the dashboard was set to,
 * so a filtered dashboard showed it unchanged beside numbers that had all moved.
 * The metrics now carry the customers behind the tickets in view.
 */
describe('ticket dashboard — customers behind the tickets', () => {
  const yiji = { id: 'c1', external_customer_id: 'Y-77' };
  const walkIn = { id: 'c2', external_customer_id: null };
  const blankId = { id: 'c3', external_customer_id: '  ' };

  it('counts each customer once, split by app account', async () => {
    const tickets = [
      ticket({ contact: yiji }),
      ticket({ contact: yiji }),
      ticket({ contact: walkIn }),
      ticket({ contact: blankId }),
      ticket({ contact: null }),
    ];
    mockData({ tickets, stores: STORES, users: USERS });
    expect((await run()).customers).toEqual({ total: 3, withYiji: 1 });
  });

  it('narrows with the dashboard filters', async () => {
    const tickets = [
      ticket({ store: 'st1', contact: yiji }),
      ticket({ store: 'st2', contact: walkIn }),
    ];
    mockData({ tickets, stores: STORES, users: USERS });
    expect((await run({ ...emptyComplaintFilters, brand: 'br2' })).customers).toEqual({
      total: 1,
      withYiji: 0,
    });
  });

  it('asks for the contact id and Yiji id only, never the phone', async () => {
    mockData({ tickets: [ticket({ contact: yiji })], stores: STORES, users: USERS });
    await run();
    const ticketRead = request.mock.calls
      .map(([q]) => q as { collection?: string; opts?: { fields?: string[] } })
      .find((q) => q.collection === 'tickets');
    expect(ticketRead?.opts?.fields).toEqual(
      expect.arrayContaining(['contact.id', 'contact.external_customer_id']),
    );
    expect(ticketRead?.opts?.fields).not.toContain('contact.phone');
  });
});
