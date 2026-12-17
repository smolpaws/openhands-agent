import { describe, expect, it, vi } from 'vitest';
import {
  actionEventSchema, Agent, AgentResetCondenser, getActionMessage, LLMSummarizingCondenser,
  LocalConversation, NoOpCondenser, PipelineCondenser, RemoteConversation, TestLLM,
} from '../../index.js';

describe('conversation lifecycle capabilities', () => {
  it.each(['local', 'remote'])('exposes cleanup progress through reentrant and repeated %s close', kind => {
    const progress: boolean[][] = [];
    const workspace = {
      registerConversation: vi.fn(),
      registerCost: vi.fn(() => {
        progress.push([conversation.cleanupInitiated, conversation.cleanupComplete]);
        conversation.close();
      }),
    };
    const conversation = kind === 'local'
      ? new LocalConversation({ agent: new Agent({ llm: new TestLLM(), tools: [] }), workspace })
      : new RemoteConversation({ conversationId: 'conversation', host: 'http://localhost', workspace });

    expect([conversation.cleanupInitiated, conversation.cleanupComplete]).toEqual([false, false]);
    conversation.close();
    conversation.close();
    expect(progress).toEqual([[true, false]]);
    expect([conversation.cleanupInitiated, conversation.cleanupComplete]).toEqual([true, true]);
  });

  it('distinguishes a condenser-owned LLM from member or agent models', () => {
    const llm = new TestLLM();
    const summarizer = new LLMSummarizingCondenser({ llm });
    expect(summarizer.getLLM()).toBe(llm);
    expect(new PipelineCondenser([summarizer]).getLLM()).toBeNull();
    expect(new NoOpCondenser().getLLM()).toBeNull();
    expect(new AgentResetCondenser().getLLM()).toBeNull();
  });

  it.each([
    ['finish', { message: '  ' }, '  '],
    ['custom', { message: ' custom summary ' }, ' custom summary '],
    ['custom', { message: '  ' }, null],
    ['custom', { message: 7 }, null],
    ['custom', { data: 'other' }, null],
    ['custom', null, null],
  ] as const)('extracts the action message independently of its wire shape', (name, action, expected) => {
    const event = actionEventSchema.parse({ tool_name: name, action, tool_call_id: 'call',
      tool_call: { id: 'call', name, arguments: '{}', origin: 'completion' } });
    expect(getActionMessage(event)).toBe(expected);
    expect(Object.hasOwn(event, 'message')).toBe(false);
  });
});
