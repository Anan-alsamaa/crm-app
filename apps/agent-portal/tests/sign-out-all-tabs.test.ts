import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * SIGN OUT = EVERY TAB OF THIS PERSON (owner, 2 Dec 2026), and a tab the server
 * cut while still signed in reconnects (Nada, 29 Nov: replies "not sent, then
 * sent twice" from tabs that looked alive but had lost their socket).
 */
const AUTH = readFileSync(resolve(__dirname, '../src/lib/auth/AuthContext.tsx'), 'utf8');
const SOCKET = readFileSync(resolve(__dirname, '../src/lib/socket.ts'), 'utf8');

describe('signing out in one tab', () => {
  it('tells the other tabs, after signing this one out', () => {
    const logout = AUTH.slice(AUTH.indexOf('const logout = useCallback'));
    expect(logout.indexOf('await signOutHere()')).toBeLessThan(logout.indexOf('postMessage'));
    expect(logout).toContain("bc.postMessage({ type: 'signed-out', userId: who })");
  });

  it('a tab that hears it signs itself out - only for the SAME person', () => {
    expect(AUTH).toContain(
      "if (e.data?.type !== 'signed-out' || !mine || e.data.userId !== mine) return;",
    );
    expect(AUTH).toContain('void signOutHere();');
  });

  it('the tab that hears it does not broadcast again (no echo loop)', () => {
    const handler = AUTH.slice(
      AUTH.indexOf('bc.onmessage'),
      AUTH.indexOf('return () => bc.close()'),
    );
    expect(handler).not.toContain('logout(');
    expect(handler).not.toContain('postMessage');
  });
});

describe('a tab the server disconnected', () => {
  it('reconnects when it is still the live socket', () => {
    expect(SOCKET).toContain(
      "if (reason === 'io server disconnect' && globalThis.__yijiAgentSocket === socket) {",
    );
    expect(SOCKET).toContain('socket.connect();');
  });
});
