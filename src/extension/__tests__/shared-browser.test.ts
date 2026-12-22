import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { activeBranch, appendEntry, createConversation, deleteConversation, putRun } from '@src/store/conversations';
import { closeDb } from '@src/store/db';
import { getLive, setLive } from '@src/store/settings';
import { EMPTY_GUARDS, ZERO_USAGE } from '@src/store/types';
import type { RunRecord } from '@src/store/types';
import { createDispatch } from '../shared-browser';
import { indexRun, RECEIPTS_KEY } from '../task-history';
import type { RunManager } from '../run-manager';

const manager = {
  isRunning: () => false,
  broker: { promptsOf: () => [] },
  permissions: { ready: async () => undefined },
  scope: {
    tabsOf: async () => [1],
    conversationOf: async () => null,
    add: vi.fn(async () => ({ ok: true }) as { ok: boolean; reason?: string }),
  },
  setLivePair: setLive,
  submitTask: vi.fn(async () => 'submitted'),
  stopTask: vi.fn(() => false),
};
const dispatch = () => createDispatch(manager as unknown as RunManager);

let local: Record<string, unknown>;
let reads: string[];
beforeEach(() => {
  vi.clearAllMocks();
  reads = [];
  local = {
    'nb.providers': [
      {
        id: 'p',
        kind: 'ollama',
        name: 'Local',
        baseUrl: 'http://user:password@example.test',
        models: [{ name: 'qwen3' }, { name: 'another-model' }, { name: 'bad', noToolCalling: true }],
      },
    ],
    'nb.keys': { p: 'never-read-this' },
    'nb.settings': { defaultMode: 'ask' },
  };
  const area = (state: Record<string, unknown>) => ({
    get: async (keys: string | string[]) => {
      const names = Array.isArray(keys) ? keys : [keys];
      reads.push(...names);
      return Object.fromEntries(names.map(k => [k, state[k]]));
    },
    set: async (items: Record<string, unknown>) => void Object.assign(state, structuredClone(items)),
  });
  const tabs = [
    { id: 1, windowId: 4, active: true, url: 'https://example.com/?secret=1' },
    { id: 2, windowId: 4, active: false, url: 'https://example.com/?secret=1' },
    { id: 3, windowId: 6, active: true, incognito: true, url: 'https://example.com/' },
    { id: 4, windowId: 7, active: true, url: 'chrome://settings/' },
  ];
  vi.stubGlobal('chrome', {
    storage: { local: area(local), session: area({}) },
    tabs: { query: async () => tabs, get: async (id: number) => tabs.find(t => t.id === id) },
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await closeDb();
  globalThis.indexedDB = new IDBFactory();
});

it('projects only provider/model metadata and switches real roles without enabling Jev', async () => {
  const call = dispatch();
  const providers = JSON.stringify(await call('models.list', {}, 'list'));
  expect(providers).toContain('qwen3');
  expect(providers).not.toMatch(/password|never-read-this/);
  await call('models.set', { provider: 'p', model: 'qwen3', reasoning: 'high' }, 'agent');
  await call('models.set', { provider: 'jev', model: 'jev-other', role: 'decision' }, 'decision');
  for (const role of ['fast', 'capable'])
    await call('models.set', { provider: 'p', model: 'another-model', role }, role);
  await expect(call('models.current', {}, 'read')).resolves.toMatchObject({
    agent: { provider: 'p', model: 'qwen3', reasoning: 'high' },
    decision: { provider: 'jev', model: 'jev-other', enabled: false, routing_enabled: false },
    fast: { provider: 'p', model: 'another-model' },
    capable: { provider: 'p', model: 'another-model' },
  });
  await expect(call('models.set', { provider: 'p', model: 'bad' }, 'bad')).rejects.toMatchObject({
    code: 'MODEL_UNAVAILABLE',
  });
  await expect(call('models.set', { provider: 'p', model: 'qwen3', role: 'planner' }, 'old')).rejects.toMatchObject({
    code: 'INVALID_ARGUMENT',
  });
  const c = await createConversation({ mode: 'ask' });
  await call('models.set', { chat_id: c.id, provider: 'p', model: 'another-model' }, 'local');
  expect(await getLive(c.id)).toMatchObject({ model: { providerId: 'p', model: 'another-model' } });
  await expect(call('models.current', {}, 'read')).resolves.toMatchObject({ agent: { model: 'qwen3' } });
  expect(reads).not.toContain('nb.keys');
});

it('binds by tab ID only and never moves another chat’s tab or lowers policy', async () => {
  const call = dispatch();
  const tabs = await call('tabs.list', {}, 'tabs');
  expect(tabs).toMatchObject({ tabs: [{ tab_id: 1 }, { tab_id: 2 }] });
  expect(JSON.stringify(tabs)).not.toContain('example.com');
  for (const tab_id of [3, 4])
    await expect(call('chat.new', { tab_id }, 'tab' + tab_id)).rejects.toMatchObject({ code: 'TAB_UNAVAILABLE' });
  for (const reason of ['blocked', 'owned']) {
    manager.scope.add.mockResolvedValueOnce({ ok: false, reason });
    await expect(call('task.start', { message: 'hello', tab_id: 1 }, reason)).rejects.toMatchObject({
      code: reason === 'blocked' ? 'SITE_BLOCKED' : 'TAB_OWNED',
    });
  }
  await expect(call('chat.list', {}, 'list')).resolves.toMatchObject({ chats: [] });
  await expect(call('task.start', { message: 'hello', mode: 'auto' }, 'unsafe')).rejects.toMatchObject({
    code: 'INVALID_ARGUMENT',
  });
  await expect(call('answer', { answer: 'approve' }, 'answer')).rejects.toMatchObject({ code: 'UNKNOWN_ACTION' });
  await expect(call('task.start', { message: 'card 4242 4242 4242 4242' }, 'card')).rejects.toMatchObject({
    code: 'SIDEBAR_REQUIRED',
  });
  expect(manager.submitTask).not.toHaveBeenCalled();
});

it('deduplicates concurrent and restarted submissions and reconciles the original ID without persisting a prompt', async () => {
  const call = dispatch();
  const args = { message: 'private-message', tab_id: 1 };
  const [a, b] = await Promise.all([call('task.start', args, 'same'), call('task.start', args, 'same')]);
  expect(a).toEqual(b);
  expect(await dispatch()('task.start', args, 'same')).toEqual(a);
  expect(manager.submitTask).toHaveBeenCalledOnce();
  await expect(call('request.status', { id: 'same' }, 'check')).resolves.toMatchObject({
    status: 'accepted',
    result: a,
  });
  await expect(call('task.start', { message: 'different' }, 'same')).rejects.toMatchObject({
    code: 'REQUEST_CONFLICT',
  });
  expect(JSON.stringify(local[RECEIPTS_KEY])).not.toContain(args.message);
  manager.submitTask.mockRejectedValueOnce(new Error('private-diagnostic'));
  await expect(call('task.start', args, 'pending')).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
  await expect(dispatch()('task.start', args, 'pending')).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
  expect(manager.submitTask).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(local[RECEIPTS_KEY])).not.toContain('private-diagnostic');
});

it('retrieves an older run by its original branch without leaking tool inputs, mixing turns or cancelling a newer run', async () => {
  const call = dispatch();
  const c = await createConversation({ mode: 'ask' });
  const first = await appendEntry(c.id, {
    type: 'message',
    message: {
      role: 'user',
      parts: [
        { type: 'text', text: 'Hello' },
        { type: 'text', text: 'private-outline', attached: { kind: 'outline', label: 'page' } },
      ],
    },
  });
  const record: RunRecord = {
    conversationId: c.id,
    runId: 'first',
    leafEntryId: first.id,
    status: 'running',
    steering: [],
    turns: 0,
    usage: ZERO_USAGE,
    guards: EMPTY_GUARDS,
    debt: [],
    tabs: [1],
    startedAt: '',
    updatedAt: '',
  };
  await putRun(record);
  await indexRun(record);
  await appendEntry(c.id, { type: 'intent', toolCallId: 'tool', tool: 'read', args: { secret: 'private-input' } });
  await appendEntry(c.id, {
    type: 'message',
    message: {
      role: 'tool',
      parts: [{ type: 'tool-result', toolCallId: 'tool', toolName: 'read', isError: false, text: 'private-output' }],
    },
  });
  await appendEntry(c.id, {
    type: 'message',
    message: { role: 'assistant', parts: [{ type: 'text', text: 'Original answer' }] },
  });
  await indexRun({ ...record, status: 'done', outcome: 'success', turns: 1 });
  expect(await activeBranch(c.id)).toHaveLength(4);
  const second = await appendEntry(c.id, {
    type: 'message',
    message: { role: 'user', parts: [{ type: 'text', text: 'Later' }] },
  });
  await putRun({ ...record, runId: 'second', leafEntryId: second.id });
  const args = { task_id: 'first' };
  await expect(call('task.result', args, 'result')).resolves.toMatchObject({
    status: 'done',
    outcome: 'success',
    result: 'Original answer',
  });
  const events = await call('task.events', { ...args, after: 1, limit: 2 }, 'log');
  expect(events).toMatchObject({
    events: [{ type: 'tool_start' }, { type: 'tool_end', status: 'done' }],
    has_more: true,
    next_after: 3,
  });
  expect(JSON.stringify(await call('task.events', args, 'all'))).not.toMatch(/Later|private-/);
  await expect(call('task.continue', { ...args, message: 'go' }, 'next')).rejects.toMatchObject({
    code: 'TASK_SUPERSEDED',
  });
  await expect(call('task.cancel', args, 'stop')).rejects.toMatchObject({ code: 'TASK_NOT_RUNNING' });
  expect(manager.stopTask).toHaveBeenCalledWith(c.id, 'first');
  await deleteConversation(c.id);
  await expect(call('task.status', args, 'gone')).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
});
