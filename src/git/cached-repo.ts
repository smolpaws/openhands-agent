import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { LocalFileStore } from '../io/index.js';

const execute = promisify(execFile);
const fullSha = /^[a-f\d]{40}$/iu;
const objectId = /^[a-f\d]{4,40}$/iu;
const branchMarker = 'openhands.requested-branch';

class UnreachableRemoteError extends Error {}
class UnavailableRefError extends Error {
  constructor() { super('Git cache checkout failed: requested ref is unavailable'); }
}

export interface CachedGitOptions { readonly ref: string | null; readonly update: boolean; readonly strict?: boolean }

interface Candidate { source: string; cached?: string; branch?: string }
interface Selection { commit: string; branch?: string; pinned: boolean }

async function git(directory: string, ...args: string[]): Promise<string> {
  try {
    const { stdout } = await execute('git', ['-c', 'core.hooksPath=/dev/null', '-C', directory, ...args], {
      timeout: 60_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return stdout.trim();
  } catch {
    // Arguments and stderr can contain authenticated remote URLs.
    throw new Error(`Git cache ${args[0]} failed`);
  }
}

async function requestedCandidates(directory: string, ref: string): Promise<Candidate[]> {
  if (fullSha.test(ref)) return [];
  const qualifier = /^(?:refs\/heads\/|refs\/remotes\/origin\/|origin\/)/u.exec(ref)?.[0];
  const name = qualifier ? ref.slice(qualifier.length) : ref;
  if (name === 'HEAD' || name.startsWith('-')) throw new Error('Unsupported Git cache ref');
  if (!qualifier && ref.startsWith('refs/')) {
    await git(directory, 'check-ref-format', ref);
    return [ref.startsWith('refs/tags/') ? { source: ref, cached: ref } : { source: ref }];
  }
  // Validate a literal name. check-ref-format --branch alone expands checkout shorthand.
  await git(directory, 'check-ref-format', `refs/heads/${name}`);
  const branch = { source: `refs/heads/${name}`, cached: `refs/remotes/origin/${name}`, branch: name };
  if (qualifier) return [branch];
  const tag = `refs/tags/${name}`;
  return [branch, { source: tag, cached: tag }];
}

async function cachedSelection(directory: string, candidates: Candidate[], ref: string): Promise<Selection | null> {
  for (const candidate of candidates) {
    if (!candidate.cached) continue;
    if (await git(directory, 'symbolic-ref', '-q', candidate.cached).catch(() => null)) continue;
    const commit = await git(directory, 'rev-parse', '--verify', '--end-of-options', `${candidate.cached}^{commit}`).catch(() => null);
    if (commit) return { commit, ...(candidate.branch ? { branch: candidate.branch } : {}), pinned: !candidate.branch };
  }
  if (objectId.test(ref)) {
    const commit = await git(directory, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).catch(() => null);
    if (commit?.startsWith(ref.toLowerCase())) return { commit, pinned: true };
  }
  return null;
}

export async function isCachedGitPinned(directory: string, ref?: string): Promise<boolean> {
  try {
    if (ref !== undefined) return (await cachedSelection(directory, await requestedCandidates(directory, ref), ref))?.pinned ?? false;
    await git(directory, 'rev-parse', '--verify', 'HEAD');
    return await git(directory, 'symbolic-ref', '--quiet', 'HEAD').then(() => false, () => true);
  } catch { return false; }
}

/** An online negative answer invalidates the named cache, unlike a transport failure. */
async function advertisedRef(directory: string, candidates: Candidate[]): Promise<Candidate | undefined> {
  const output = await git(directory, 'ls-remote', '--refs', 'origin', ...candidates.map(candidate => candidate.source))
    .catch(() => { throw new UnreachableRemoteError('Git cache fetch failed'); });
  const names = new Set(output.split('\n').map(line => line.split('\t')[1]));
  for (const candidate of candidates) {
    if (candidate.cached && !names.has(candidate.source)) await git(directory, 'update-ref', '--no-deref', '-d', candidate.cached);
  }
  return candidates.find(candidate => names.has(candidate.source));
}

async function selectRef(directory: string, ref: string, options: CachedGitOptions, followTags: boolean): Promise<Selection> {
  const candidates = await requestedCandidates(directory, ref);
  if (!options.update || fullSha.test(ref)) {
    const cached = await cachedSelection(directory, candidates, ref);
    if (cached) return cached;
    if (!options.update) throw new UnavailableRefError();
  }
  let candidate: Candidate | undefined;
  if (candidates.length) {
    try { candidate = await advertisedRef(directory, candidates); }
    catch (error) {
      if (!(error instanceof UnreachableRemoteError) || options.strict) throw error;
      const cached = await cachedSelection(directory, candidates, ref);
      if (cached) return cached;
      throw error;
    }
    if (!candidate && !objectId.test(ref)) throw new UnavailableRefError();
  }
  if (!candidate) {
    try {
      await git(directory, 'fetch', '--no-tags', 'origin', ref);
      const commit = await git(directory, 'rev-parse', '--verify', 'FETCH_HEAD^{commit}');
      if (commit.startsWith(ref.toLowerCase())) return { commit, pinned: true };
    } catch {
      // Servers commonly require fetching reachable history before resolving a short ID.
      const shallow = await git(directory, 'rev-parse', '--is-shallow-repository') === 'true';
      try {
        await git(directory, 'fetch', ...(shallow ? ['--unshallow'] : []), 'origin',
          '+refs/heads/*:refs/remotes/origin/*', '+refs/tags/*:refs/tags/*');
      }
      catch { if (options.strict) throw new Error('Git cache fetch failed'); }
      const cached = await cachedSelection(directory, [], ref);
      if (cached) return cached;
    }
    throw new UnavailableRefError();
  }
  try {
    // Explicit destinations are written only after verification, without dereferencing symbolic cache refs.
    await git(directory, 'fetch', '--refmap=', ...(followTags ? [] : ['--no-tags']), 'origin', candidate.source);
  } catch (error) {
    // A name can disappear between advertisement and fetch. Never use a since-deleted ref offline.
    const rechecked = await advertisedRef(directory, [candidate]).catch((probeError: unknown) => {
      if (probeError instanceof UnreachableRemoteError) return candidate;
      throw probeError;
    });
    if (!rechecked) throw new UnavailableRefError();
    const cached = !options.strict && await cachedSelection(directory, [rechecked], '');
    if (cached) return cached;
    throw error;
  }
  const commit = await git(directory, 'rev-parse', '--verify', 'FETCH_HEAD^{commit}').catch(() => null);
  if (!commit) {
    if (candidate.cached) await git(directory, 'update-ref', '--no-deref', '-d', candidate.cached);
    throw new UnavailableRefError();
  }
  if (candidate.cached) {
    const object = await git(directory, 'rev-parse', '--verify', 'FETCH_HEAD');
    await git(directory, 'update-ref', '--no-deref', candidate.cached, object);
  }
  return { commit, ...(candidate.branch ? { branch: candidate.branch } : {}), pinned: candidate.source.startsWith('refs/tags/') };
}

/** For disposable SDK cache directories only: updates discard edits to tracked files. */
export async function cachedGitFetcher(url: string, destination: string, options: CachedGitOptions): Promise<string> {
  await mkdir(dirname(destination), { recursive: true });
  const lockStore = new LocalFileStore(dirname(destination));
  return lockStore.lockAsync(`.${basename(destination)}.git-cache.lock`, async () => {
    const existing = existsSync(join(destination, '.git'));
    if (!existing) await git(dirname(destination), 'clone', '--', url, destination);
    const remembered = await git(destination, 'config', '--get', branchMarker).catch(() => null);
    const ref = options.ref || (options.update && remembered ? `refs/heads/${remembered}` : null);
    if (ref) {
      try {
        const selected = await selectRef(destination, ref, { ...options, update: options.update || !existing }, !options.ref);
        await git(destination, 'checkout', '--force', '--detach', selected.commit);
        if (selected.branch) await git(destination, 'config', '--local', branchMarker, selected.branch);
        else if (remembered) await git(destination, 'config', '--local', '--unset-all', branchMarker);
        return selected.commit;
      } catch (error) {
        if (options.ref || options.strict || !(error instanceof UnavailableRefError)) throw error;
        // A no-ref update may return to the default branch after the remembered one is deleted.
        await git(destination, 'config', '--local', '--unset-all', branchMarker);
      }
    }
    if (existing && options.update) {
      try { await git(destination, 'fetch', 'origin', '--tags'); }
      catch (error) {
        if (options.strict) throw error;
        return git(destination, 'rev-parse', 'HEAD');
      }
      const branch = await git(destination, 'symbolic-ref', '--quiet', '--short', 'HEAD').catch(() => null);
      if (branch) await git(destination, 'reset', '--hard', `refs/remotes/origin/${branch}`).catch(() => undefined);
      else {
        const defaultRef = await git(destination, 'symbolic-ref', 'refs/remotes/origin/HEAD').catch(() => null);
        const commit = defaultRef?.startsWith('refs/remotes/origin/')
          ? await cachedSelection(destination, [{ source: defaultRef, cached: defaultRef }], '') : null;
        if (commit) await git(destination, 'checkout', '--force', '--detach', commit.commit);
      }
    }
    return git(destination, 'rev-parse', 'HEAD');
  }, { recoverStaleLocks: false, timeoutSeconds: 65 });
}
