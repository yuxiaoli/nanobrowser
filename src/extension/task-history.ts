import { toDisplay } from '@src/agent/display';
import type { Result } from '@src/browser-control';
import { sanitizeDecisionText } from '@src/llm/jev';
import { activeBranch, appendEntry, getRun, listRuns } from '@src/store/conversations';
import { db } from '@src/store/db';
import type { Entry, ModelRef, RunRecord } from '@src/store/types';

export const RECEIPTS_KEY = 'nb.sharedBrowser.receipts';

export class BridgeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type RunSummary = Pick<
  RunRecord,
  'runId' | 'conversationId' | 'leafEntryId' | 'status' | 'outcome' | 'turns' | 'tabs' | 'startedAt' | 'effective'
>;

// The runs store only holds the latest run per chat. A detached entry points to the exact branch that
// belonged to each run, including after Edit or Retry. It is invisible to the model and panel, and
// deleting a conversation removes it. No new database version or copied chat contents are needed.
export async function indexRun(run: RunRecord): Promise<void> {
  const { runId, conversationId, leafEntryId, status, outcome, turns, tabs, startedAt, effective } = run;
  const data: RunSummary = { runId, conversationId, leafEntryId, status, outcome, turns, tabs, startedAt, effective };
  await appendEntry(conversationId, { type: 'ui', kind: 'run-status', data }, { id: 'run:' + runId, keepLeaf: true });
}

export async function taskById(id: string) {
  const entry = await (await db()).get('entries', 'run:' + id);
  const saved = entry?.type === 'ui' && entry.kind === 'run-status' ? (entry.data as RunSummary) : undefined;
  // A run from before the upgrade may have no index yet.
  const latest = saved ? await getRun(saved.conversationId) : (await listRuns()).find(r => r.runId === id);
  const current = latest?.runId === id ? latest : undefined;
  const run = current ?? saved;
  if (!run) throw new BridgeError('TASK_NOT_FOUND', 'No such run in this profile.');
  const leaf =
    current && (current.status === 'running' || current.status === 'awaiting_user' || current.status !== saved?.status)
      ? undefined
      : entry?.parentId;
  return { run, current, leaf };
}

export function refOf(model?: ModelRef | null) {
  return model ? { provider: model.providerId, model: model.model } : null;
}

export function statusOf(run: RunSummary) {
  return {
    task_id: run.runId,
    chat_id: run.conversationId,
    status: run.status,
    outcome: run.outcome ?? null,
    started_at: run.startedAt,
    turns: run.turns,
    tab_ids: run.tabs,
    effective_model: run.effective ? { ...refOf(run.effective.model), reasoning: run.effective.reasoning } : null,
  };
}

export async function taskBranch({ run, leaf }: Awaited<ReturnType<typeof taskById>>): Promise<Entry[]> {
  const entries = await activeBranch(run.conversationId, leaf);
  if (!run.leafEntryId) return entries;
  const start = entries.findIndex(e => e.id === run.leafEntryId);
  if (start < 0) throw new BridgeError('TASK_HISTORY_UNAVAILABLE', 'The run does not belong to this branch.');
  return entries.slice(start);
}

// Raw page outlines, file payloads, tool arguments, provider errors and permission cards stay local.
function plain(text: string) {
  const clean = sanitizeDecisionText(text);
  return { text: clean, truncated: clean.length === 8000 && text.length > 8000 };
}

export function messagesOf(entries: Entry[]) {
  return toDisplay(entries).map(e => {
    const base = { id: e.id, at: e.at, role: e.kind };
    if (e.kind === 'user') return { ...base, ...plain(e.text) };
    if (e.kind === 'assistant')
      return {
        ...base,
        ...plain(e.text),
        model: refOf(e.model),
        tools: e.tools.map(t => ({ call_id: t.toolCallId, tool: t.tool, status: t.status })),
      };
    if (e.kind === 'notice') return { ...base, tone: e.tone };
    return { ...base, bytes: e.bytes };
  });
}

export function eventsOf(entries: Entry[]) {
  const events: Record<string, unknown>[] = [];
  for (const e of entries) {
    const base = { id: e.id, at: e.at };
    if (e.type === 'intent') {
      events.push({ ...base, type: 'tool_start', call_id: e.toolCallId, tool: e.tool });
    } else if (e.type === 'message' && !e.appOwned) {
      if (e.message.role === 'tool') {
        for (const part of e.message.parts) {
          if (part.type !== 'tool-result') continue;
          const status = part.text.startsWith('skipped:') ? 'skipped' : part.isError ? 'failed' : 'done';
          const result = e.result as Partial<Result> | undefined;
          const receipt = result?.receipt;
          events.push({
            ...base,
            type: 'tool_end',
            call_id: part.toolCallId,
            tool: part.toolName,
            status,
            tab_id: result?.page?.tabId,
            code: result?.error?.code,
            dispatched: receipt?.dispatched,
            reached_target: receipt?.reachedTarget,
            effect: receipt?.effect?.verdict,
            postcondition: receipt?.postcondition?.status,
            allowed_by: receipt?.allowedBy,
          });
        }
      } else {
        const text = e.message.parts
          .flatMap(part => (part.type === 'text' && !part.attached ? [part.text] : []))
          .join('');
        events.push({ ...base, type: e.message.role, ...plain(text), model: refOf(e.meta?.model) });
      }
    } else if (e.type === 'ui' && e.kind === 'jev-decision') {
      const { operation, outcome } = e.data as { operation: string; outcome: string };
      events.push({ ...base, type: 'decision', operation, outcome });
    } else if (e.type === 'ui' && e.kind === 'notice') {
      events.push({ ...base, type: 'notice', tone: (e.data as { tone?: string }).tone });
    }
  }
  return events;
}

export function page<T>(key: string, items: T[], { after = 0, limit = 50 }: { after?: number; limit?: number }) {
  const rows: T[] = [];
  let size = 0;
  for (const item of items.slice(after, after + limit)) {
    size += JSON.stringify(item).length;
    if (size > 120_000) {
      if (!rows.length) throw new BridgeError('RESPONSE_TOO_LARGE', 'View this item in the sidebar.');
      break;
    }
    rows.push(item);
  }
  const next = after + rows.length;
  return { [key]: rows, next_after: next, has_more: next < items.length };
}
