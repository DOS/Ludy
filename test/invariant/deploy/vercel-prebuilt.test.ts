// SPDX-License-Identifier: AGPL-3.0-only
// The prebuilt Vercel deploy (#9120): which apps build and deploy from which branch, the public build variables the
// build runner may see, and the archive check stage 2 runs before `vercel deploy --prebuilt` (no escape from .vercel/,
// no dotenv file, no special entry, built for this app, commit, branch and target).
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  APPS,
  Refusal,
  appsTouchedBy,
  forbiddenDotenv,
  pack,
  parseProjects,
  plan,
  prepareBuild,
  publicEnv,
  readTar,
  safeExtract,
  tarBuffer,
  validateDeploy,
} from '../../../tools/deploy/vercel-prebuilt.mjs';

const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const PROJECTS_JSON = JSON.stringify({
  orgId: 'team_TESTORG0001',
  web: { projectId: 'prj_TESTWEB0001', productionDomain: 'landing.example.com', previewAlias: 'beta.example.com' },
  app: { projectId: 'prj_TESTAPP0001', productionDomain: 'app.example.com' },
});
const projects = parseProjects(PROJECTS_JSON);

type Matrix = { include: { app: string; deploy_target: string; deployable: boolean; environment: string }[] };
const builds = (out: { build_matrix: string }): Matrix['include'] => (JSON.parse(out.build_matrix) as Matrix).include;
const deploys = (out: { deploy_matrix: string }): Matrix['include'] => (JSON.parse(out.deploy_matrix) as Matrix).include;

const dirs: string[] = [];
function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ludy-prebuilt-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Entry = { name: string; type: '0' | '2' | '5'; mode: number; linkname?: string; data?: Buffer };
const file = (name: string, text = 'x', mode = 0o644): Entry => ({ name, type: '0', mode, data: Buffer.from(text) });
const dir = (name: string): Entry => ({ name: `${name}/`, type: '5', mode: 0o755 });
const link = (name: string, target: string): Entry => ({ name, type: '2', mode: 0o777, linkname: target });
const gz = (entries: Entry[]): Buffer => gzipSync(tarBuffer(entries));

describe('projects variable', () => {
  it('accepts ids and host names and refuses anything else', () => {
    expect(projects.apps['web']?.projectId).toBe('prj_TESTWEB0001');
    expect(() => parseProjects('')).toThrow(Refusal);
    expect(() => parseProjects('{"orgId":"nope"}')).toThrow(/team id/);
    expect(() => parseProjects('{"orgId":"team_TESTORG0001","web":{"projectId":"prj_TESTWEB0001","extra":1}}')).toThrow(/unknown key/);
    expect(() => parseProjects('{"orgId":"team_TESTORG0001","web":{"projectId":"prj_TESTWEB0001","previewAlias":"https://x.com"}}')).toThrow(/host name/);
    expect(() => parseProjects('{"orgId":"team_TESTORG0001","api":{}}')).toThrow(/unknown key/);
    expect(() =>
      parseProjects(
        '{"orgId":"team_TESTORG0001","web":{"projectId":"prj_TESTWEB0001","productionDomain":"landing.example.com"},"app":{"projectId":"prj_TESTAPP0001","previewAlias":"landing.example.com"}}',
      ),
    ).toThrow(/production domain/);
  });
});

