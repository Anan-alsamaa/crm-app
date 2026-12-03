import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

/*
 * THE COUPON ALERT POPUP (owner, 3 Dec 2026: "a popup in the page").
 *
 * An unread coupon safety alert (payload kind coupon_misuse) opens a centred
 * popup on any page; it stays until the x / Open coupon approvals, both of
 * which mark it read. Other notifications never pop up.
 */

const navigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');
  return { ...actual, useNavigate: () => navigate };
});

const hooks = vi.hoisted(() => ({
  useNotifications: vi.fn(),
  useMarkNotificationRead: vi.fn(),
}));
vi.mock('../src/features/notifications/api.js', () => hooks);

import { NotificationBell } from '../src/features/notifications/NotificationBell.js';

const COUPON = {
  id: 'n1',
  type: 'automation',
  title: 'Coupon used more times than allowed',
  body: 'Used more times than allowed: OPS-G78NRE26 - order 1364615 (allowed 1, first use 1335918).',
  link: '/coupon-approvals',
  read_at: null,
  date_created: '2026-11-02T18:00:00Z',
  payload: { kind: 'coupon_misuse', codes: ['OPS-G78NRE26'] },
};

const markRead = vi.fn(async () => ({}));

function renderBell(rows: unknown[] = [COUPON]) {
  hooks.useNotifications.mockReturnValue({ data: rows });
  hooks.useMarkNotificationRead.mockReturnValue({ mutateAsync: markRead });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>
  );
  return render(<NotificationBell />, { wrapper: Wrapper });
}

beforeEach(() => {
  navigate.mockClear();
  markRead.mockClear();
});
describe('coupon alert popup', () => {
  it('pops up an unread coupon alert with its details', () => {
    renderBell();
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Coupon used more times than allowed');
    expect(dialog).toHaveTextContent('OPS-G78NRE26');
  });

  it('the x closes it, marks it read and does not navigate', async () => {
    renderBell();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(markRead).toHaveBeenCalledWith('n1');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('Open coupon approvals marks it read and opens THAT coupon', async () => {
    renderBell();
    await userEvent.click(screen.getByRole('button', { name: 'Open coupon approvals' }));
    expect(markRead).toHaveBeenCalledWith('n1');
    expect(navigate).toHaveBeenCalledWith('/coupon-approvals?code=OPS-G78NRE26');
  });

  it('there is no Got it button any more', () => {
    renderBell();
    expect(screen.queryByRole('button', { name: 'Got it' })).toBeNull();
  });

  it('Escape does not dismiss it', async () => {
    renderBell();
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('several alerts show as one popup with a list', () => {
    renderBell([COUPON, { ...COUPON, id: 'n2', title: 'Coupon used by the wrong customer' }]);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByTestId('coupon-alert-list').querySelectorAll('li')).toHaveLength(2);
  });

  it('a read alert, or any other notification, never pops up', () => {
    renderBell([
      { ...COUPON, read_at: '2026-11-03T00:00:00Z' },
      { ...COUPON, id: 'n3', payload: { kind: 'other' } },
      { ...COUPON, id: 'n4', payload: null },
    ]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('the code chip opens that coupon', async () => {
    renderBell();
    await userEvent.click(screen.getByRole('button', { name: 'OPS-G78NRE26' }));
    expect(navigate).toHaveBeenCalledWith('/coupon-approvals?code=OPS-G78NRE26');
  });

  it('alerts naming different coupons: the red button opens the plain page', async () => {
    renderBell([
      COUPON,
      { ...COUPON, id: 'n2', payload: { kind: 'coupon_misuse', codes: ['OPS-4MBUKAXY'] } },
    ]);
    await userEvent.click(screen.getByRole('button', { name: 'Open coupon approvals' }));
    expect(navigate).toHaveBeenCalledWith('/coupon-approvals');
  });
});
