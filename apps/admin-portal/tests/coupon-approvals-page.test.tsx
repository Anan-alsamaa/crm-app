import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import React from 'react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown> & { defaultValue?: string }) => {
      let s = (o?.defaultValue ?? k) as string;
      if (o) {
        for (const [key, val] of Object.entries(o)) {
          if (key === 'defaultValue') continue;
          s = s.replace(new RegExp(`{{\\s*${key}\\s*}}`, 'g'), String(val));
        }
      }
      return s;
    },
    i18n: { language: 'en', changeLanguage: vi.fn(), dir: () => 'ltr' },
  }),
}));
/**
 * A supervisor: signed in, and holding the coupon privilege.
 *
 * Deciding a coupon is a money decision and has its own privilege now, so the
 * page asks before it offers Approve / Edit / Reject. `couponPrivilege` is a
 * variable so one test below can take it away and assert the row goes quiet.
 */
const couponPrivilege = vi.hoisted(() => ({ granted: true }));
vi.mock('../src/lib/auth/AuthContext.js', () => ({
  useAuth: () => ({
    user: { id: 'sup-1', first_name: 'Nadia' },
    can: (priv: string) => (priv === 'approve_coupons' ? couponPrivilege.granted : true),
  }),
}));

const api = vi.hoisted(() => ({
  useCouponApprovals: vi.fn(),
  useDecideCoupon: vi.fn(),
  useSaveCouponTerms: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
  useRetryCouponDelivery: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
  useEditApprovedCoupon: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
}));
vi.mock('../src/features/coupon-approvals/api.js', () => api);
/* Coupons not under maintenance here (the switch is its own test). */
vi.mock('../src/features/coupon-approvals/maintenance.js', () => ({
  useCouponsUnderMaintenance: () => false,
  assertCouponsOpen: async () => {},
}));
/* Edit-after-approval links (owner, 2026-10-27): none in these tests. */
vi.mock('../src/features/coupon-approvals/replacements.js', () => ({
  useCouponReplacements: () => ({ data: new Map() }),
  useReplaceCoupon: () => ({ mutate: vi.fn(), isPending: false }),
}));
/* THE PAGE NEVER CALLS YIJI (incident 2026-10-26). Every commerce-client
   method is a recorded spy, so any call from the card would show up here. */
const commerceCalls = vi.hoisted(() => [] as string[]);
vi.mock('../src/lib/commerce-client.js', () => ({
  commerce: new Proxy(
    {},
    {
      get: (_t, key) =>
        typeof key === 'symbol' || key === 'then'
          ? undefined
          : (..._args: unknown[]) => {
              commerceCalls.push(String(key));
              return Promise.resolve(null);
            },
    },
  ),
}));

import { CouponApprovalsPage } from '../src/features/coupon-approvals/CouponApprovalsPage.js';

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return render(<CouponApprovalsPage />, { wrapper: Wrapper });
}

const pending = {
  id: 'ca1',
  coupon_code: 'SORRY10',
  coupon_type: 'Private',
  coupon_value: 25,
  total_discount_limit: '100.00000',
  coupon_percent: null,
  compensation: 'Compensated',
  reason: 'Two items missing from a 4-item order.',
  status: 'pending' as const,
  decided_at: null,
  decision_note: null,
  date_created: '2026-08-13T10:00:00.000Z',
  ticket: { id: 't1', subject: 'Missing item', complaint_type: 'Missing item' },
  /* Stored as Yiji sends it. The card must RENDER it canonically — see the
     assertion below, and [[phone-one-canonical-form]]. */
  contact: { id: 'k1', name: 'Saad Al-Harbi', phone: '+966545808075' },
  requested_by: { id: 'a1', first_name: 'Sara', email: 's@yiji.test' },
  decided_by: null,
};

const mutate = vi.fn();

beforeEach(() => {
  couponPrivilege.granted = true;
  mutate.mockReset();
  api.useCouponApprovals.mockReturnValue({ data: [pending], isLoading: false });
  api.useDecideCoupon.mockReturnValue({ mutate, isPending: false });
});

/**
 * Open a request's detail.
 *
 * Requests render COLLAPSED — a queue of twenty full-height cards was a page
 * nobody could compare across — so anything below the summary line has to be
 * asked for. The summary itself is the toggle.
 */
