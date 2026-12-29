// Only the paired native host reaches this adapter. It cannot submit panel commands or answer user prompts.
import { z } from 'zod';
import { containsCardNumber } from '@src/ui/card-number';
import { makePair, REASONING_EFFORTS } from '@src/llm';
import { sanitizeDecisionText } from '@src/llm/jev';
import {
  activeBranch,
  createConversation,
  deleteConversation,
  getConversation,
  getRun,
  listConversations,
} from '@src/store/conversations';
import { jevSettingsStorage } from '@src/store/jev';
import { capabilityOf, findModel, providersStorage, settingsStorage } from '@src/store/settings';
import type { Conversation, LivePair, RunRecord } from '@src/store/types';
import { configurationWrites, providerConfiguration, tokenRequest } from './bridge-providers';
import { livePair } from './models';
import type { RunManager } from './run-manager';
import {
  BridgeError,
  eventsOf,
  messagesOf,
  page,
  RECEIPTS_KEY,
  refOf,
  statusOf,
  taskBranch,
  taskById,
} from './task-history';

const name = z.string().trim().min(1).max(512);
const message = z.string().trim().min(1).max(48000);
const tab = z.int().positive().optional();
const pagination = { after: z.int().nonnegative().optional(), limit: z.int().min(1).max(100).optional() };
const effort = z.enum(REASONING_EFFORTS).optional();
const target = { tab_id: tab, provider: name.optional(), model: name.optional(), reasoning: effort };
const start = z.strictObject({ ...target, chat_id: name.optional(), message });
const setModel = z.strictObject({
  role: z.enum(['agent', 'decision', 'fast', 'capable']).default('agent'),
  chat_id: name.optional(),
  provider: name,
  model: name,
  reasoning: effort,
});
const task = { task_id: name };
const resume = z.strictObject({ ...task, ...target, message: message.optional() });

async function chat(id: string): Promise<Conversation> {
  const found = await getConversation(id);
  if (!found) throw new BridgeError('CHAT_NOT_FOUND', 'No such conversation in this profile.');
  return found;
}

async function current(chatId?: string) {
  if (chatId) await chat(chatId);
  const pair = await livePair(chatId ?? null);
  const jev = await jevSettingsStorage.get();
  return {
    default_model: refOf((await settingsStorage.get()).defaultModel),
    agent: pair && { ...refOf(pair.model), reasoning: pair.reasoning },
    decision: { provider: 'jev', model: jev.model, enabled: jev.enabled, routing_enabled: jev.routingEnabled },
    fast: jev.fastModel ? { ...refOf(jev.fastModel), reasoning: jev.fastReasoning ?? null } : null,
    capable: jev.capableModel ? { ...refOf(jev.capableModel), reasoning: jev.capableReasoning ?? null } : null,
  };
}

async function selectPair(options: Partial<z.infer<typeof start>>): Promise<LivePair> {
  const { provider, model, reasoning, chat_id } = options;
  if (!!provider !== !!model) throw new BridgeError('INVALID_ARGUMENT', 'Specify provider and model together.');
  const existing = await livePair(chat_id ?? null);
  if (existing && !model && !reasoning) return existing;
  const ref = provider && model ? { providerId: provider, model } : existing?.model;
  const providers = await providersStorage.get();
  const found = findModel(providers, ref);
  if (!ref || !found || found.model.noToolCalling)
    throw new BridgeError('MODEL_UNAVAILABLE', 'Choose a configured model with tool calling in Settings.');
  const setting = reasoning ?? existing?.reasoning ?? (await settingsStorage.get()).reasoning;
  return makePair(ref, setting, capabilityOf(providers, ref));
}

async function configure(manager: RunManager, options: z.infer<typeof setModel>) {
  const { role, chat_id, provider, model, reasoning } = options;
  if (chat_id && role !== 'agent')
    throw new BridgeError('INVALID_ARGUMENT', 'Only the agent has a per-chat selection.');
  if (role === 'decision') {
    if (provider !== 'jev' || reasoning)
      throw new BridgeError('INVALID_ARGUMENT', 'The decision service is Jev and takes no effort setting.');
    await jevSettingsStorage.get();
    await jevSettingsStorage.set(s => ({ ...s, model }));
  } else {
    if (chat_id) await chat(chat_id);
    const pair = await selectPair(options);
    if (role === 'agent') {
      if (chat_id) await manager.setLivePair(chat_id, pair);
      else await settingsStorage.set(s => ({ ...s, defaultModel: pair.model, reasoning: pair.reasoning }));
    } else {
      await jevSettingsStorage.get();
      await jevSettingsStorage.set(s => ({
        ...s,
        [role + 'Model']: pair.model,
        [role + 'Reasoning']: reasoning,
      }));
    }
  }
  return current(chat_id);
}

function eligible(tab: chrome.tabs.Tab) {
  return !!tab.id && !tab.incognito && /^https?:/i.test(tab.url ?? '');
}

