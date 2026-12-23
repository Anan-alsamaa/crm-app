import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/*
 * 23 Dec 2026, owner: "in the mobile, the sidebar doesnt allow scroll and is
 * fixed". The rail's section list is a flex-1 child of a fixed-height column;
 * without min-h-0 it never shrinks below its content, so overflow-y-auto never
 * engages and the lower links sit off-screen, unreachable. The admin rail had
 * it; the agent rail did not. Both are guarded here.
 */
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe.each([
  ['agent-portal', '../src/App.tsx'],
  ['admin-portal', '../../admin-portal/src/App.tsx'],
])('%s rail sections', (_app, file) => {
  it('can shrink and scroll inside the drawer', () => {
    const cls = /'([^']*\bflex-1 [^']*overflow-y-auto[^']*)'/.exec(read(file))?.[1] ?? '';
    expect(cls).toContain('min-h-0');
    expect(cls).toContain('overscroll-contain');
  });
});