describe('plan', () => {
  const base = { sha: SHA, projects, files: ['apps/web/app/page.tsx', 'apps/app/src/main.tsx'] };

  it('deploys the landing page to Production from main and never builds the app there on a push', () => {
    const out = plan({ ...base, event: 'push', ref: 'refs/heads/main', prodEnabled: 'true' });
    expect(deploys(out)).toEqual([expect.objectContaining({ app: 'web', deploy_target: 'production', environment: 'vercel-production' })]);
    expect(builds(out).map((e) => e.app)).toEqual(['web']);
  });

  it('deploys the app to Production only from release', () => {
    const out = plan({ ...base, event: 'push', ref: 'refs/heads/release', prodEnabled: 'true' });
    expect(deploys(out)).toEqual([expect.objectContaining({ app: 'app', deploy_target: 'production' })]);
  });

  it('rebuilds the app on every move of release, even when only the backend changed', () => {
    const out = plan({ ...base, files: ['apps/kernel/src/a.ts'], event: 'push', ref: 'refs/heads/release', prodEnabled: 'true' });
    expect(deploys(out).map((e) => e.app)).toEqual(['app']);
  });

  it('deploys both apps to preview from dev when the beta switch is on, and nothing when it is off', () => {
    expect(deploys(plan({ ...base, event: 'push', ref: 'refs/heads/dev', betaEnabled: 'true' })).map((e) => e.app)).toEqual(['web', 'app']);
    const off = plan({ ...base, event: 'push', ref: 'refs/heads/dev', prodEnabled: 'true' });
    expect(off.has_builds).toBe('false');
    expect(off.has_deploys).toBe('false');
  });

  it('keeps a Production deploy off while the production switch is off, even on a dispatch', () => {
    const out = plan({ ...base, event: 'workflow_dispatch', ref: 'refs/heads/main', force: 'true', buildOnly: 'false', betaEnabled: 'true' });
    expect(out.has_deploys).toBe('false');
    expect(builds(out).every((e) => !e.deployable)).toBe(true);
  });

  it('dry-runs any branch on a dispatch with build_only', () => {
    const out = plan({ ...base, event: 'workflow_dispatch', ref: 'refs/heads/feature/x', force: 'true', buildOnly: 'true', betaEnabled: 'true', prodEnabled: 'true' });
    expect(builds(out)).toHaveLength(2);
    expect(out.has_deploys).toBe('false');
  });

  it('builds only the apps a push touched', () => {
    expect(appsTouchedBy(['apps/web/x.ts'], Object.values(APPS)).map((s) => s.name)).toEqual(['web']);
    expect(appsTouchedBy(['packages/ui/src/a.tsx'], Object.values(APPS)).map((s) => s.name)).toEqual(['app']);
    expect(appsTouchedBy(['pnpm-lock.yaml'], Object.values(APPS)).map((s) => s.name)).toEqual(['web', 'app']);
    expect(appsTouchedBy(['docs/a.md', 'apps/kernel/src/a.ts'], Object.values(APPS))).toEqual([]);
  });

  it('refuses to deploy ambiguous or tag refs', () => {
    const base = { sha: ZERO_SHA, projects, betaEnabled: 'true', prodEnabled: 'true' };
    expect(deploys(plan({ ...base, event: 'push', ref: 'main' }))).toHaveLength(0);
    expect(deploys(plan({ ...base, event: 'push', ref: 'refs/tags/main' }))).toHaveLength(0);
  });

  it('refuses an unknown app', () => {
    expect(() => plan({ ...base, event: 'workflow_dispatch', ref: 'refs/heads/dev', apps: 'kernel' })).toThrow(/unknown app/);
  });
});