async function expandFirst(user: ReturnType<typeof userEvent.setup>) {
  // The summary line IS the toggle, and it is named after the ticket.
  await user.click(screen.getByRole('button', { name: /Missing item/ }));
}

describe('CouponApprovalsPage', () => {
  it('opened for one coupon (?code=), it shows All statuses filtered to that code', () => {
    window.history.pushState({}, '', '/coupon-approvals?code=OPS-ONE');
    api.useCouponApprovals.mockReturnValue({
      data: [
        { ...pending, id: 'x1', coupon_code: 'OPS-ONE', status: 'assigned' },
        { ...pending, id: 'x2', coupon_code: 'OPS-TWO' },
      ],
      isLoading: false,
    });
    renderPage();
    window.history.pushState({}, '', '/');
    expect(api.useCouponApprovals).toHaveBeenCalledWith('all');
    expect(screen.getByDisplayValue('OPS-ONE')).toBeInTheDocument();
    expect(screen.queryByText(/OPS-TWO/)).toBeNull();
  });

  it('opens on what is still waiting, not on settled history', () => {
    renderPage();
    // The supervisor's live question is "what am I holding up".
    expect(api.useCouponApprovals).toHaveBeenCalledWith('pending');
    expect(screen.getByRole('button', { name: 'pending' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('summarises every request in one line, before anything is opened', () => {
    renderPage();
    // What a supervisor triages on: what it is, what it costs, where it went,
    // who asked and when.
    expect(screen.getByText('Missing item')).toBeInTheDocument();
    expect(screen.getByText(/25/)).toBeInTheDocument();
    // Two: the status pill on the row, and the filter tab above it.
    expect(screen.getAllByText('pending').length).toBeGreaterThan(0);
    // The full terms stay behind the click.
    expect(screen.queryByText('SORRY10')).toBeNull();
  });

  it('says on the collapsed row whether the coupon goes to the Yiji app', () => {
    api.useCouponApprovals.mockReturnValue({
      data: [
        pending,
        { ...pending, id: 'ca2', ticket: { ...pending.ticket, id: 't2' }, delivery_excluded: true },
      ],
      isLoading: false,
    });
    renderPage();
    // Readable without opening either card.
    expect(screen.getByText('Send on app: Yes')).toBeInTheDocument();
    expect(screen.getByText('Send on app: No')).toBeInTheDocument();
  });

  it('shows everything needed to decide once the row is opened', async () => {
    const user = userEvent.setup();
    renderPage();
    await expandFirst(user);
    expect(screen.getByText('SORRY10')).toBeInTheDocument();
    expect(screen.getByText(/25/)).toBeInTheDocument();
    // Twice now: the requester on the summary line, and again in the detail.
    expect(screen.getAllByText('Sara').length).toBeGreaterThan(0);
    // Name AND phone now, so a supervisor can read the number back on a call
    // without opening the ticket.
    expect(screen.getByText(/Saad Al-Harbi/)).toBeInTheDocument();
    /* CANONICAL, not raw: every number in this CRM reads `05XXXXXXXX`, and a
       supervisor reading one back on a call should not be the one place that
       shows Yiji's `+966` form. */
    /* getAll, not get: this row has no order, so the number now appears twice —
       once on the customer line and once in the "we will try Yiji with this
       number" notice. The assertion is that it is rendered CANONICALLY, which
       either occurrence proves. */
    expect(screen.getAllByText(/0545808075/).length).toBeGreaterThan(0);
    // The agent's own words. Deciding without them is guessing.
    expect(screen.getAllByText(/Two items missing/).length).toBeGreaterThan(0);
  });

  /* Owner, 2026-10-07: the description and the reason are usually the same
     text, and the card printed it twice. Once, in the reason box. */
  it('shows the reason once, not the ticket description as well', async () => {
    const text = 'The customer ordered naan bread but received rice instead.';
    api.useCouponApprovals.mockReturnValue({
      data: [{ ...pending, reason: text, ticket: { ...pending.ticket, description: text } }],
      isLoading: false,
    });
    const user = userEvent.setup();
    renderPage();
    await expandFirst(user);
    expect(screen.getAllByText(text)).toHaveLength(1);
    expect(screen.queryByText('Ticket description')).toBeNull();
  });

  it('falls back to the ticket description when the agent gave no reason', async () => {
    api.useCouponApprovals.mockReturnValue({
      data: [
        { ...pending, reason: null, ticket: { ...pending.ticket, description: 'From the ticket' } },
      ],
      isLoading: false,
    });
    const user = userEvent.setup();
    renderPage();
    await expandFirst(user);
    expect(screen.getByText('From the ticket')).toBeInTheDocument();
  });

  /* EMA-57 (operations, 2026-10-07): where the complaint came in, from the
     ticket the agent filed. */
  it('shows the ticket source the agent set on the ticket', async () => {
    api.useCouponApprovals.mockReturnValue({
      data: [{ ...pending, ticket: { ...pending.ticket, complaint_source: 'Comp. WhatsApp' } }],
      isLoading: false,
    });
    const user = userEvent.setup();
    renderPage();
    await expandFirst(user);
    expect(screen.getByText('Ticket source')).toBeInTheDocument();
    expect(screen.getByText('Comp. WhatsApp')).toBeInTheDocument();
  });

  it('labels a late-order coupon, which has no ticket, by its source', async () => {
    api.useCouponApprovals.mockReturnValue({
      data: [{ ...pending, ticket: null, order_id: '1330455' }],
      isLoading: false,
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getAllByRole('button', { expanded: false })[0]!);
    expect(screen.getByText('Late orders')).toBeInTheDocument();
  });

  it('offers no decision to a role without the coupon privilege', () => {
    // Approving is the last gate before a customer is promised money, so it is
    // its own privilege rather than something everyone who can SEE the queue
    // inherits. The route already requires it; this is the second lock, so a
    // change that surfaces the queue read-only somewhere cannot quietly hand
    // out the buttons with it.
    couponPrivilege.granted = false;
    renderPage();

    expect(screen.queryByText('Approve')).toBeNull();
    expect(screen.queryByText('Reject')).toBeNull();
    expect(screen.queryByText('Edit')).toBeNull();
  });

  it('approves in a single click', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    expect(mutate).toHaveBeenCalledWith(
      expect.objectContaining({ approve: true, supervisorId: 'sup-1' }),
      expect.anything(),
    );
  });

  it('says out loud that approving issues the coupon', async () => {
    const user = userEvent.setup();
    renderPage();
    await expandFirst(user);
    expect(screen.getByText('Approving puts the coupon on the ticket.')).toBeInTheDocument();
  });

  it('will not reject without a reason', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: 'Reject' }));
    // An agent told only "no" cannot answer the customer who is still waiting.
    const confirm = screen.getByRole('button', { name: 'Reject' });
    expect(confirm).toBeDisabled();
    expect(mutate).not.toHaveBeenCalled();
  });

  it('rejects once a reason is given, and carries it', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: 'Reject' }));
    // Named, not "the textbox": the page has a search field of its own now.
    await user.type(screen.getByPlaceholderText(/why/i), 'Value exceeds the order total.');
    await user.click(screen.getByRole('button', { name: 'Reject' }));
    expect(mutate).toHaveBeenCalledWith(
      expect.objectContaining({ approve: false, note: 'Value exceeds the order total.' }),
      expect.anything(),
    );
  });

  it('offers no decision on a request already settled', async () => {
    api.useCouponApprovals.mockReturnValue({
      data: [
        {
          ...pending,
          status: 'rejected',
          decided_at: '2026-08-13T11:00:00.000Z',
          decision_note: 'Value exceeds the order total.',
          decided_by: { id: 'sup-1', first_name: 'Nadia', email: null },
        },
      ],
      isLoading: false,
    });
    const user = userEvent.setup();
    renderPage();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    // ...and shows who decided and why, so it stays answerable.
    await expandFirst(user);
    expect(
      screen.getByText(/Decided by Nadia: Value exceeds the order total./),
    ).toBeInTheDocument();
  });

  /* Owner, 2026-10-07: "Why" read oddly for what is the description, and it
     was squeezed into one column. */
  it('edits the description under that name, on a full row', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const field = screen.getByLabelText('Description');
    expect(field).toHaveValue(pending.reason);
    expect(screen.queryByLabelText('Why')).toBeNull();
    expect(field.closest('[class~="lg:col-span-3"]')).not.toBeNull();
  });

  it('will not save amended terms without a reason for the change', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: 'Edit' }));

    // Changing what an agent asked for silently leaves them with a different
    // number and no explanation, and leaves an auditor with a changed record
    // and no account of the change.
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();

    await user.type(
      screen.getByLabelText(/reason for the change/i),
      'Above the limit for one item.',
    );
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('closes the editor once the terms are saved, so Save cannot be pressed twice', async () => {
    const saveMutate = vi.fn((_input, opts?: { onSuccess?: () => void }) => opts?.onSuccess?.());
    api.useSaveCouponTerms.mockReturnValue({ mutate: saveMutate, isPending: false });
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    await user.type(screen.getByLabelText(/reason for the change/i), 'Reduced to the standard.');

    // Change something, or there is nothing to save.
    const amount = screen.getByLabelText(/coupon value/i);
    await user.clear(amount);
    await user.type(amount, '10');

    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(saveMutate).toHaveBeenCalled();
    // The reason rides WITH the change, in one write.
    expect(saveMutate.mock.calls[0]![0].edits.decision_note).toBe('Reduced to the standard.');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  /* Owner, 2026-10-11: Edit lets the admin change the ORDER number and the
     COUPON CODE too (the code is normalised to Yiji's upper-case form). */
  it('edits the order number and the coupon code', async () => {
    const saveMutate = vi.fn((_input, opts?: { onSuccess?: () => void }) => opts?.onSuccess?.());
    api.useSaveCouponTerms.mockReturnValue({ mutate: saveMutate, isPending: false });
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    await user.type(screen.getByLabelText(/reason for the change/i), 'Wrong order number.');
    const code = screen.getByLabelText('Coupon code');
    await user.clear(code);
    await user.type(code, 'ops-new 123');
    const order = screen.getByLabelText(/yiji order|restaurant order no\./i);
    await user.clear(order);
    await user.type(order, '1340000');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    const edits = saveMutate.mock.calls[0]![0].edits;
    expect(edits.coupon_code).toBe('OPS-NEW123');
    expect(edits.order_id).toBe('1340000');
  });

  /* OPS-SGVAVXW6 (2026-10-07): 56 SAR asked for, a supervisor typed 28 into a
     free "Maximum discount" box, the save wrote the cap alone, and the record
     then failed its own terms check — Approve stayed disabled with no word why. */
  describe('an amount coupon whose ceiling is the amount (OPS-SGVAVXW6)', () => {
    const stuck = {
      ...pending,
      discount_category: 'Amount',
      coupon_value: 56,
      max_discount: '28.00000',
    };

    it('says in words why Approve is disabled', async () => {
      api.useCouponApprovals.mockReturnValue({ data: [stuck], isLoading: false });
      const user = userEvent.setup();
      renderPage();
      await expandFirst(user);
      expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
      expect(screen.getByRole('alert')).toHaveTextContent(/maximum discount is below/i);
    });

    /* The total discount limit (owner, 2026-11-04): a waiting coupon with no
       limit, or one below its value, cannot be approved until it is typed. */
    it('will not approve a coupon without a total discount limit', async () => {
      api.useCouponApprovals.mockReturnValue({
        data: [{ ...pending, total_discount_limit: null }],
        isLoading: false,
      });
      const user = userEvent.setup();
      renderPage();
      await expandFirst(user);
      expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
      expect(screen.getByRole('alert')).toHaveTextContent(/total discount limit/i);
    });

    /* Owner, 2026-11-08: Yiji reads a missing type as General - never sent. */
    it('will not approve a coupon whose type is missing, and says why', async () => {
      api.useCouponApprovals.mockReturnValue({
        data: [{ ...pending, coupon_type: null }],
        isLoading: false,
      });
      const user = userEvent.setup();
      renderPage();
      await expandFirst(user);
      expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
      expect(screen.getByRole('alert')).toHaveTextContent(/coupon type is missing/i);
    });

    it('will not approve a Private Amount coupon whose limit is below its value', async () => {
      api.useCouponApprovals.mockReturnValue({
        data: [
          {
            ...pending,
            coupon_type: 'Private',
            discount_category: 'Amount',
            max_discount: 25,
            total_discount_limit: '10.00000',
          },
        ],
        isLoading: false,
      });
      const user = userEvent.setup();
      renderPage();
      await expandFirst(user);
      expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
      expect(screen.getByRole('alert')).toHaveTextContent(
        /cannot be less than one use of the coupon/i,
      );
    });

    it('offers no separate ceiling to type for an amount', async () => {
      const user = userEvent.setup();
      renderPage();
      await user.click(screen.getByRole('button', { name: 'Edit' }));
      expect(screen.queryByLabelText(/maximum discount/i)).toBeNull();
    });

    it('saves the ceiling WITH the amount, so the two can never disagree', async () => {
      const saveMutate = vi.fn();
      api.useSaveCouponTerms.mockReturnValue({ mutate: saveMutate, isPending: false });
      api.useCouponApprovals.mockReturnValue({
        data: [{ ...stuck, max_discount: '56.00000' }],
        isLoading: false,
      });
      const user = userEvent.setup();
      renderPage();
      await user.click(screen.getByRole('button', { name: 'Edit' }));
      await user.type(screen.getByLabelText(/reason for the change/i), 'One pasta only.');
      const amount = screen.getByLabelText(/coupon value/i);
      await user.clear(amount);
      await user.type(amount, '28');
      await user.click(screen.getByRole('button', { name: 'Save' }));
      expect(saveMutate.mock.calls[0]![0].edits).toMatchObject({
        coupon_value: 28,
        max_discount: 28,
      });
    });

    it('repairs an existing mismatch on the next save, even with the amount unchanged', async () => {
      const saveMutate = vi.fn();
      api.useSaveCouponTerms.mockReturnValue({ mutate: saveMutate, isPending: false });
      api.useCouponApprovals.mockReturnValue({ data: [stuck], isLoading: false });
      const user = userEvent.setup();
      renderPage();
      await user.click(screen.getByRole('button', { name: 'Edit' }));
      await user.type(screen.getByLabelText(/reason for the change/i), 'Keep 56.');
      await user.click(screen.getByRole('button', { name: 'Save' }));
      expect(saveMutate.mock.calls[0]![0].edits).toMatchObject({ max_discount: 56 });
      expect(saveMutate.mock.calls[0]![0].edits).not.toHaveProperty('coupon_value');
    });
  });

  it('says the queue is clear rather than showing an empty box', () => {
    api.useCouponApprovals.mockReturnValue({ data: [], isLoading: false });
    renderPage();
    expect(screen.getByText('Nothing waiting. The queue is clear.')).toBeInTheDocument();
  });

  it('can look back at what was already decided', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: 'approved' }));
    await waitFor(() => expect(api.useCouponApprovals).toHaveBeenCalledWith('approved'));
  });
});

