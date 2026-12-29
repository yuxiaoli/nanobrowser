import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createConversation, putRun } from '@src/store/conversations';
import { closeDb } from '@src/store/db';
import { setLive } from '@src/store/settings';
import type { ProviderConfig } from '@src/store/settings';
import { saveShortcut } from '@src/store/shortcuts';
import { EMPTY_GUARDS, ZERO_USAGE } from '@src/store/types';
import { createDispatch } from '../shared-browser';
import { RECEIPTS_KEY } from '../task-history';
import type { RunManager } from '../run-manager';

const manager = { isRunning: () => false } as unknown as RunManager;
let dispatch: ReturnType<typeof createDispatch>;
let local: Record<string, unknown>;
const id = { provider: 'desk' };
const ref = { ...id, model: 'first' };
const selection = { providerId: id.provider, model: ref.model };
const preset = { ...id, kind: 'openai-compatible', base_url: 'http://127.0.0.1:8000/v1' };
const secret = { ...id, token: 'test-value-only', nonce: '0a'.repeat(16) };
const call = (action: string, params: Record<string, unknown> = {}) => dispatch(action, params, crypto.randomUUID());
const fails = (action: string, params: Record<string, unknown>, code = 'INVALID_ARGUMENT') =>
  expect(call(action, params)).rejects.toMatchObject({ code });

beforeEach(() => {
  local = { 'nb.keys': { 'jev-decision': 'unrelated' } };
  const area = (state: Record<string, unknown>) => ({
    get: async (keys: string | string[]) =>
      structuredClone(Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(k => [k, state[k]]))),
    set: async (items: Record<string, unknown>) => void Object.assign(state, structuredClone(items)),
  });
  vi.stubGlobal('chrome', { storage: { local: area(local), session: area({}) } });
  vi.stubGlobal('fetch', vi.fn());
  dispatch = createDispatch(manager);
});
afterEach(async () => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  await closeDb();
  globalThis.indexedDB = new IDBFactory();
});

it('uses the Settings records, preserves overrides and only forgets learnt facts for a new identifier or server', async () => {
  await call('providers.add', { ...preset, name: ' Desk Test  ' });
  await fails('providers.add', preset, 'PROVIDER_EXISTS');
  await call('models.add', { ...ref, context_window: 32768, max_output: 2048, vision: true });
  await fails('models.add', ref, 'MODEL_EXISTS');
  const saved = () => (local['nb.providers'] as ProviderConfig[])[0].models[0];
  saved().noToolCalling = true;
  saved().detectedContext = 65536;
  await call('models.update', { ...ref, vision: false });
  expect(saved()).toMatchObject({ detectedContext: 65536, noToolCalling: true });
  await expect(call('models.list')).resolves.toEqual({
    providers: [
      {
        ...id,
        kind: preset.kind,
        name: 'Desk Test',
        models: [
          { model: 'first', usable: false, overrides: { context_window: 32768, max_output: 2048, vision: false } },
        ],
      },
    ],
  });
  await call('models.add', { ...id, model: 'second' });
  await fails('models.update', { ...ref, new_model: 'second' }, 'MODEL_EXISTS');
  await call('models.update', { ...ref, new_model: 'third' });
  const overrides = { contextWindow: 32768, maxOutput: 2048, vision: false };
  expect(saved()).toEqual({ name: 'third', overrides });
  saved().noToolCalling = true;
  await call('providers.update', { ...id, kind: 'openai' });
  expect(saved()).toEqual({ name: 'third', overrides });
  await expect(call('providers.list')).resolves.toEqual({
    providers: [{ ...id, name: 'Desk Test', kind: 'openai', base_url: null, has_token: false }],
  });
  await call('models.remove', { ...id, model: 'third' });
  await fails('models.remove', ref, 'MODEL_NOT_FOUND');
  await call('providers.remove', id);
  await fails('models.add', ref, 'PROVIDER_NOT_FOUND');
  expect(local['nb.providers']).toEqual([]);
});

it('stores only the key in the existing key store and nonce-bound receipts survive worker restarts', async () => {
  await call('providers.add', preset);
  const receipt = { ...id, has_token: true };
  await expect(dispatch('providers.token', secret, 'set')).resolves.toEqual(receipt);
  expect(local['nb.keys']).toEqual({ 'jev-decision': 'unrelated', desk: secret.token });
  await expect(call('providers.list')).resolves.toEqual({ providers: [{ ...preset, name: 'desk', has_token: true }] });
  await expect(call('request.status', { id: 'set' })).resolves.toEqual({
    id: 'set',
    status: 'accepted',
    result: receipt,
  });
  await fails('providers.remove', id, 'TOKEN_PRESENT');
  await fails('providers.update', { ...id, kind: 'openai' }, 'TOKEN_PRESENT');
  await fails('providers.update', { ...id, base_url: 'https://example.org' }, 'TOKEN_PRESENT');
  await expect(call('providers.clear-token', id)).resolves.toEqual({ ...id, has_token: false });
  const restarted = createDispatch(manager);
  await expect(restarted('providers.token', secret, 'set')).resolves.toEqual(receipt);
  expect(local['nb.keys']).toEqual({ 'jev-decision': 'unrelated' });
  await expect(restarted('providers.token', { ...secret, nonce: '1'.repeat(32) }, 'set')).rejects.toMatchObject({
    code: 'REQUEST_CONFLICT',
  });
  await expect(restarted('providers.token', { ...secret, token: 'other' }, 'set')).rejects.toMatchObject({
    code: 'REQUEST_CONFLICT',
  });
  const retained = JSON.stringify(local);
  expect(retained).not.toContain(secret.nonce);
  expect(retained).not.toContain(secret.token);
  await call('providers.update', { ...id, base_url: 'https://example.org/v1' });
});

