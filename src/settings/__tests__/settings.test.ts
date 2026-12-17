import { z } from 'zod';
import { describe, expect, it } from 'vitest';

import {
  AGENT_SETTINGS_SCHEMA_VERSION,
  CONVERSATION_SETTINGS_SCHEMA_VERSION,
  RAW_LLM_FIELDS_IGNORED_WHEN_PROFILE_SELECTED,
  acpAgentSettingsSchema,
  clearRawLlmFieldsWhenProfileSelected,
  conversationSettingsSchema,
  defaultAgentSettings,
  openHandsAgentSettingsSchema,
  validateAgentSettings,
} from '../index.js';

describe('ConversationSettings', () => {
  it('parses persisted conversation settings without confirmation/security fields', () => {
    const settings = conversationSettingsSchema.parse({ max_iterations: 42 });

    expect(settings.schema_version).toBe(CONVERSATION_SETTINGS_SCHEMA_VERSION);
    expect(settings.max_iterations).toBe(42);
    expect(() => conversationSettingsSchema.parse({ confirmation_mode: true })).toThrow();
    expect(() => conversationSettingsSchema.parse({ security_analyzer: 'llm' })).toThrow();
  });

  it('supplies runtime defaults for existing settings and describes conditional fields', () => {
    expect(conversationSettingsSchema.parse({ schema_version: 1 })).toMatchObject({
      default_runtime: 'local', worktree_base: 'default_branch', worktree_base_ref: null,
      worktree_branch_prefix: 'openhands/', container_memory: null, container_cpus: null, container_browser: true,
    });
    const spec = z.toJSONSchema(conversationSettingsSchema).properties;
    expect(spec?.default_runtime).toMatchObject({ enum: ['local', 'worktree', 'docker'] });
    expect(spec?.worktree_base_ref).toMatchObject({
      openhands_settings_section: { key: 'runtime' },
      openhands_settings: { prominence: 'major', depends_on: ['default_runtime=worktree', 'worktree_base=ref'] },
    });
    expect(spec?.container_browser).toMatchObject({ openhands_settings: { depends_on: ['default_runtime=docker'] } });
  });

  it.each([
    { worktree_base: 'ref' }, { worktree_base_ref: '-invalid' },
    { worktree_branch_prefix: '-b' }, { container_memory: 'lots' }, { container_memory: '' }, { container_cpus: 0.001 },
  ])('refuses unusable runtime settings (%j)', patch => {
    expect(() => conversationSettingsSchema.parse(patch)).toThrow();
  });

  it.each(['512m', '4 GB', '2GiB'])('accepts supported runtime settings including %s memory', memory => {
    const values = { worktree_base: 'ref', worktree_base_ref: 'origin/release', worktree_branch_prefix: '',
      default_runtime: 'docker', container_memory: memory, container_cpus: 0.01, container_browser: false };
    expect(conversationSettingsSchema.parse(values)).toMatchObject(values);
  });

  it('validates observability metadata and tags', () => {
    expect(conversationSettingsSchema.parse({ observability_metadata: { repo: 'OpenHands/sdk' } }).observability_metadata)
      .toEqual({ repo: 'OpenHands/sdk' });
    expect(conversationSettingsSchema.parse({ observability_tags: ['sdk', 'local'] }).observability_tags)
      .toEqual(['sdk', 'local']);

    expect(() => conversationSettingsSchema.parse({ observability_metadata: { '': 'missing-key' } })).toThrow();
    expect(() => conversationSettingsSchema.parse({ observability_metadata: [] })).toThrow();
    expect(() => conversationSettingsSchema.parse({ observability_tags: [1, 2] })).toThrow();
  });

  it('validates observability span names', () => {
    expect(conversationSettingsSchema.parse({ observability_span_name: 'conversation.run' }).observability_span_name)
      .toBe('conversation.run');
    expect(conversationSettingsSchema.parse({}).observability_span_name).toBeNull();

    expect(() => conversationSettingsSchema.parse({ observability_span_name: '' })).toThrow();
    expect(() => conversationSettingsSchema.parse({ observability_span_name: 42 })).toThrow();
    expect(() => conversationSettingsSchema.parse({ observability_span_name: 'bad name' })).toThrow();
    expect(() => conversationSettingsSchema.parse({ observability_span_name: 'a'.repeat(129) })).toThrow();
  });
});

