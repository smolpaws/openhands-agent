import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { Agent } from '../../agent/index.js';
import { messageEventSchema, ROOT_PARENT_ID, type Event } from '../../event/index.js';
import { InMemoryFileStore, LocalFileStore, type FileStoreLockOptions } from '../../io/index.js';
import type { LLMClient, LLMCompletionResponse } from '../../llm/client.js';
import { textContent, type LLMProfile, type Message } from '../../llm/index.js';
import { FinishTool } from '../../tool/builtins.js';
import { EventLog } from '../event-log.js';
import { LocalConversation } from '../local-conversation.js';
import { ConversationState } from '../state.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('EventLog', () => {
  it('persists each appended event as an indexed event file', async () => {
    const dir = await tempDir();
    const store = new LocalFileStore(dir);
    const log = new EventLog(store);
    const event = userMessage('00000000-0000-4000-8000-000000000001', 'hello');

    log.append(event);

    expect(log.length).toBe(1);
    const files = store.list('events').filter((filePath) => !posixBaseName(filePath).startsWith('.'));
    expect(files).toEqual(['events/event-00000-00000000-0000-4000-8000-000000000001.json']);
    expect(JSON.parse(store.read('events/event-00000-00000000-0000-4000-8000-000000000001.json'))).toMatchObject({
      id: event.id,
      kind: 'MessageEvent',
      llm_message: { role: 'user' },
    });
  });

  it('persists events without null-valued optional fields like upstream exclude_none', async () => {
    const dir = await tempDir();
    const store = new LocalFileStore(dir);
    const log = new EventLog(store);
    const event = userMessage('00000000-0000-4000-8000-000000000108', 'hello');

    log.append(event);

    const persisted = JSON.parse(store.read('events/event-00000-00000000-0000-4000-8000-000000000108.json')) as Record<string, unknown>;
    expect(persisted).not.toHaveProperty('llm_response_id');
    expect(persisted).not.toHaveProperty('sender');
    expect(persisted).not.toHaveProperty('critic_result');
    const message = persisted.llm_message as Record<string, unknown>;
    expect(message).not.toHaveProperty('tool_calls');
    expect(message).not.toHaveProperty('tool_call_id');
    expect(message).not.toHaveProperty('name');
    expect(message).not.toHaveProperty('reasoning_content');
    expect(message).not.toHaveProperty('responses_reasoning_item');
  });

  it('restores events from an existing event directory on open', async () => {
    const dir = await tempDir();
    const first = new EventLog(new LocalFileStore(dir));
    const events = [
      userMessage('00000000-0000-4000-8000-000000000002', 'first'),
      userMessage('00000000-0000-4000-8000-000000000003', 'second'),
    ];
    events.forEach((event) => first.append(event));

    const restored = new EventLog(new LocalFileStore(dir));

    expect(restored.length).toBe(2);
    expect(restored.getId(1)).toBe(events[1]?.id);
    expect(restored.getIndex(events[0]?.id ?? '')).toBe(0);
    expect(restored.toArray()).toEqual(events);
  });

  it('does not list the events directory on every append as the log grows', () => {
    const store = new CountingListFileStore();
    const log = new EventLog(store);

    for (let i = 0; i < 50; i += 1) {
      log.append(userMessage(`${i.toString(16).padStart(8, '0')}-0000-0000-0000-000000000000`, `e${i}`));
    }

    // The constructor scans once to build the index; the first append has no
    // marker to go on and pays for one listing. Every later append is answered
    // by the marker alone, so the events dir must not be listed again.
    expect(store.listCount).toBeLessThanOrEqual(2);
    expect(log.length).toBe(50);
  });

  it('still syncs when another writer appended, marker or not', () => {
    const store = new InMemoryFileStore();
    const first = new EventLog(store);
    const second = new EventLog(store);

    first.append(userMessage('00000000-0000-4000-8000-000000000001', 'one'));
    first.append(userMessage('00000000-0000-4000-8000-000000000002', 'two'));

    // `second` opened at length 0 and never saw those appends; the marker no
    // longer names its length, so it falls back to counting and lands after them.
    second.append(userMessage('00000000-0000-4000-8000-000000000003', 'three'));

    expect(second.length).toBe(3);
    expect(second.getIndex('00000000-0000-4000-8000-000000000003')).toBe(2);
  });

  it('syncs a legacy log with events but no length marker', () => {
    const store = new InMemoryFileStore();
    const first = new EventLog(store);
    first.append(userMessage('00000000-0000-4000-8000-000000000001', 'one'));

    // Simulate an on-disk log written before the marker existed.
    for (const path of [...store.files.keys()]) {
      if (path.split('/').filter(Boolean).at(-1)?.startsWith('.') === true) {
        store.files.delete(path);
      }
    }

    const reopened = new EventLog(store);
    reopened.append(userMessage('00000000-0000-4000-8000-000000000002', 'two'));
    expect(reopened.length).toBe(2);
  });

  it('refreshes an append-only history without rereading the prefix, including after a marker update was lost', () => {
    const store = new InMemoryFileStore();
    const log = new EventLog(store, 'events', { cacheImmutableEvents: true });
    const state = new ConversationState({ eventLog: log });
    const first = userMessage('00000000-0000-4000-8000-000000000311', 'first');
    state.appendEvent(first);
    // Appended inputs can be mutated by their callers. Use the persisted representation.
    first.timestamp = 'changed after append';
    const read = vi.spyOn(store, 'read');
    const list = vi.spyOn(store, 'list');
    state.events.length = 0;
    state.syncFromDisk();
    expect(state.events[0]?.timestamp).not.toBe(first.timestamp);
    expect(read).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(1);

    // A legacy writer (or a crash between file and marker writes) leaves the old marker.
    const second = userMessage('00000000-0000-4000-8000-000000000312', 'second');
    store.write(`events/event-00001-${second.id}.json`, JSON.stringify(second));
    state.syncFromDisk();
    expect(state.events.map(event => event.id)).toEqual([first.id, second.id]);
    expect(read).toHaveBeenCalledTimes(1);
    read.mockClear();
    state.syncFromDisk();
    expect(read).not.toHaveBeenCalled();

    store.delete(`events/event-00001-${second.id}.json`);
    const replacement = userMessage('00000000-0000-4000-8000-000000000313', 'replacement');
    store.write(`events/event-00001-${replacement.id}.json`, JSON.stringify(replacement));
    state.syncFromDisk();
    expect(state.events[1]?.id).toBe(replacement.id);
    store.delete(`events/event-00001-${replacement.id}.json`);
    expect(() => state.syncFromDisk()).toThrow(/File not found/u);
  });

  it('syncs stale writers from disk and rejects duplicate event ids', async () => {
    const dir = await tempDir();
    const store = new LocalFileStore(dir);
    const first = new EventLog(store);
    const staleSecondWriter = new EventLog(store);
    const event = userMessage('00000000-0000-4000-8000-000000000004', 'same');

    first.append(event);

    expect(() => staleSecondWriter.append(event)).toThrow(/already exists at index 0/u);
    expect(new EventLog(store).toArray().map((restored) => restored.id)).toEqual([event.id]);
  });

  it('checks membership and appends event batches under one lock', () => {
    const store = new CountingMemoryFileStore();
    const log = new EventLog(store);
    const events = [
      userMessage('00000000-0000-4000-8000-000000000104', 'first'),
      userMessage('00000000-0000-4000-8000-000000000105', 'second'),
    ];

    log.appendMultiple(events);

    expect(store.lockCount).toBe(1);
    expect(log.has(events[0]?.id ?? '')).toBe(true);
    expect(log.has('missing')).toBe(false);
    expect(log.toArray()).toEqual(events);
    expect(() => log.appendMultiple([userMessage('dup', 'a'), userMessage('dup', 'b')])).toThrow(/already exists at index 2/u);
  });

  it('appends event batches through the async FileStore lock API', async () => {
    const store = new CountingMemoryFileStore();
    const log = new EventLog(store);
    const events = [
      userMessage('00000000-0000-4000-8000-000000000109', 'first'),
      userMessage('00000000-0000-4000-8000-000000000110', 'second'),
    ];

    await log.appendMultipleAsync(events);

    expect(store.asyncLockCount).toBe(1);
    expect(store.lockCount).toBe(0);
    expect(log.toArray()).toEqual(events);
  });

});

