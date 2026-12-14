import { describe, it, expect } from 'vitest';
import { timeToSolveSec, type ChatTiming } from '../src/agent-performance.js';
import { sessionTimingRows } from '../src/chat-sessions.js';

/**
 * Owner, 2026-12-14: a chat assigned to an agent who was LOGGED OUT starts
 * that agent's solve time at their next login - they only learn of it then.
 * Case: Nada, assigned Thu 18:59 while logged out, logged in Mon 09:21 and
 * solved at 09:49. She was charged ~67 working hours; it is ~28 minutes.
 */
const base: ChatTiming = {
  conversationId: 'c1',
  agentId: 'nada',
  agentName: 'Nada',
  firstCustomerAt: '2026-12-10T15:48:59Z',
  firstAgentAt: '2026-12-10T15:53:00Z',
  solvedAt: '2026-12-14T06:49:15Z',
};

describe('solve time for a chat assigned while logged out', () => {
  it('starts at the login stamp', () => {
    const sec = timeToSolveSec({ ...base, solveClockFrom: '2026-12-14T06:21:43Z' }, null);
    expect(sec).toBe(27 * 60 + 32);
  });

  it('without a stamp, starts at the customer first message as before', () => {
    expect(timeToSolveSec(base, null)).toBe(
      (Date.parse(base.solvedAt!) - Date.parse(base.firstCustomerAt!)) / 1000,
    );
  });

  it('a stamp EARLIER than the customer message never lengthens the time', () => {
    expect(timeToSolveSec({ ...base, solveClockFrom: '2026-12-01T00:00:00Z' }, null)).toBe(
      timeToSolveSec(base, null),
    );
  });

  it('only the newest session of a thread carries the stamp', () => {
    const conv = {
      id: 'c1',
      status: 'solved',
      assigned_agent: 'nada',
      solved_at: '2026-12-14T06:49:15Z',
      date_created: '2026-12-10T15:48:59Z',
      solve_clock_from: '2026-12-14T06:21:43Z',
    };
    const msgs = [
      {
        conversation: 'c1',
        sender_type: 'customer',
        date_created: '2026-12-10T15:48:59Z',
        sender_user: null,
      },
      {
        conversation: 'c1',
        sender_type: 'agent',
        date_created: '2026-12-14T06:33:11Z',
        sender_user: 'nada',
      },
    ];
    const rows = sessionTimingRows([conv], msgs as never, {}, (s) => s === 'solved');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.solveClockFrom).toBe('2026-12-14T06:21:43Z');
  });
});