it('rejects credential fields without a valid nonce before hashing and never echoes a key on failed requests', async () => {
  const digest = vi.spyOn(crypto.subtle, 'digest');
  try {
    for (const nonce of [undefined, '', 1, 'x'.repeat(32)]) await fails('providers.token', { ...secret, nonce });
    await fails('providers.token', { ...secret, token: 'bad token' });
    await fails('providers.add', { ...preset, token: secret.token });
    expect(digest).not.toHaveBeenCalled();
    expect(local[RECEIPTS_KEY]).toBeUndefined();
  } finally {
    digest.mockRestore();
  }
  await fails('providers.token', secret, 'PROVIDER_NOT_FOUND');
  expect(JSON.stringify(local)).not.toContain(secret.token);
  expect(JSON.stringify(local)).not.toContain(secret.nonce);
});

it('rejects reserved IDs, unsafe addresses, invisible key destinations and inherited orphan keys', async () => {
  for (const provider of [
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'hasOwnProperty',
    'jev-decision',
    'a/b',
    'a b',
  ])
    await fails('providers.add', { ...preset, provider });
  for (const base_url of [
    'https://name:password@example.com',
    'https://@example.com',
    'https://example.com?token=bad',
    'https://example.com#bad',
    'file:///tmp',
    'http://127.1',
    'http://127.0.0.1.example.com',
    'http://192.168.1.1',
    'http://localhost@example.com',
    'http://localhost\\x',
    'http://localhost:99999',
  ])
    await fails('providers.add', { ...preset, base_url });
  for (const kind of ['openai', 'anthropic', 'gemini', 'openrouter', 'unknown'])
    await fails('providers.add', { ...preset, kind });
  await fails('providers.add', { ...id, kind: 'openai-compatible' });
  local['nb.keys'] = { desk: 'old' };
  await fails('providers.add', preset, 'TOKEN_PRESENT');
  local['nb.providers'] = [
    { id: 'desk', name: 'Legacy', kind: 'openai-compatible', baseUrl: 'https://user:password@x.dev', models: [] },
  ];
  await expect(call('providers.list')).resolves.toMatchObject({ providers: [{ base_url: null, has_token: true }] });
  await fails('providers.token', secret);
  await call('providers.clear-token', id);
  await call('providers.update', { ...id, kind: 'ollama', base_url: 'http://[::1]:11434' });
  await fails('providers.token', secret);
  await call('providers.update', { ...id, kind: 'lmstudio', base_url: 'http://localhost:1234' });
  await fails('providers.token', secret);
});

it('rejects empty updates and malformed overrides including numbers passed as strings', async () => {
  await call('providers.add', preset);
  await call('models.add', ref);
  await fails('providers.update', id);
  await fails('models.update', ref);
  for (const patch of [
    { context_window: 0 },
    { context_window: 0.5 },
    { max_output: '8' },
    { max_output: 2147483648 },
    { vision: 1 },
    { new_model: '  ' },
  ])
    await fails('models.update', { ...ref, ...patch });
});

it.each(['defaultModel', 'voiceModel', 'fastModel', 'capableModel', 'chat', 'shortcut', 'effective'])(
  'protects the %s reference without changing roles',
  async role => {
    await call('providers.add', preset);
    await call('models.add', ref);
    if (role === 'chat' || role === 'effective') {
      const conversation = await createConversation({ mode: 'ask' });
      const pair = { model: selection, reasoning: 'medium' as const };
      if (role === 'chat') await setLive(conversation.id, pair);
      else
        await putRun({
          conversationId: conversation.id,
          runId: 'active',
          leafEntryId: null,
          status: 'running',
          effective: pair,
          steering: [],
          turns: 0,
          usage: ZERO_USAGE,
          guards: EMPTY_GUARDS,
          debt: [],
          tabs: [],
          startedAt: '',
          updatedAt: '',
        });
    } else if (role === 'shortcut')
      await saveShortcut({ name: 'sample', text: 'test', description: 'sample', model: selection });
    else local[role === 'defaultModel' || role === 'voiceModel' ? 'nb.settings' : 'nb.jev'] = { [role]: selection };
    await fails('models.remove', ref, 'MODEL_IN_USE');
    await fails('models.update', { ...ref, new_model: 'new-name' }, 'MODEL_IN_USE');
    await fails('providers.remove', id, 'PROVIDER_IN_USE');
    await fails('providers.update', { ...id, kind: 'openai' }, 'PROVIDER_IN_USE');
    await call('providers.update', { ...id, name: 'Display only' });
    await call('models.update', { ...ref, vision: false });
  },
);

it('does not replace provider settings or redirect keys edited concurrently in the options page', async () => {
  await call('providers.add', preset);
  const get = vi.spyOn(chrome.storage.session, 'get');
  get.mockImplementationOnce(async () => {
    (local['nb.providers'] as ProviderConfig[])[0].name = 'Edited in Settings';
    return {};
  });
  await fails('providers.remove', id, 'CONFIG_CHANGED');
  get.mockImplementationOnce(async () => {
    local['nb.keys'] = { desk: 'in-use' };
    return {};
  });
  await fails('providers.update', { ...id, base_url: 'https://example.org' }, 'TOKEN_PRESENT');
  await expect(call('providers.list')).resolves.toMatchObject({
    providers: [{ ...preset, name: 'Edited in Settings', has_token: true }],
  });
});
