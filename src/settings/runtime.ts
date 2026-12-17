import { z } from 'zod';

export const conversationRuntimeSchema = z.enum(['local', 'docker']);
const worktreeBase = z.enum(['default_branch', 'head', 'ref']).default('default_branch');
const worktreeRef = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u).nullable().default(null);
const branchPrefix = z.string().regex(/^([A-Za-z0-9][A-Za-z0-9._/-]*)?$/u).default('openhands/');
const memory = z.string().regex(/^\d+(\.\d+)? ?[kKmMgGtTpP]?[iI]?[bB]?$/u).nullable().default(null);
const cpus = z.number().min(0.01).nullable().default(null);
const browser = z.boolean().default(true);

export const conversationContainerOptionsSchema = z.strictObject({ memory, cpus, browser });
export const conversationWorktreeOptionsSchema = z.strictObject({
  base: worktreeBase, ref: worktreeRef, branch_prefix: branchPrefix,
}).refine(value => value.base !== 'ref' || value.ref !== null, {
  message: 'A ref base needs a ref', path: ['ref'],
});

export type ConversationRuntime = z.infer<typeof conversationRuntimeSchema>;
export type ConversationContainerOptions = z.input<typeof conversationContainerOptionsSchema>;
export type ConversationWorktreeOptions = z.input<typeof conversationWorktreeOptionsSchema>;

function runtimeSetting(label: string, ...dependencies: string[]) {
  return {
    openhands_settings_section: { key: 'runtime', label: 'Runtime', variant: null },
    openhands_settings: { label, prominence: 'major', depends_on: dependencies, variant: null },
  };
}

export const runtimeSettingsFields = {
  default_runtime: z.enum(['local', 'worktree', 'docker']).default('local').meta(runtimeSetting('Default runtime')),
  worktree_base: worktreeBase.meta(runtimeSetting('Create worktrees from', 'default_runtime=worktree')),
  worktree_base_ref: worktreeRef.meta(runtimeSetting('Ref', 'default_runtime=worktree', 'worktree_base=ref')),
  worktree_branch_prefix: branchPrefix.meta(runtimeSetting('Branch name prefix', 'default_runtime=worktree')),
  container_memory: memory.meta(runtimeSetting('Container memory limit', 'default_runtime=docker')),
  container_cpus: cpus.meta(runtimeSetting('Container CPU limit', 'default_runtime=docker')),
  container_browser: browser.meta(runtimeSetting('Browser in containers', 'default_runtime=docker')),
};