describe('CouponApprovalsPage — did it actually reach the customer?', () => {
  /*
   * The decision and the delivery are different facts, and only one of them
   * puts a coupon in somebody's app. Yiji refuses with a reason
   * ("User already have this coupon") and the push records it rather than
   * retrying a settled answer — so without this on screen, a refused coupon
   * looks exactly like one the worker has not got to yet, and an agent tells a
   * customer about compensation that does not exist.
   */
  /* An order number, because Yiji attaches the coupon TO one — without it the
   * card correctly says delivery is impossible instead of reporting on it. */
  const approved = {
    ...pending,
    status: 'approved' as const,
    decided_at: '2026-08-24T10:00:00Z',
    ticket: { ...pending.ticket, order_id: '1187929' },
  };

  it('shows the Yiji reference once the coupon has actually been delivered', async () => {
    api.useCouponApprovals.mockReturnValue({
      data: [{ ...approved, yiji_coupon_user_id: '21117' }],
      isLoading: false,
    });
    const user = userEvent.setup();
    renderPage();
    await expandFirst(user);
    expect(screen.getByText(/delivered to yiji/i)).toBeInTheDocument();
    expect(screen.getByText(/21117/)).toBeInTheDocument();
  });

  it('says it is still waiting when nothing has been attempted', async () => {
    api.useCouponApprovals.mockReturnValue({ data: [approved], isLoading: false });
    const user = userEvent.setup();
    renderPage();
    await expandFirst(user);
    expect(screen.getByText(/waiting to be sent to yiji/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /try again/i })).not.toBeInTheDocument();
  });

  it("shows Yiji's own words when it refused, and offers the only action that helps", async () => {
    const retryMutate = vi.fn();
    api.useRetryCouponDelivery.mockReturnValue({ mutate: retryMutate, isPending: false });
    api.useCouponApprovals.mockReturnValue({
      data: [{ ...approved, yiji_push_error: 'User already have this coupon' }],
      isLoading: false,
    });
    const user = userEvent.setup();
    renderPage();
    await expandFirst(user);
    expect(screen.getByText(/user already have this coupon/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /try again/i }));
    expect(retryMutate).toHaveBeenCalledWith('ca1');
  });

  it('says nothing about delivery for a REJECTED coupon, which was never going', async () => {
    api.useCouponApprovals.mockReturnValue({
      data: [{ ...pending, status: 'rejected' as const, decided_at: '2026-08-24T10:00:00Z' }],
      isLoading: false,
    });
    const user = userEvent.setup();
    renderPage();
    await expandFirst(user);
    expect(screen.queryByText(/waiting to be sent to yiji/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/delivered to yiji/i)).not.toBeInTheDocument();
  });
});

