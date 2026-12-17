import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { getPriority, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { TerminalExecutor } from '../index.js';

it.skipIf(process.platform === 'win32')('prefixes the shell argv with nice by default and respects a case-insensitive none', async () => {
  const root = await mkdtemp(join(tmpdir(), 'terminal-priority-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const wrapper = join(root, 'nice');
  try {
    await writeFile(wrapper, '#!/bin/sh\nprintf "%s\\n" "$@" > priority-args\nshift 2\nexec "$@"\n');
    await chmod(wrapper, 0o755);
    Object.defineProperty(process, 'platform', { value: 'linux' });
    vi.stubEnv('PATH', root + delimiter + process.env.PATH);
    vi.stubEnv('OH_TERMINAL_PROCESS_PRIORITY', undefined);
    const executor = new TerminalExecutor({ workingDir: root });
    const command = 'printf "%s" "two words" | cat; exit 7';
    const result = await executor.execute({ command });
    expect(result).toMatchObject({ exit_code: 7, text: 'two words', command });
    expect(await readFile(join(root, 'priority-args'), 'utf8')).toBe(['-n', '10', '/bin/sh', '-c', command, ''].join('\n'));

    await rm(join(root, 'priority-args'));
    vi.stubEnv('OH_TERMINAL_PROCESS_PRIORITY', ' NONE ');
    expect(await executor.execute({ command })).toMatchObject({ exit_code: 7, text: 'two words', command });
    await expect(readFile(join(root, 'priority-args'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    Object.defineProperty(process, 'platform', platform);
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it.runIf(process.platform === 'linux')('lowers the CPU priority of commands launched by the terminal shell', async () => {
  const executor = new TerminalExecutor({ workingDir: tmpdir() });
  const command = "sh -c 'ps -o ni= -p $$'";
  try {
    vi.stubEnv('OH_TERMINAL_PROCESS_PRIORITY', 'none');
    const inherited = await executor.execute({ command });
    expect(inherited.exit_code).toBe(0);
    expect(Number(inherited.text)).toBe(getPriority());
    vi.stubEnv('OH_TERMINAL_PROCESS_PRIORITY', '');
    const lowered = await executor.execute({ command });
    expect(lowered.exit_code).toBe(0);
    expect(Number(lowered.text)).toBe(Math.min(19, getPriority() + 10));
  } finally { vi.unstubAllEnvs(); }
});
