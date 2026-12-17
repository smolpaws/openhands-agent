import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { cachedGitFetcher, isCachedGitPinned } from '../cached-repo.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function git(cwd: string, ...args: string[]): string { return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
function fixture() { const root = mkdtempSync(join(tmpdir(), 'sdk-cache-')); roots.push(root); const source = join(root, 'source'); mkdirSync(source); git(source, 'init', '-b', 'main'); writeFileSync(join(source, 'content'), 'old'); git(source, 'add', '.'); git(source, 'commit', '-m', 'initial'); const sha = git(source, 'rev-parse', 'HEAD'); return { root, source, destination: join(root, 'cache'), sha }; }

it('updates a real owned cached branch and propagates failed strict fetch while lenient callers keep cache', async () => {
  const f = fixture(); await cachedGitFetcher(f.source, f.destination, { ref: 'main', update: true });
  writeFileSync(join(f.source, 'content'), 'new'); git(f.source, 'commit', '-am', 'next');
  await cachedGitFetcher(f.source, f.destination, { ref: 'main', update: true, strict: true });
  expect(readFileSync(join(f.destination, 'content'), 'utf8')).toBe('new');
  git(f.destination, 'remote', 'set-url', 'origin', join(f.root, 'missing'));
  await expect(cachedGitFetcher(f.source, f.destination, { ref: 'main', update: true, strict: true })).rejects.toThrow(/fetch/u);
  await expect(cachedGitFetcher(f.source, f.destination, { ref: 'main', update: true })).resolves.toBe(git(f.destination, 'rev-parse', 'HEAD'));
});

it('skips fetch for a locally available immutable pin and reports an unavailable ref in strict mode', async () => {
  const f = fixture(); await cachedGitFetcher(f.source, f.destination, { ref: null, update: true });
  await expect(cachedGitFetcher(f.source, f.destination, { ref: 'not-a-ref', update: true, strict: true })).rejects.toThrow(/checkout/u);
  git(f.destination, 'remote', 'set-url', 'origin', join(f.root, 'missing'));
  await expect(cachedGitFetcher(f.source, f.destination, { ref: f.sha, update: true, strict: true })).resolves.toBe(f.sha);
});

it('rejects unknown and deleted refs even in lenient mode; offline fallback uses only a matching ref', async () => {
  const f = fixture();
  git(f.source, 'branch', 'feature');
  const fetch = (ref: string) => cachedGitFetcher(f.source, f.destination, { ref, update: true });
  await fetch('feature');
  await expect(fetch('missing')).rejects.toThrow();
  git(f.source, 'branch', '-D', 'feature');
  await expect(fetch('feature')).rejects.toThrow();
  git(f.destination, 'remote', 'set-url', 'origin', join(f.root, 'offline'));
  await expect(fetch('feature')).rejects.toThrow();
  await expect(fetch('unknown')).rejects.toThrow();
  await expect(fetch('main')).resolves.toBe(f.sha);
});

it('refreshes named refs to verified commits, with branch precedence, while only tags and object IDs are pinned', async () => {
  const f = fixture();
  git(f.source, 'tag', 'release');
  writeFileSync(join(f.source, 'content'), 'branch');
  git(f.source, 'commit', '-am', 'branch commit');
  const next = git(f.source, 'rev-parse', 'HEAD');
  git(f.source, 'branch', 'release');
  const fetch = (ref: string) => cachedGitFetcher(f.source, f.destination, { ref, update: true });
  for (const ref of ['release', 'origin/release', 'refs/heads/release', 'refs/remotes/origin/release']) {
    await expect(fetch(ref)).resolves.toBe(next);
    await expect(isCachedGitPinned(f.destination, ref)).resolves.toBe(false);
  }
  await expect(isCachedGitPinned(f.destination)).resolves.toBe(true);
  for (const ref of ['refs/tags/release', f.sha, f.sha.slice(0, 10)]) {
    await expect(fetch(ref)).resolves.toBe(f.sha);
    await expect(isCachedGitPinned(f.destination, ref)).resolves.toBe(true);
  }
  git(f.source, 'branch', '-D', 'release');
  git(f.source, 'tag', '-f', 'release', next);
  await expect(fetch('release')).resolves.toBe(next);
  await expect(isCachedGitPinned(f.destination, 'release')).resolves.toBe(true);
  git(f.destination, 'remote', 'set-url', 'origin', join(f.root, 'offline'));
  await expect(fetch('release')).resolves.toBe(next);
  await expect(fetch('refs/heads/release')).rejects.toThrow();
});

it('keeps refreshing the selected branch on a no-ref update and restores the default branch after a pin', async () => {
  const f = fixture();
  git(f.source, 'branch', 'feature');
  await cachedGitFetcher(f.source, f.destination, { ref: 'feature', update: true });
  git(f.source, 'switch', 'feature');
  writeFileSync(join(f.source, 'content'), 'feature');
  git(f.source, 'commit', '-am', 'update');
  const next = git(f.source, 'rev-parse', 'HEAD');
  git(f.source, 'switch', 'main');
  await expect(cachedGitFetcher(f.source, f.destination, { ref: null, update: true })).resolves.toBe(next);
  await cachedGitFetcher(f.source, f.destination, { ref: next, update: true });
  await expect(cachedGitFetcher(f.source, f.destination, { ref: null, update: true })).resolves.toBe(f.sha);
});