describe('CouponApprovalsPage — how an order-less coupon can still be delivered', () => {
  /*
   * THIS BLOCK USED TO SAY "can never be delivered". That was wrong, and the
   * tests encoded the wrong belief (owner challenged it, 2026-10-01).
   *
   * There are TWO ways to reach the customer:
   *   1. `CreateCouponUserFromOrder` — attaches to an ORDER, resolves the
   *      customer from it. No order, no call.
   *   2. `AddCompensationCoupon` — grants to a USER, `orderId` nullable. The
   *      worker finds that user id from the phone via `GetfilteredCustomers`.
   *
   * So a phone is a real chance of delivery. Only a chance: a walk-in who has
   * never used the app resolves to nobody, and the coupon stays visibly owed.
   * The hard warning therefore belongs to the one case where NEITHER exists.
   */
  const noOrder = { ...pending, ticket: { ...pending.ticket, order_id: null } };
  /** Nothing to reach them by at all. */
  const noOrderNoPhone = { ...noOrder, contact: { ...pending.contact, phone: null } };

  it('warns BEFORE the decision when there is no order AND no phone', async () => {
    api.useCouponApprovals.mockReturnValue({ data: [noOrderNoPhone], isLoading: false });
    const user = userEvent.setup();
    renderPage();
    await expandFirst(user);
    expect(screen.getByText(/no customer phone on this request/i)).toBeInTheDocument();
  });

  /*
   * SILENT WHEN IT WILL WORK. The card used to carry a standing caveat on every
   * order-less coupon; the great majority deliver fine, and a warning that is
   * almost always wrong trains a supervisor to ignore the one that is not
   * (owner, 2026-10-01). The default mock answers "configured, exists".
   */
  /*
   * PROD INCIDENT (2026-10-26): the card asked Yiji for EVERY card - 378
   * lookups for the All tab, re-asked on refocus - until Yiji rate-limited us
   * and late orders went stale. Now the workers look each pending phone up
   * ONCE and store `yiji_customer_found`; the card only reads it.
   */
  it('never calls the commerce client (Yiji), opened or not, many cards or one', async () => {
    commerceCalls.length = 0;
    const many = Array.from({ length: 25 }, (_, i) => ({
      ...noOrder,
      id: `ca-${i}`,
      yiji_customer_found: i % 2 === 0 ? false : null,
    }));
    api.useCouponApprovals.mockReturnValue({ data: many, isLoading: false });
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getAllByRole('button', { name: /Missing item/ })[0]!);
    expect(commerceCalls).toEqual([]);
  });

  it('says NOTHING when the stored answer is that the customer exists', async () => {
    api.useCouponApprovals.mockReturnValue({
      data: [{ ...noOrder, yiji_customer_found: true }],
      isLoading: false,
    });
    const user = userEvent.setup();
    renderPage();
    await expandFirst(user);
    expect(screen.queryByText(/has no Yiji account/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/no customer phone on this request/i)).not.toBeInTheDocument();
  });

  /* ...and warns when it genuinely cannot be delivered. 0536418952 is a real
     example: it resolves to nobody on Yiji. */
  it('warns when the stored answer is NOBODY (yiji_customer_found = false)', async () => {
    api.useCouponApprovals.mockReturnValue({
      data: [{ ...noOrder, yiji_customer_found: false }],
      isLoading: false,
    });
    const user = userEvent.setup();
    renderPage();
    await expandFirst(user);
    expect(screen.getByText(/has no Yiji account/i)).toBeInTheDocument();
  });

  /* An UNANSWERED question is not evidence of absence: not checked yet (null)
     or the field not applied in this environment (absent) - quiet. */
  it('stays quiet when the customer has not been checked yet, or the field is missing', async () => {
    for (const r of [{ ...noOrder, yiji_customer_found: null }, noOrder]) {
      api.useCouponApprovals.mockReturnValue({ data: [r], isLoading: false });
      const user = userEvent.setup();
      const { unmount } = renderPage();
      await expandFirst(user);
      expect(screen.queryByText(/has no Yiji account/i)).not.toBeInTheDocument();
      unmount();
    }
  });

  it('does not warn on a withheld coupon even when the stored answer is no', async () => {
    api.useCouponApprovals.mockReturnValue({
      data: [{ ...noOrder, yiji_customer_found: false, delivery_excluded: true }],
      isLoading: false,
    });
    const user = userEvent.setup();
    renderPage();
    await expandFirst(user);
    expect(screen.queryByText(/has no Yiji account/i)).not.toBeInTheDocument();
  });

  it('still lets the decision be made — it is a warning, not a block', async () => {
    // Approving records a real decision and the branch can honour it; only the
    // in-app delivery is impossible.
    api.useCouponApprovals.mockReturnValue({ data: [noOrder], isLoading: false });
    const user = userEvent.setup();
    renderPage();
    await expandFirst(user);
    // Two Approve controls once the card is open (the summary line keeps its
    // one-click action); either being enabled is the point.
    for (const b of screen.getAllByRole('button', { name: /^approve/i })) {
      expect(b).toBeEnabled();
    }
  });

  /*
   * THE LATE-ORDER COUPON: no ticket, but a real order.
   *
   * Approval used to be gated on `row.ticket?.id`, which was right when every
   * coupon came from a complaint. A coupon raised from the late-orders queue
   * has no complaint behind it by design — it carries `order_id` itself — so
   * that guard refused a perfectly deliverable coupon and the supervisor was
   * told "there is nowhere to put the coupon" about one Yiji could deliver
   * (owner, 2026-09-27).
   */
  it('approves a coupon that has an order but NO ticket', async () => {
    const lateOrder = { ...pending, ticket: null, order_id: '1311494' };
    api.useCouponApprovals.mockReturnValue({ data: [lateOrder], isLoading: false });
    const user = userEvent.setup();
    renderPage();
    // With no ticket the summary line falls back to "No ticket", so the shared
    // `expandFirst` helper (which clicks the ticket subject) cannot find it.
    await user.click(screen.getByRole('button', { name: /No ticket/ }));
    for (const b of screen.getAllByRole('button', { name: /^approve/i })) {
      expect(b).toBeEnabled();
    }
    // It says where the coupon is actually going: the customer's PHONE, never
    // the order (owner, 2026-10-11).
    expect(screen.getByText(/the coupon goes to .+ directly/i)).toBeInTheDocument();
    expect(screen.queryByText(/goes to order 1311494/i)).not.toBeInTheDocument();
  });

  it('does not promise delivery for one it cannot deliver', async () => {
    api.useCouponApprovals.mockReturnValue({
      data: [
        { ...noOrderNoPhone, status: 'approved' as const, decided_at: '2026-08-24T10:00:00Z' },
      ],
      isLoading: false,
    });
    const user = userEvent.setup();
    renderPage();
    await expandFirst(user);
    expect(screen.queryByText(/waiting to be sent to yiji/i)).not.toBeInTheDocument();
  });

  it('says nothing when the ticket does carry an order', async () => {
    api.useCouponApprovals.mockReturnValue({
      data: [{ ...pending, ticket: { ...pending.ticket, order_id: '1187929' } }],
      isLoading: false,
    });
    const user = userEvent.setup();
    renderPage();
    await expandFirst(user);
    expect(screen.queryByText(/no customer phone on this request/i)).not.toBeInTheDocument();
  });
});