describe('AgentSettings', () => {
  it('parses profile-first OpenHands agent settings', () => {
    const settings = openHandsAgentSettingsSchema.parse({
      llm_profile_ref: 'default',
      tools: [{ name: 'TerminalTool' }, { name: 'task_tool_set' }],
      tool_concurrency_limit: 3,
    });

    expect(settings.schema_version).toBe(AGENT_SETTINGS_SCHEMA_VERSION);
    expect(settings.agent_kind).toBe('openhands');
    expect(settings.agent).toBe('CodeActAgent');
    expect(settings.llm_profile_ref).toBe('default');
    expect(settings.tools).toEqual([{ name: 'TerminalTool', params: {} }, { name: 'task_tool_set', params: {} }]);
    expect(settings.tool_concurrency_limit).toBe(3);
    expect(JSON.stringify(settings)).not.toMatch(/api[_-]?key|"llm"/iu);
  });

  it('keeps OpenHandsAgentSettings aligned with canonical Python agent fields at the profile seam', () => {
    const settings = openHandsAgentSettingsSchema.parse({
      agent_kind: 'openhands',
      llm_profile_ref: 'cat-prod',
      agent: 'CodeActAgent',
      tools: [{ name: 'TerminalTool' }],
      tool_concurrency_limit: 2,
      mcp_config: { mcpServers: {} },
      condenser: { condenser_kind: 'noop' },
      verification: {},
    });

    expect(Object.keys(settings).sort()).toEqual([
      'active_meta_profile',
      'agent',
      'agent_kind',
      'condenser',
      'enable_classify_and_switch_llm_tool',
      'llm_profile_ref',
      'mcp_config',
      'meta_profile',
      'meta_profile_llms',
      'persona',
      'schema_version',
      'tool_concurrency_limit',
      'tools',
      'verification',
    ]);
    expect(settings.llm_profile_ref).toBe('cat-prod');
    expect(settings.mcp_config).toEqual({ mcpServers: {} });
    expect(JSON.stringify(settings)).not.toMatch(/api[_-]?key|agent_context|"llm"/iu);
  });

  it('clears raw LLM fields when a profile is selected', () => {
    const llm = clearRawLlmFieldsWhenProfileSelected({
      profileId: ' default ',
      provider: 'openai',
      model: 'gpt-5',
      openaiApiMode: 'responses',
      baseUrl: 'https://api.example.test',
      apiVersion: '2024-01-01',
      timeout: 60,
      temperature: 0.1,
      topP: 0.9,
      topK: 40,
      maxInputTokens: 1000,
      maxOutputTokens: 2000,
      reasoningEffort: 'high',
      reasoningSummary: 'auto',
      promptCacheRetention: '24h',
      promptCacheKey: 'conversation-cache-key',
      inputCostPerToken: 0.1,
      outputCostPerToken: 0.2,
      encrypted_reasoning: 'kept',
    });

    expect(RAW_LLM_FIELDS_IGNORED_WHEN_PROFILE_SELECTED).toEqual([
      'provider',
      'model',
      'openaiApiMode',
      'baseUrl',
      'apiVersion',
      'timeout',
      'temperature',
      'topP',
      'topK',
      'maxInputTokens',
      'maxOutputTokens',
      'reasoningEffort',
      'reasoningSummary',
      'promptCacheRetention',
      'promptCacheKey',
      'inputCostPerToken',
      'outputCostPerToken',
    ]);
    for (const field of RAW_LLM_FIELDS_IGNORED_WHEN_PROFILE_SELECTED) {
      expect(llm[field]).toBeUndefined();
    }
    expect(llm.profileId).toBe(' default ');
    expect(llm.encrypted_reasoning).toBe('kept');
  });

  it('leaves raw LLM fields untouched without a selected profile', () => {
    const llm = { profileId: ' ', provider: 'openai', model: 'gpt-5' };

    expect(clearRawLlmFieldsWhenProfileSelected(llm)).toBe(llm);
    expect(llm).toEqual({ profileId: ' ', provider: 'openai', model: 'gpt-5' });
  });

  it('defaults a missing discriminator to OpenHands and rejects cross-variant fields', () => {
    expect(validateAgentSettings({ llm_profile_ref: 'default' }).agent_kind).toBe('openhands');
    expect(() => validateAgentSettings({ agent_kind: 'openhands', llm_profile_ref: 'default', acp_server: 'codex' })).toThrow();
    expect(() => validateAgentSettings({ agent_kind: 'acp', llm_profile_ref: 'default' })).toThrow();
  });

  it('parses ACP agent settings without embedded credentials', () => {
    const settings = acpAgentSettingsSchema.parse({
      agent_kind: 'acp',
      acp_server: 'codex',
      acp_command: ['codex-acp'],
      acp_args: ['--flag'],
      acp_model: 'gpt-5.5/medium',
    });

    expect(settings.acp_server).toBe('codex');
    expect(settings.acp_command).toEqual(['codex-acp']);
    expect(settings.acp_args).toEqual(['--flag']);
    expect(settings.acp_prompt_timeout).toBe(1800);
    expect(settings.acp_startup_timeout).toBe(90);
    expect(JSON.stringify(settings)).not.toMatch(/api[_-]?key|secrets|agent_context|"llm"/iu);
  });

  it('defaults acp_startup_timeout without disabling an explicit override', () => {
    expect(acpAgentSettingsSchema.parse({ agent_kind: 'acp', acp_server: 'codex' }).acp_startup_timeout).toBe(90);
    expect(acpAgentSettingsSchema.parse({ agent_kind: 'acp', acp_server: 'codex', acp_startup_timeout: 120 }).acp_startup_timeout).toBe(120);
  });

  it('returns profile-first defaults', () => {
    expect(defaultAgentSettings('default').llm_profile_ref).toBe('default');
    expect(defaultAgentSettings('default').tools).toBeNull();
  });

  it('preserves the tools tri-state (null = SDK default vs empty list vs explicit list)', () => {
    const defaulted = openHandsAgentSettingsSchema.parse({ llm_profile_ref: 'd' });
    const bare = openHandsAgentSettingsSchema.parse({ llm_profile_ref: 'd', tools: [] });
    const explicit = openHandsAgentSettingsSchema.parse({ llm_profile_ref: 'd', tools: [{ name: 'terminal' }] });

    expect(defaulted.tools).toBeNull();
    expect(bare.tools).toEqual([]);
    expect(explicit.tools).toEqual([{ name: 'terminal', params: {} }]);
    expect(openHandsAgentSettingsSchema.parse(JSON.parse(JSON.stringify(defaulted))).tools).toBeNull();
  });
});
