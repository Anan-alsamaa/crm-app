import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/directus.js', () => ({ directus: { request: vi.fn() } }));

import { statusPatch } from '../src/features/inbox/api.js';

/**
 * Owner, 2026-12-14: bulk "mark solved" sent the status alone, leaving 18 prod
 * chats Solved with no solved time - invisible to the solve-time reports.
 */
describe('statusPatch', () => {
  const now = new Date('2026-12-14T09:00:00Z');

  it('solving stamps the solved time', () => {
    expect(statusPatch('solved', now)).toEqual({
      status: 'solved',
      solved_at: '2026-12-14T09:00:00.000Z',
    });
  });

  it('any other status clears it', () => {
    expect(statusPatch('open', now)).toEqual({ status: 'open', solved_at: null });
  });
});
