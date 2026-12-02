import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * EVERY ENVIRONMENT OWNS ITS DIRECTUS NAMESPACES (29 Nov 2026).
 *
 * Prod and staging share one Redis. Prod ran on the Directus DEFAULT
 * schema-cache / messenger / sync names, so a schema written to those defaults
 * became prod's: on 29 Nov prod read conversations with staging's ai_* columns
 * ("column conversations.ai_draft does not exist"), every chat read failed and
 * agents' replies were not sent.
 *
 * The task-definition render step's script is READ OUT OF THE WORKFLOW and run
 * here against a fake live task definition - a copy would drift.
 */
const WORKFLOW = readFileSync(
  new URL('../../../.github/workflows/deploy-ecs.yml', import.meta.url),
  'utf8',
);

function renderScript(): string {
  const anchor = WORKFLOW.indexOf('EVERY ENVIRONMENT OWNS ITS DIRECTUS NAMESPACES');
  expect(anchor).toBeGreaterThan(0);
  const start = WORKFLOW.lastIndexOf("node -e '", anchor) + "node -e '".length;
  const end = WORKFLOW.indexOf('\' "$IMAGE"', anchor);
  return WORKFLOW.slice(start, end);
}

function render(
  service: string,
  environment: string,
  liveEnv: Array<{ name: string; value: string }>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'td-'));
  const live = join(dir, 'live.json');
  const out = join(dir, 'taskdef.json');
  writeFileSync(
    live,
    JSON.stringify({ family: 'x', containerDefinitions: [{ image: 'old', environment: liveEnv }] }),
  );
  const script = renderScript()
    .replaceAll('/tmp/live.json', live.replaceAll('\\', '/'))
    .replaceAll('/tmp/taskdef.json', out.replaceAll('\\', '/'));
  execFileSync(process.execPath, ['-e', script, 'registry/crm/x:tag', service, environment], {
    stdio: 'pipe',
  });
  const td = JSON.parse(readFileSync(out, 'utf8')) as {
    containerDefinitions: Array<{ environment: Array<{ name: string; value: string }> }>;
  };
  return Object.fromEntries(td.containerDefinitions[0]!.environment.map((e) => [e.name, e.value]));
}

describe('the Directus task definition each deploy renders', () => {
  /* 2 Dec 2026: an apostrophe in a comment ("PROD's") ended the shell's
     single-quoted `node -e '...'` and every deploy failed with a SyntaxError.
     Running the script directly (below) cannot see that - so check it. */
  it('the script contains no single quote, which would end the shell string', () => {
    expect(renderScript()).not.toContain("'");
  });

  it('gives prod its own schema-cache, messenger and sync namespaces', () => {
    const env = render('directus', 'prod', [{ name: 'REDIS', value: 'redis://shared' }]);
    expect(env).toMatchObject({
      CACHE_NAMESPACE: 'prod-system-cache',
      MESSENGER_NAMESPACE: 'prod-directus',
      SYNCHRONIZATION_NAMESPACE: 'prod-directus-sync',
      REDIS_PERMISSIONS_NAMESPACE: '{prod-permissions}',
      REDIS: 'redis://shared',
    });
  });

  it("keeps staging's names exactly as they are today", () => {
    const env = render('directus', 'staging', [
      { name: 'CACHE_NAMESPACE', value: 'staging-system-cache' },
      { name: 'MESSENGER_NAMESPACE', value: 'staging-directus' },
      { name: 'SYNCHRONIZATION_NAMESPACE', value: 'staging-directus-sync' },
    ]);
    expect(env).toMatchObject({
      CACHE_NAMESPACE: 'staging-system-cache',
      MESSENGER_NAMESPACE: 'staging-directus',
      SYNCHRONIZATION_NAMESPACE: 'staging-directus-sync',
    });
  });

  it('never leaves two values for one name', () => {
    const dir = render('directus', 'prod', [
      { name: 'CACHE_NAMESPACE', value: 'system-cache' },
      { name: 'CACHE_NAMESPACE', value: 'other' },
    ]);
    expect(dir.CACHE_NAMESPACE).toBe('prod-system-cache');
  });

  it('the two environments can never share a namespace', () => {
    const prod = render('directus', 'prod', []);
    const staging = render('directus', 'staging', []);
    for (const k of ['CACHE_NAMESPACE', 'MESSENGER_NAMESPACE', 'SYNCHRONIZATION_NAMESPACE']) {
      expect(prod[k]).not.toBe(staging[k]);
    }
  });

  it('leaves the other services alone', () => {
    const env = render('workers', 'prod', [{ name: 'REDIS', value: 'redis://shared' }]);
    expect(env.CACHE_NAMESPACE).toBeUndefined();
  });
});