describe('public build variables', () => {
  it('takes only the app own public prefix', () => {
    expect(publicEnv(APPS.web, '{"web":{"NEXT_PUBLIC_APP_URL":"https://app.example.com"}}', 'preview', false)).toEqual({
      NEXT_PUBLIC_APP_URL: 'https://app.example.com',
    });
    expect(() => publicEnv(APPS.web, '{"web":{"DATABASE_URL":"postgres://x"}}', 'preview', false)).toThrow(/not a public build variable/);
    expect(() => publicEnv(APPS.app, '{"app":{"NEXT_PUBLIC_X":"1"}}', 'preview', false)).toThrow(/not a public build variable/);
    expect(() => publicEnv(APPS.app, '{"app":{"VITE_BUILD":"x"}}', 'preview', false)).toThrow(/not a public build variable/);
    expect(() => publicEnv(APPS.app, '{"other":{}}', 'preview', false)).toThrow(/unknown key/);
  });

  it('refuses values that look like credentials or carry a newline', () => {
    expect(() => publicEnv(APPS.app, '{"app":{"VITE_X":"sk_live_abc"}}', 'preview', false)).toThrow(/credential/);
    expect(() => publicEnv(APPS.app, '{"app":{"VITE_X":"a\\nB=1"}}', 'preview', false)).toThrow(/newline/);
    const jwt = (role: string): string => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.sig`;
    expect(() => publicEnv(APPS.app, JSON.stringify({ app: { VITE_X: jwt('service_role') } }), 'preview', false)).toThrow(/credential/);
    expect(publicEnv(APPS.app, JSON.stringify({ app: { VITE_X: jwt('anon') } }), 'preview', false)).toEqual({ VITE_X: jwt('anon') });
  });

  it('needs the API address for a Production build of the app', () => {
    expect(() => publicEnv(APPS.app, '', 'production', true)).toThrow(/VITE_API_URL/);
    expect(publicEnv(APPS.app, '', 'production', false)).toEqual({});
  });

  it('stamps the app commit on a Production build and writes the synthetic project', () => {
    const root = tempRoot();
    const env = prepareBuild({
      root,
      app: 'app',
      ref: 'refs/heads/release',
      sha: SHA,
      deployTarget: 'production',
      deployable: 'true',
      projects,
      rawPublicEnv: '{"app":{"VITE_API_URL":"https://api.example.com"}}',
    });
    expect(env).toMatchObject({ VERCEL_ENV: 'production', VITE_BUILD: SHA, VERCEL_PROJECT_ID: 'prj_TESTAPP0001', VITE_API_URL: 'https://api.example.com' });
    const project = JSON.parse(readFileSync(join(root, '.vercel/project.json'), 'utf8')) as { settings: { rootDirectory: string } };
    expect(project.settings.rootDirectory).toBe('apps/app');
    expect(() => prepareBuild({ root, app: 'app', ref: 'refs/heads/main', sha: SHA, deployTarget: 'production', deployable: 'true', projects, rawPublicEnv: '' })).toThrow(
      /cannot deploy/,
    );
  });
});

describe('archive', () => {
  const good = (): Entry[] => [
    dir('.vercel'),
    dir('.vercel/output'),
    file('.vercel/output/config.json', '{}'),
    dir('.vercel/output/functions/a.func'),
    file('.vercel/output/functions/a.func/index.js', 'run', 0o755),
    link('.vercel/output/functions/b.func', 'a.func'),
    file(`.vercel/output/static/${'d'.repeat(150)}/page.html`, '<p>'),
    file('.vercel/output/functions/a.func/.env.example', 'A='),
  ];

  it('round-trips files, long names and in-tree symlinks', () => {
    const root = tempRoot();
    expect(readTar(gz(good())).map((e: { name: string }) => e.name)).toContain(`.vercel/output/static/${'d'.repeat(150)}/page.html`);
    safeExtract(gz(good()), root);
    expect(lstatSync(join(root, '.vercel/output/functions/b.func')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(root, `.vercel/output/static/${'d'.repeat(150)}/page.html`), 'utf8')).toBe('<p>');
  });

  it.each<[string, Entry[], RegExp]>([
    ['a parent segment', [file('.vercel/../evil', 'x')], /unsafe tar path/],
    ['an absolute path', [file('/etc/evil', 'x')], /unsafe tar path/],
    ['a path outside .vercel', [file('src/evil', 'x')], /outside \.vercel/],
    ['a symlink out of .vercel', [link('.vercel/output/out', '../../../etc')], /escapes/],
    ['an absolute symlink', [link('.vercel/output/out', '/etc/passwd')], /unsafe symlink/],
    ['an entry under a symlink', [dir('.vercel/output/real'), link('.vercel/output/l', 'real'), file('.vercel/output/l/x', 'x')], /under a symlink/],
    ['a dotenv file', [file('.vercel/output/.env', 'SECRET=1')], /dotenv/],
    ['a dotenv template outside output', [file('.vercel/.env.example', 'A=')], /dotenv|top of/],
    ['a dotenv symlink', [file('.vercel/output/a', 'x'), link('.vercel/output/.env.example', 'a')], /dotenv/],
    ['a setuid file', [file('.vercel/x', 'x', 0o4755)], /setuid/],
    ['a symlink chain that climbs out', [link('.vercel/output/b', '.'), link('.vercel/output/a', 'b/../..'), link('.vercel/output/c', 'a/..')], /escapes|dangling/],
    ['an unexpected top-level entry', [file('.vercel/repo.json', '{}')], /top of \.vercel/],
    ['a duplicate entry', [file('.vercel/output/x', 'a'), file('.vercel/output/x', 'b')], /duplicate/],
  ])('refuses %s', (_label, entries, error) => {
    expect(() => safeExtract(gz(entries), tempRoot())).toThrow(error);
  });

  it('refuses hard links and other entry types', () => {
    const tar = tarBuffer([file('.vercel/output/x', 'x')]);
    tar[156] = '1'.charCodeAt(0);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 0x20 : (tar[i] ?? 0);
    tar.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    expect(() => readTar(gzipSync(tar))).toThrow(/unsupported tar entry type/);
  });

  it('refuses a corrupted header', () => {
    const tar = tarBuffer([file('.vercel/x', 'x')]);
    tar[0] = 'Z'.charCodeAt(0);
    expect(() => readTar(gzipSync(tar))).toThrow(/checksum/);
  });

  it('only lets regular dotenv templates through, and only inside output/', () => {
    expect(forbiddenDotenv(['output', 'f', '.env.example'], true)).toBe(false);
    expect(forbiddenDotenv(['output', '.env.local'], true)).toBe(true);
    expect(forbiddenDotenv(['.env.example'], true)).toBe(true);
    expect(forbiddenDotenv(['output', '.env.example'], false)).toBe(true);
  });
});

describe('pack and validate-deploy', () => {
  async function built(rawRef: string, target: string, deployable = 'true'): Promise<{ root: string; archive: string }> {
    const ref = rawRef.startsWith('refs/') ? rawRef : `refs/heads/${rawRef}`;
    const root = tempRoot();
    const rawPublicEnv = '{"app":{"VITE_API_URL":"https://api.example.com"}}';
    prepareBuild({ root, app: 'app', ref, sha: SHA, deployTarget: target, deployable, projects, rawPublicEnv });
    mkdirSync(join(root, '.vercel/output/static'), { recursive: true });
    writeFileSync(join(root, '.vercel/output/config.json'), '{"version":3}');
    writeFileSync(join(root, '.vercel/output/static/index.html'), '<html>');
    symlinkSync('index.html', join(root, '.vercel/output/static/alias.html'));
    const archive = join(root, 'out/prebuilt-app.tar.gz');
    await pack({ root, app: 'app', archive });
    return { root, archive };
  }

  it('deploys an artifact built for this app, commit, branch and target', async () => {
    const { archive } = await built('release', 'production');
    const target = tempRoot();
    expect(validateDeploy({ root: target, app: 'app', ref: 'refs/heads/release', sha: SHA, archive, projects })).toEqual({
      deploy_target: 'production',
      smoke_host: 'app.example.com',
      preview_alias: '',
    });
    expect(existsSync(join(target, '.vercel/output/static/index.html'))).toBe(true);
  });

  it('refuses another commit, branch, app or a dry-run artifact', async () => {
    const { archive } = await built('release', 'production');
    expect(() => validateDeploy({ root: tempRoot(), app: 'app', ref: 'refs/heads/release', sha: OTHER_SHA, archive, projects })).toThrow(/sha/);
    expect(() => validateDeploy({ root: tempRoot(), app: 'app', ref: 'refs/heads/dev', sha: SHA, archive, projects })).toThrow(/ref/);
    expect(() => validateDeploy({ root: tempRoot(), app: 'web', ref: 'refs/heads/main', sha: SHA, archive, projects })).toThrow(/project/);
    expect(() => validateDeploy({ root: tempRoot(), app: 'app', ref: 'refs/heads/main', sha: SHA, archive, projects })).toThrow(/does not deploy/);
    expect(() => validateDeploy({ root: tempRoot(), app: 'app', ref: 'release', sha: SHA, archive, projects })).toThrow(/does not deploy/);
    expect(() => validateDeploy({ root: tempRoot(), app: 'app', ref: 'refs/tags/release', sha: SHA, archive, projects })).toThrow(/does not deploy/);
    const dry = await built('dev', 'preview', 'false');
    expect(() => validateDeploy({ root: tempRoot(), app: 'app', ref: 'refs/heads/dev', sha: SHA, archive: dry.archive, projects })).toThrow(/deployable/);
  });

  it('refuses to pack a dotenv file the build left behind', async () => {
    const root = tempRoot();
    prepareBuild({ root, app: 'web', ref: 'refs/heads/dev', sha: SHA, deployTarget: 'preview', deployable: 'false', projects, rawPublicEnv: '' });
    mkdirSync(join(root, '.vercel/output'), { recursive: true });
    writeFileSync(join(root, '.vercel/output/config.json'), '{}');
    writeFileSync(join(root, '.vercel/.env.production.local'), 'SECRET=1');
    await expect(pack({ root, app: 'web', archive: join(root, 'a.tgz') })).rejects.toThrow(/dotenv/);
  });
});