describe('ConversationState disk-backed events', () => {
  it('uses EventLog as source of truth for append and fresh restore', async () => {
    const dir = await tempDir();
    const event = userMessage('00000000-0000-4000-8000-000000000005', 'persist me');
    const state = new ConversationState({ eventLog: new EventLog(new LocalFileStore(dir)) });

    state.appendEvent(event);

    const restored = new ConversationState({ eventLog: new EventLog(new LocalFileStore(dir)) });
    expect(restored.events).toEqual([event]);
  });

  it('can append batches through the EventLog async lock path', async () => {
    const store = new CountingMemoryFileStore();
    const events = [
      userMessage('00000000-0000-4000-8000-000000000111', 'async persist me'),
      userMessage('00000000-0000-4000-8000-000000000112', 'async persist me too'),
    ];
    const state = new ConversationState({ eventLog: new EventLog(store) });

    await expect(state.appendEventsAsync(events)).resolves.toEqual(events);

    expect(store.asyncLockCount).toBe(1);
    expect(store.lockCount).toBe(0);
    expect(state.events).toEqual(events);
  });

  it('seeds missing constructor events with one EventLog lock', () => {
    const store = new CountingMemoryFileStore();
    const eventLog = new EventLog(store);
    const alreadyPersisted = userMessage('00000000-0000-4000-8000-000000000106', 'already');
    const missing = userMessage('00000000-0000-4000-8000-000000000107', 'missing');
    eventLog.append(alreadyPersisted);
    store.lockCount = 0;

    const state = new ConversationState({ eventLog, events: [alreadyPersisted, missing] });

    expect(store.lockCount).toBe(1);
    expect(state.events.map((event) => event.id)).toEqual([alreadyPersisted.id, missing.id]);
  });

  it('rejects events whose explicit parent_id is not already indexed', () => {
    const log = new EventLog(new InMemoryFileStore());
    const event = messageEventSchema.parse({
      id: '00000000-0000-4000-8000-000000000114',
      source: 'user',
      parent_id: '00000000-0000-4000-8000-00000000bad',
      llm_message: { role: 'user', content: [textContent('orphan')] },
    });

    expect(() => log.append(event)).toThrow(/does not exist/u);

    // A root parent is always accepted, and so is an indexed parent.
    const rooted = messageEventSchema.parse({
      id: '00000000-0000-4000-8000-000000000115',
      source: 'user',
      parent_id: ROOT_PARENT_ID,
      llm_message: { role: 'user', content: [textContent('rooted')] },
    });
    expect(() => log.append(rooted)).not.toThrow();
  });

});

