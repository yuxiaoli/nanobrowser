// Local regression for the real RunManager and sidebar. Uses scripted provider replies only.
// Native transport and live model acceptance are separate checks on the production package.
import { runManager } from '@src/extension';
import { createDispatch } from '@src/extension/shared-browser';
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { assert, sleep, waitForLoad } from './helpers';
import { panel, scriptReplies, seedFixtureModel, waitForText } from './panel-chat';
import { defineCheck } from './registry';

if (import.meta.env.WXT_AUTORUN_URL)
  defineCheck({
    name: 'shared-browser',
    title: 'Shared Browser and panel continuity',
    description: 'Scripted local model, sandboxed test profile. No native host or external model involved.',
    async run() {
      await seedFixtureModel();
      const dispatch = createDispatch(runManager);
      const call = async (action: string, params: Record<string, unknown>, id = crypto.randomUUID()) =>
        (await dispatch(action, params, id)) as Record<string, unknown>;
      const page = await chrome.tabs.create({ url: FIXTURE_ORIGIN + '/c-text.html', active: false });
      const tab_id = page.id!;
      await waitForLoad(tab_id);
      const view = await chrome.tabs.create({
        url: chrome.runtime.getURL('/sidepanel.html#tab=' + tab_id),
        active: true,
      });
      try {
        await waitForLoad(view.id!);
        await sleep(600);
        const { chat_id } = await call('chat.new', { tab_id, title: 'Shared Browser check' });
        const idle = async () => {
          const end = Date.now() + 15000;
          while (Date.now() < end) {
            if (!runManager.isRunning(String(chat_id))) return;
            await sleep(100);
          }
          throw new Error('The run did not end.');
        };
        await scriptReplies([
          { toolCalls: [{ name: 'read', input: {} }] },
          { text: 'Bridge read the fixture.' },
          { text: 'Sidebar continued.' },
          { text: 'Bridge continued.' },
        ]);
        const requestId = crypto.randomUUID();
        const first = await call('chat.send', { chat_id, message: 'Read the local fixture.' }, requestId);
        const replay = await call('chat.send', { message: 'Read the local fixture.', chat_id }, requestId);
        assert(first.task_id === replay.task_id, 'Request replay made a second run.');
        const seen = await waitForText(tab_id, 'Bridge read the fixture.', 20000);
        assert(seen.transcript.includes('Read the local fixture.'), 'User message missing.');
        await idle();
        const events = await call('task.events', { task_id: first.task_id });
        assert(JSON.stringify(events.events).includes('tool_end'), 'No tool result.');
        await panel(tab_id, 'type-send', { text: 'Continue in the sidebar.' });
        await waitForText(tab_id, 'Sidebar continued.', 20000);
        await idle();
        const history = await call('chat.read', { chat_id });
        assert(JSON.stringify(history.messages).includes('Sidebar continued.'), 'No sidebar turn.');
        const next = await call('task.continue', { task_id: history.task_id, message: 'Continue from the bridge.' });
        const after = await waitForText(tab_id, 'Bridge continued.', 20000);
        await idle();
        assert(after.transcript.includes('Sidebar continued.'), 'Lost chat context.');
        const old = await call('task.result', { task_id: first.task_id });
        assert(old.result === 'Bridge read the fixture.', 'Run history crossed turns.');
        await scriptReplies([{ text: 'Delayed reply.', delayMs: 6000 }]);
        const slow = await call('task.start', { chat_id, message: 'Wait for cancellation.' });
        await call('task.cancel', { task_id: slow.task_id });
        await idle();
        const stopped = await call('task.status', { task_id: slow.task_id });
        assert(stopped.status === 'stopped', 'Cancellation did not reach the loop.');
        const image = await chrome.tabs.captureVisibleTab(view.windowId, { format: 'png' });
        return {
          chat_id,
          first: first.task_id,
          panel: history.task_id,
          next: next.task_id,
          stopped: slow.task_id,
          image,
        };
      } finally {
        await chrome.tabs.remove([view.id!, tab_id]).catch(() => undefined);
      }
    },
  });