async function bind(manager: RunManager, id: string, tabId: number) {
  await manager.permissions.ready();
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !eligible(tab)) throw new BridgeError('TAB_UNAVAILABLE', 'Choose a regular HTTP(S) tab from tabs.list.');
  const result = await manager.scope.add(id, tabId, 'start');
  if (!result.ok) {
    if (result.reason === 'owned')
      throw new BridgeError('TAB_OWNED', 'Use the owning chat, or move the tab in the sidebar.');
    if (result.reason === 'blocked') throw new BridgeError('SITE_BLOCKED', 'This site is blocked in Settings.');
    throw new BridgeError('TAB_UNAVAILABLE', 'The tab closed.');
  }
}

async function newChat(manager: RunManager, tabId?: number, title?: string) {
  const conversation = await createConversation({ title, mode: (await settingsStorage.get()).defaultMode });
  if (tabId !== undefined) {
    try {
      await bind(manager, conversation.id, tabId);
    } catch (error) {
      await deleteConversation(conversation.id);
      throw error;
    }
  }
  return conversation;
}

async function launch(manager: RunManager, options: z.infer<typeof start> | z.infer<typeof resume>) {
  if (options.message && containsCardNumber(options.message))
    throw new BridgeError('SIDEBAR_REQUIRED', 'Review possible payment details in the sidebar.');
  let chatId = 'chat_id' in options ? options.chat_id : undefined;
  let previous: RunRecord | undefined;
  if ('task_id' in options) {
    previous = (await taskById(options.task_id)).current;
    if (!previous) throw new BridgeError('TASK_SUPERSEDED', 'A newer run owns this conversation.');
    chatId = previous.conversationId;
    if (!options.message && previous.status !== 'interrupted' && previous.status !== 'capped')
      throw new BridgeError('MESSAGE_REQUIRED', 'Send a follow-up message for this run.');
  }
  const existing = chatId ? await chat(chatId) : undefined;
  if (chatId && (manager.isRunning(chatId) || manager.broker.promptsOf(chatId).length))
    throw new BridgeError('TASK_BUSY', 'Use the sidebar to answer open prompts or wait for the current run.');
  const pair = await selectPair({ ...options, chat_id: chatId });
  const bound = chatId ? await manager.scope.tabsOf(chatId) : [];
  let tabId = options.tab_id;
  if (!tabId && bound.length === 1) tabId = bound[0];
  if (!tabId && !bound.length && !existing?.leafId)
    tabId = (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id;
  if (!tabId) throw new BridgeError('TAB_REQUIRED', 'Choose a tab from tabs.list for this conversation.');
  const conversation = existing ?? (await newChat(manager, tabId));
  if (existing) await bind(manager, existing.id, tabId);
  const runId = await manager.submitTask(
    conversation,
    tabId,
    pair,
    options.message,
    options.message ? undefined : previous,
  );
  if (!runId) throw new BridgeError('TASK_BUSY', 'The conversation changed while starting.');
  return { chat_id: conversation.id, task_id: runId, tab_id: tabId, status: 'running' };
}

async function execute(manager: RunManager, action: string, params: Record<string, unknown>) {
  if (configurationWrites.has(action) || action === 'providers.list' || action === 'models.list')
    return providerConfiguration(manager, action, params);
  switch (action) {
    case 'tabs.list': {
      const options = z.strictObject(pagination).parse(params);
      const tabs = (await chrome.tabs.query({})).filter(eligible);
      return page(
        'tabs',
        await Promise.all(
          tabs.map(async tab => ({
            tab_id: tab.id,
            window_id: tab.windowId,
            index: tab.index,
            active: tab.active,
            chat_id: await manager.scope.conversationOf(tab.id!),
          })),
        ),
        options,
      );
    }
    case 'models.current':
      return current(z.strictObject({ chat_id: name.optional() }).parse(params).chat_id);
    case 'models.set':
      return configure(manager, setModel.parse(params));
    case 'chat.new': {
      const { title, tab_id } = z.strictObject({ title: name.optional(), tab_id: tab }).parse(params);
      const c = await newChat(manager, tab_id, title);
      return { chat_id: c.id, tab_id: tab_id ?? null, status: c.status };
    }
    case 'chat.list': {
      const options = z.strictObject({ query: name.optional(), ...pagination }).parse(params);
      const chats = (await listConversations(options.query)).map(c => ({
        chat_id: c.id,
        title: sanitizeDecisionText(c.title),
        status: c.status,
        updated_at: c.updatedAt,
      }));
      return page('chats', chats, options);
    }
    case 'chat.read': {
      const options = z.strictObject({ chat_id: name, ...pagination }).parse(params);
      const c = await chat(options.chat_id);
      const run = await getRun(c.id);
      return {
        chat_id: c.id,
        task_id: run?.runId ?? null,
        status: run?.status ?? 'idle',
        ...page('messages', messagesOf(await activeBranch(c.id)), options),
      };
    }
    case 'chat.send':
      return launch(manager, start.extend({ chat_id: name }).parse(params));
    case 'task.start':
      return launch(manager, start.parse(params));
    case 'task.continue':
      return launch(manager, resume.parse(params));
    case 'task.cancel': {
      const { run } = await taskById(z.strictObject(task).parse(params).task_id);
      if (!manager.stopTask(run.conversationId, run.runId))
        throw new BridgeError('TASK_NOT_RUNNING', 'This task no longer has a live agent.');
      return { task_id: run.runId, chat_id: run.conversationId, cancellation_requested: true };
    }
    case 'task.status':
    case 'task.result':
    case 'task.events': {
      const options = z.strictObject(action === 'task.events' ? { ...task, ...pagination } : task).parse(params);
      const item = await taskById(options.task_id);
      const status = statusOf(item.run);
      if (action === 'task.status') return status;
      const branch = await taskBranch(item);
      if (action === 'task.events') return { ...status, ...page('events', eventsOf(branch), params) };
      // An intermediate model remark must not look like the result of a cancelled or running task.
      const reply =
        status.status === 'done' || status.status === 'failed'
          ? messagesOf(branch).findLast(m => m.role === 'assistant' && 'text' in m && m.text)
          : undefined;
      return {
        ...status,
        result: reply && 'text' in reply ? reply.text : null,
        truncated: !!(reply && 'truncated' in reply && reply.truncated),
      };
    }
    default:
      throw new BridgeError('UNKNOWN_ACTION', 'Unsupported Nanobrowser action.');
  }
}

type Receipt = {
  id: string;
  digest: string;
  status: 'accepted' | 'failed' | 'unknown';
  result?: unknown;
  error?: { code: string; message: string };
};

async function receipts(): Promise<Receipt[]> {
  return ((await chrome.storage.local.get(RECEIPTS_KEY))[RECEIPTS_KEY] as Receipt[] | undefined) ?? [];
}

const mutations = new Set([
  ...configurationWrites,
  'models.set',
  'chat.new',
  'chat.send',
  'task.start',
  'task.continue',
  'task.cancel',
]);

function safeError(error: unknown) {
  if (error instanceof BridgeError) return error;
  if (error instanceof z.ZodError) return new BridgeError('INVALID_ARGUMENT', 'Invalid parameters for this action.');
  return new BridgeError(
    'OUTCOME_UNKNOWN',
    'Check the original request ID and conversation before taking another action.',
  );
}

// Reserve the request before calling the manager. An interrupted write stays unknown and is never replayed.
// Retain only digests and small command receipts, never the prompt or a copy of the conversation.
async function once(manager: RunManager, action: string, params: Record<string, unknown>, id: string) {
  const input = JSON.stringify([action, Object.entries(params).sort(([a], [b]) => a.localeCompare(b))]);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  const digest = btoa(String.fromCharCode(...new Uint8Array(hash)));
  const recent = await receipts();
  const found = recent.find(r => r.id === id);
  if (found) {
    if (digest !== found.digest) throw new BridgeError('REQUEST_CONFLICT', 'That ID was used for a different request.');
    if (found.error) throw new BridgeError(found.error.code, found.error.message);
    if (found.status === 'unknown') throw safeError(null);
    return found.result;
  }
  const record: Receipt = { id, digest, status: 'unknown' };
  const save = () => chrome.storage.local.set({ [RECEIPTS_KEY]: [record, ...recent.slice(0, 255)] });
  await save();
  try {
    record.result = await execute(manager, action, params);
    record.status = 'accepted';
  } catch (error) {
    const { code, message } = safeError(error);
    record.error = { code, message };
    if (code !== 'OUTCOME_UNKNOWN') record.status = 'failed';
    await save();
    throw new BridgeError(code, message);
  }
  await save();
  return record.result;
}

export function createDispatch(manager: RunManager, restored: Promise<void> = Promise.resolve()) {
  // Only admission of mutations is serialized. Runs on distinct chats execute concurrently.
  let admission = Promise.resolve();
  return async (action: string, params: Record<string, unknown>, requestId: string): Promise<unknown> => {
    try {
      await restored;
      // Require the client's random nonce before computing any receipt digest, even on failure.
      // Only the final digest is retained, never the nonce or an unsalted token fingerprint.
      if (action === 'providers.token') params = tokenRequest.parse(params);
      else if ('token' in params || 'nonce' in params)
        throw new BridgeError('INVALID_ARGUMENT', 'Unexpected credential fields.');
      if (action === 'request.status') {
        const { id } = z.strictObject({ id: name }).parse(params);
        const record = (await receipts()).find(r => r.id === id);
        if (!record) throw new BridgeError('REQUEST_NOT_FOUND', 'No retained receipt in this profile.');
        return { id, status: record.status, result: record.result, error: record.error };
      }
      if (!mutations.has(action)) return await execute(manager, action, params);
      const job = admission.then(() => once(manager, action, params, name.parse(requestId)));
      admission = job.then(
        () => undefined,
        () => undefined,
      );
      return await job;
    } catch (error) {
      throw safeError(error);
    }
  };
}
