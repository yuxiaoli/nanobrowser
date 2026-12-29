// The bridge edits the same records as Settings. It never tests a model or enumerates a remote catalogue.
import { z } from 'zod';
import { listConversations, listRuns } from '@src/store/conversations';
import { JEV_KEY_ID, jevSettingsStorage } from '@src/store/jev';
import { keysStorage, liveKey, LOCAL_KINDS, providersStorage, settingsStorage, usableModel } from '@src/store/settings';
import type { ModelEntry, ProviderConfig, ProviderKind } from '@src/store/settings';
import { listShortcuts } from '@src/store/shortcuts';
import type { LivePair, ModelRef } from '@src/store/types';
import type { RunManager } from './run-manager';
import { BridgeError } from './task-history';

const provider = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/)
  .refine(id => id !== JEV_KEY_ID && id !== 'prototype' && !Object.hasOwn(Object.prototype, id));
const kind = z.enum(['anthropic', 'openai', 'gemini', 'openai-compatible', 'ollama', 'lmstudio', 'openrouter']);
const name = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .regex(/^\P{Cc}+$/u);
const endpoint = z
  .string()
  .max(2048)
  .refine(value => {
    // Check the raw authority too: URL would normalize HTTP shortcuts such as 127.1 to localhost.
    const authority = /^https?:\/\/([^/]+)/i.exec(value)?.[1];
    if (!authority || authority.includes('@') || /[\s\\?#\p{Cc}]/u.test(value) || !URL.canParse(value)) return false;
    const url = new URL(value);
    if (url.username || url.password || !url.hostname) return false;
    if (url.protocol === 'https:') return true;
    return /^(?:localhost|\[::1\]|127(?:\.(?:0|[1-9][0-9]{0,2})){3})(?::\d+)?$/i.test(authority);
  });
const onlyProvider = z.strictObject({ provider });
const addProvider = onlyProvider.extend({ kind, name: name.optional(), base_url: endpoint.optional() });
const updateProvider = addProvider.partial({ kind: true }).refine(o => o.kind || o.name || o.base_url);
export const tokenRequest = onlyProvider.extend({
  token: z
    .string()
    .min(1)
    .max(8192)
    .regex(/^[!-~]+$/),
  nonce: z.string().regex(/^[a-f0-9]{32}$/i),
});
const onlyModel = onlyProvider.extend({ model: name });
const count = z.int().positive().max(2147483647).optional();
const addModel = onlyModel.extend({ context_window: count, max_output: count, vision: z.boolean().optional() });
const updateModel = addModel
  .extend({ new_model: name.optional() })
  .refine(o => o.new_model || o.context_window || o.max_output || o.vision !== undefined);

export const configurationWrites = new Set([
  'providers.add',
  'providers.update',
  'providers.remove',
  'providers.token',
  'providers.clear-token',
  'models.add',
  'models.update',
  'models.remove',
]);

function checkEndpoint(kind: ProviderKind, url?: string) {
  // Only these three kinds display the address in Settings. Never hide a custom key destination.
  if (
    (url && (!['ollama', 'lmstudio', 'openai-compatible'].includes(kind) || !endpoint.safeParse(url).success)) ||
    (!url && kind === 'openai-compatible')
  )
    throw new BridgeError('INVALID_ARGUMENT', 'Choose a valid visible endpoint for this provider kind.');
}

function hasToken(keys: Record<string, string>, id: string) {
  return Object.hasOwn(keys, id) && !!keys[id];
}

function guardKey(keys: Record<string, string>, id: string) {
  if (hasToken(keys, id))
    throw new BridgeError('TOKEN_PRESENT', 'Clear the token before changing its destination or removing the provider.');
}

function requireProvider(list: ProviderConfig[], id: string) {
  const found = list.find(p => p.id === id);
  if (!found) throw new BridgeError('PROVIDER_NOT_FOUND', 'No such provider in this profile.');
  return found;
}

// The worker serializes bridge writes, but the options page and a running agent also write these
// records. Read again after any asynchronous reference checks. Never overwrite a changed snapshot.
async function checkSnapshot(list: ProviderConfig[], guard?: string) {
  const [current, keys] = await Promise.all([providersStorage.get(), guard ? keysStorage.get() : undefined]);
  if (guard && keys) guardKey(keys, guard);
  if (JSON.stringify(list) !== JSON.stringify(current))
    throw new BridgeError('CONFIG_CHANGED', 'Settings changed. Read the current provider configuration first.');
}

// A currently running agent may be using an implicit fallback or a Jev-routed model. Historical
// messages and finished runs are snapshots and do not prevent removing an otherwise unused model.
async function guardReferences(manager: RunManager, list: ProviderConfig[], id: string, model?: string) {
  const [settings, jev, shortcuts, chats, runs] = await Promise.all([
    settingsStorage.get(),
    jevSettingsStorage.get(),
    listShortcuts(),
    listConversations(),
    listRuns(),
  ]);
  const live = await chrome.storage.session.get(chats.map(c => liveKey(c.id)));
  const matches = (ref?: ModelRef | null) => ref?.providerId === id && (model === undefined || ref.model === model);
  const selected = [settings.defaultModel, settings.voiceModel, jev.fastModel, jev.capableModel];
  const active = runs.filter(
    r => r.status === 'running' || r.status === 'awaiting_user' || manager.isRunning(r.conversationId),
  );
  const running = new Set(active.map(r => r.conversationId));
  const inUse =
    selected.some(matches) ||
    shortcuts.some(s => matches(s.model)) ||
    active.some(r => matches(r.effective?.model)) ||
    chats.some(c => {
      const ref = (live[liveKey(c.id)] as LivePair | undefined)?.model;
      return (
        matches(ref) ||
        ((running.has(c.id) || manager.isRunning(c.id)) && matches(usableModel(list, ref, settings.defaultModel)))
      );
    });
  if (!inUse) return;
  if (model) throw new BridgeError('MODEL_IN_USE', 'Choose a different model for its current uses first.');
  throw new BridgeError('PROVIDER_IN_USE', 'Choose a different provider for its current uses first.');
}

function listedModel(m: ModelEntry) {
  const { contextWindow, maxOutput, vision } = m.overrides ?? {};
  return {
    model: m.name,
    usable: !m.noToolCalling,
    overrides: {
      ...(contextWindow !== undefined && { context_window: contextWindow }),
      ...(maxOutput !== undefined && { max_output: maxOutput }),
      ...(vision !== undefined && { vision }),
    },
  };
}

// Facts learnt from tests belong to the particular endpoint, kind and model identifier.
function untested({ name, overrides }: ModelEntry): ModelEntry {
  return overrides ? { name, overrides } : { name };
}

async function changeModel(
  manager: RunManager,
  action: string,
  params: Record<string, unknown>,
  list: ProviderConfig[],
) {
  const edit: z.infer<typeof addModel> & { new_model?: string } =
    action === 'models.add'
      ? addModel.parse(params)
      : action === 'models.update'
        ? updateModel.parse(params)
        : onlyModel.parse(params);
  const { provider, model, new_model, context_window, max_output, vision } = edit;
  const source = requireProvider(list, provider);
  const old = source.models.find(m => m.name === model);
  if (!old && action !== 'models.add') throw new BridgeError('MODEL_NOT_FOUND', 'No such model for this provider.');
  const next = new_model ?? model;
  if ((old && action === 'models.add') || (model !== next && source.models.some(m => m.name === next)))
    throw new BridgeError('MODEL_EXISTS', 'This provider already has this model.');
  const remove = action === 'models.remove';
  if (remove || model !== next) await guardReferences(manager, list, provider, model);
  const overrides = {
    ...old?.overrides,
    ...(context_window !== undefined && { contextWindow: context_window }),
    ...(max_output !== undefined && { maxOutput: max_output }),
    ...(vision !== undefined && { vision }),
  };
  const replacement: ModelEntry = {
    ...(model === next && old),
    name: next,
    ...(Object.keys(overrides).length && { overrides }),
  };
  const models = remove
    ? source.models.filter(m => m !== old)
    : old
      ? source.models.map(m => (m === old ? replacement : m))
      : [...source.models, replacement];
  await checkSnapshot(list);
  await providersStorage.set(list.map(p => (p === source ? { ...p, models } : p)));
  return { provider, model: next };
}

export async function providerConfiguration(manager: RunManager, action: string, params: Record<string, unknown>) {
  const list = await providersStorage.get();
  if (action === 'models.list') {
    z.strictObject({}).parse(params);
    return {
      providers: list.map(p => ({ provider: p.id, name: p.name, kind: p.kind, models: p.models.map(listedModel) })),
    };
  }
  if (action.startsWith('models.')) return changeModel(manager, action, params, list);
  if (action === 'providers.list') {
    z.strictObject({}).parse(params);
    const keys = await keysStorage.get();
    return {
      providers: list.map(p => ({
        provider: p.id,
        kind: p.kind,
        name: p.name,
        base_url: endpoint.safeParse(p.baseUrl).success ? p.baseUrl : null,
        has_token: hasToken(keys, p.id),
      })),
    };
  }
  if (action === 'providers.token' || action === 'providers.clear-token') {
    const edit = action === 'providers.token' ? tokenRequest.parse(params) : undefined;
    const source = requireProvider(list, edit?.provider ?? onlyProvider.parse(params).provider);
    if (edit) {
      if (LOCAL_KINDS.has(source.kind))
        throw new BridgeError('INVALID_ARGUMENT', 'This local provider has no token field in Settings.');
      checkEndpoint(source.kind, source.baseUrl);
    }
    const [, current] = await Promise.all([checkSnapshot(list), keysStorage.get()]);
    const keys = { ...current };
    if (edit) keys[source.id] = edit.token;
    else delete keys[source.id];
    await keysStorage.set(keys);
    return { provider: source.id, has_token: !!edit };
  }
  if (action === 'providers.add') {
    const { provider, kind, name, base_url } = addProvider.parse(params);
    if (list.some(p => p.id === provider)) throw new BridgeError('PROVIDER_EXISTS', 'This provider ID already exists.');
    // A key left behind by another settings writer must not attach to a new provider with the same ID.
    checkEndpoint(kind, base_url);
    await checkSnapshot(list, provider);
    await providersStorage.set([
      ...list,
      { id: provider, kind, name: name ?? provider, baseUrl: base_url, models: [] },
    ]);
    return { provider };
  }
  if (action === 'providers.remove') {
    const { provider } = onlyProvider.parse(params);
    const source = requireProvider(list, provider);
    guardKey(await keysStorage.get(), provider);
    await guardReferences(manager, list, provider);
    await checkSnapshot(list, provider);
    await providersStorage.set(list.filter(p => p !== source));
    return { provider };
  }
  const edit = updateProvider.parse(params);
  const source = requireProvider(list, edit.provider);
  const kind = edit.kind ?? source.kind;
  const name = edit.name ?? source.name;
  const baseUrl = edit.base_url ?? (kind === source.kind ? source.baseUrl : undefined);
  const changed = kind !== source.kind || baseUrl !== source.baseUrl;
  if (changed) {
    guardKey(await keysStorage.get(), source.id);
    checkEndpoint(kind, baseUrl);
    await guardReferences(manager, list, source.id);
  }
  const updated = { ...source, kind, name, baseUrl, models: changed ? source.models.map(untested) : source.models };
  await checkSnapshot(list, changed ? source.id : undefined);
  await providersStorage.set(list.map(p => (p === source ? updated : p)));
  return { provider: source.id };
}