describe('LocalConversation event log persistence', () => {
  it('persists user events to a conversation directory and restores them after restart', async () => {
    const conversationsDir = await tempDir();
    const conversationId = 'conv-00000000-0000-4000-8000-000000000006';
    const first = new LocalConversation({
      agent: fakeAgent(),
      conversationsDir,
      conversationId,
    });

    first.sendMessage('hello after restart');

    const restored = new LocalConversation({
      agent: fakeAgent(),
      conversationsDir,
      conversationId,
    });

    expect(restored.conversationId).toBe(conversationId);
    expect(restored.state.events).toHaveLength(1);
    expect(restored.state.events[0]).toMatchObject({
      kind: 'MessageEvent',
      llm_message: { role: 'user', content: [{ type: 'text', text: 'hello after restart' }] },
    });
  });
});

class CountingMemoryFileStore extends InMemoryFileStore {
  lockCount = 0;
  asyncLockCount = 0;

  lock<T>(filePath: string, callback: () => T, options?: FileStoreLockOptions): T {
    this.lockCount += 1;
    return super.lock(filePath, callback, options);
  }

  async lockAsync<T>(filePath: string, callback: () => T | Promise<T>, options?: FileStoreLockOptions): Promise<T> {
    this.asyncLockCount += 1;
    return super.lockAsync(filePath, callback, options);
  }
}

class CountingListFileStore extends InMemoryFileStore {
  listCount = 0;

  override list(filePath: string): string[] {
    this.listCount += 1;
    return super.list(filePath);
  }
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'openhands-event-log-'));
  tempDirs.push(dir);
  return dir;
}

function posixBaseName(filePath: string): string {
  return filePath.split('/').filter(Boolean).at(-1) ?? filePath;
}

function userMessage(id: string, text: string): Event {
  return messageEventSchema.parse({
    id,
    source: 'user',
    llm_message: {
      role: 'user',
      content: [textContent(text)],
    },
  });
}

function fakeAgent(): Agent {
  return new Agent({ llm: new FakeLLM(), tools: [FinishTool.create()] });
}

class FakeLLM implements LLMClient {
  readonly profile: LLMProfile = {
    profileId: 'fake',
    providerId: 'fake',
    model: 'fake',
    baseUrl: null,
    openAiApiMode: 'chat_completions',
    temperature: null,
    topP: null,
    topK: null,
    maxInputTokens: null,
    maxOutputTokens: null,
    timeoutSeconds: null,
    reasoningEffort: null,
    reasoningSummary: null,
    promptCacheRetention: null,
    promptCacheKey: null,
    headers: {},
    useProfileKeyOverride: false,
  };

  complete(_messages: readonly Message[]): Promise<LLMCompletionResponse> {
    throw new Error('FakeLLM should not be called by persistence tests');
  }
}
