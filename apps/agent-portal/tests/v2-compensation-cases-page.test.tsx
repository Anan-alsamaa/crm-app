import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type { CompensationCaseRow } from '@yiji/shared-types';

/**
 * THE COMPENSATION CASES PAGE (owner, 17 Dec 2026: "dont need a ticket").
 * V2's cases are listed and decided here, by their own id - no ticket id is
 * sent. The gateway client is mocked: zero network.
 */
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => {
      let s = String(o?.defaultValue ?? k);
      for (const [name, v] of Object.entries(o ?? {}))
        s = s.replace(new RegExp(`{{${name}}}`, 'g'), String(v));
      return s;
    },
    i18n: { language: 'en' },
  }),
}));

const me = vi.hoisted(() => ({ id: 'u-sup' }));
vi.mock('../src/lib/auth/AuthContext.js', () => ({
  useAuth: () => ({ user: { id: me.id }, can: () => true }),
}));

const client = vi.hoisted(() => ({
  queue: vi.fn(),
  act: vi.fn(),
  refresh: vi.fn(),
  forTicket: vi.fn(),
  logComplaint: vi.fn(),
  orderLines: vi.fn(),
}));
vi.mock('../src/lib/compensation-cases-client.js', async (orig) => {
  const real = await orig<typeof import('../src/lib/compensation-cases-client.js')>();
  return { ...real, compensationCases: client, newIdempotencyKey: () => 'key-fixed-0001' };
});

const { CompensationCasesPage } =
  await import('../src/features/compensation-cases/CompensationCasesPage.js');
const { requestKey } = await import('../src/lib/compensation-cases-client.js');

const caseRow = (over: Partial<CompensationCaseRow> = {}): CompensationCaseRow =>
  ({
    id: 'row-1',
    case_id: '900001',
    ticket: null,
    vendor: 'vendor-v2',
    status: 'proposed',
    row_key: 'DLY-T2',
    rule_code: 'DLY',
    occurrence: 1,
    action_type: 'COUPON_FIXED',
    comp_method: 'Discount coupon',
    amount_minor: 2000,
    currency: 'SAR',
    percent_bps: null,
    expires_at: new Date(Date.now() + 5 * 3600_000).toISOString(),
    order_number: '2611000000001',
    order_total_minor: 9200,
    order_currency: 'SAR',
    logged_by_agent: null,
    agent_actions: null,
    ...over,
  }) as CompensationCaseRow;

function page(url = '/compensation-cases') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[url]}>
        <CompensationCasesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  me.id = 'u-sup';
});

describe('Compensation cases page', () => {
  it('lists the waiting cases and approves one WITHOUT a ticket id', async () => {
    client.queue.mockResolvedValue({ view: 'open', cases: [caseRow()] });
    client.act.mockResolvedValue({ case: caseRow({ status: 'approved' }) });
    page();
    expect(client.queue).toHaveBeenCalledWith('open');
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    fireEvent.change(screen.getByLabelText('Reason (required)'), {
      target: { value: 'late, fair' },
    });
    fireEvent.click(screen.getAllByRole('button', { name: 'Approve' }).at(-1)!);
    await waitFor(() =>
      expect(client.act).toHaveBeenCalledWith('900001', 'approve', {
        idempotencyKey: requestKey('key-fixed-0001', '900001', 'approve', {
          reason: 'late, fair',
        }),
        reason: 'late, fair',
      }),
    );
  });

  it('the Decided list shows cases with no action buttons', async () => {
    client.queue.mockImplementation(async (view: string) =>
      view === 'open' ? { view, cases: [] } : { view, cases: [caseRow({ status: 'approved' })] },
    );
    page();
    expect(await screen.findByText('No case is waiting for a decision.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Decided' }));
    await waitFor(() => expect(client.queue).toHaveBeenCalledWith('decided'));
    await screen.findByTestId('v2-cases-list');
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('a case the signed-in person logged has no Approve or Reject (four eyes)', async () => {
    client.queue.mockResolvedValue({
      view: 'open',
      cases: [caseRow({ logged_by_agent: 'u-sup' } as Partial<CompensationCaseRow>)],
    });
    page();
    await screen.findByTestId('v2-cases-list');
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
  });

  it('shows the customer photos from a fresh read (never stored)', async () => {
    client.queue.mockResolvedValue({
      view: 'open',
      cases: [caseRow({ has_photos: true } as Partial<CompensationCaseRow>)],
    });
    client.refresh.mockResolvedValue({
      case: caseRow(),
      photos: [{ id: 'p1', url: 'https://cdn.example/p1.jpg', expiresAt: null }],
      photoCount: 1,
    });
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Show the customer’s photos' }));
    const img = await screen.findByAltText('Customer photo 1');
    expect(img.getAttribute('src')).toBe('https://cdn.example/p1.jpg');
    expect(client.refresh).toHaveBeenCalledWith('900001', null);
  });

  it('tags a case V2 raised automatically as Auto compensation', async () => {
    client.queue.mockResolvedValue({
      view: 'open',
      cases: [caseRow({ trigger_mode: 'AUTO' } as Partial<CompensationCaseRow>)],
    });
    page();
    expect(await screen.findByText('Auto compensation')).toBeTruthy();
  });

  it('says so when the Administrator moved deciding to the Yiji portal', async () => {
    const { CaseActionError } = await import('../src/lib/compensation-cases-client.js');
    client.queue.mockResolvedValue({ view: 'open', cases: [caseRow()] });
    client.act.mockRejectedValue(new CaseActionError(409, 'decided_in_portal', null, null, null));
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    fireEvent.change(screen.getByLabelText('Reason (required)'), { target: { value: 'ok' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Approve' }).at(-1)!);
    expect(await screen.findByText(/decided in the Yiji admin portal/)).toBeTruthy();
  });
});
