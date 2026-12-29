// The only command source is the registered native host. No tab messages carry agent commands.
import { bridgeStatus, BRIDGE_RETRY, BRIDGE_ENABLED } from '@src/ui/bridge-status';
import type { BridgeStatus } from '@src/ui/bridge-status';

const HOST =
  import.meta.env.WXT_NANO_CANDIDATE === '1' ? 'com.yuxiaoli.nanobrowser.candidate' : 'com.yuxiaoli.nanobrowser';
const PROFILE = 'nb.sharedBrowser.profile';
const SESSION = 'nb.sharedBrowser.session';
const capabilities = [
  'tabs.list',
  'providers.list',
  'providers.add',
  'providers.update',
  'providers.remove',
  'providers.token',
  'providers.clear-token',
  'models.list',
  'models.add',
  'models.update',
  'models.remove',
  'models.current',
  'models.set',
  'chat.list',
  'chat.new',
  'chat.read',
  'chat.send',
  'task.start',
  'task.status',
  'task.cancel',
  'task.events',
  'task.result',
  'task.continue',
  'request.status',
];
type Dispatch = (action: string, params: Record<string, unknown>, requestId: string) => Promise<unknown>;
type Frame = Record<string, unknown>;

export function handleNative(
  port: chrome.runtime.Port,
  identity: Frame,
  dispatch: Dispatch,
  report: (state: BridgeStatus['state']) => void,
) {
  let challenge: string | undefined;
  let connected = false;
  let epoch = 0;
  const active = new Set<string>();
  const reset = () => {
    connected = false;
    challenge = undefined;
    epoch++;
  };
  port.onDisconnect.addListener(reset);
  const post = (frame: Frame) => {
    try {
      port.postMessage(frame);
    } catch {
      reset();
      port.disconnect();
      report('unavailable');
    }
  };
  port.onMessage.addListener((msg: Frame) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'offline' || msg.type === 'error') {
      reset();
      report(msg.code === 'VERSION_MISMATCH' ? 'incompatible' : msg.type === 'error' ? 'unavailable' : 'waiting');
      return;
    }
    const id = msg.id;
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) return;
    if (msg.type === 'probe' || msg.type === 'connected') {
      if (!Object.entries(identity).every(([k, v]) => msg[k] === v)) {
        reset();
        report('incompatible');
        return;
      }
      if (msg.type === 'probe') {
        challenge = id;
        post({ type: 'proof', ...identity, id });
      } else if (id === challenge) {
        connected = true;
        challenge = undefined;
        report('connected');
      }
      return;
    }
    if (!connected || msg.type !== 'request' || msg.profile !== identity.profile || msg.session !== identity.session)
      return;
    const { action, params, request_id: requestId } = msg;
    if (
      typeof action !== 'string' ||
      !capabilities.includes(action) ||
      !params ||
      typeof params !== 'object' ||
      Array.isArray(params) ||
      typeof requestId !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(requestId)
    ) {
      post({ type: 'result', id, ok: false, code: 'INVALID_ARGUMENT' });
      return;
    }
    if (active.size >= 32 || active.has(id)) {
      post({ type: 'result', id, ok: false, code: 'BUSY' });
      return;
    }
    active.add(id);
    const connection = epoch;
    void (async () => {
      try {
        const data = await dispatch(action, params as Frame, requestId);
        if (connection !== epoch) return;
        const result = { type: 'result', id, ok: true, data };
        const json = JSON.stringify(result);
        if (json.length < 120000) post(result);
        else if (new TextEncoder().encode(json).length > 60000000)
          post({ type: 'result', id, ok: false, code: 'MESSAGE_TOO_LARGE' });
        else {
          for (let start = 0; start < json.length;) {
            let end = start + 120000;
            if (/[\uD800-\uDBFF]/.test(json.charAt(end - 1))) end--;
            post({ type: 'chunk', id, text: json.slice(start, end), last: end >= json.length });
            start = end;
          }
        }
      } catch (error) {
        const code = (error as { code?: unknown })?.code;
        if (connection === epoch)
          post({
            type: 'result',
            id,
            ok: false,
            code: typeof code === 'string' && /^[A-Z_]{2,50}$/.test(code) ? code : 'AGENT_ERROR',
          });
      } finally {
        active.delete(id);
      }
    })();
  });
  post({ type: 'hello', ...identity, capabilities });
}

export function listenForHelper(dispatch: Dispatch) {
  let current: chrome.runtime.Port | undefined;
  let pending = Promise.resolve();
  const reconcile = async () => {
    const enabled = (await chrome.storage.local.get(BRIDGE_ENABLED))[BRIDGE_ENABLED] === true;
    if (!enabled || !(await chrome.permissions.contains({ permissions: ['nativeMessaging'] }))) {
      current?.disconnect();
      current = undefined;
      await bridgeStatus.set({ state: 'off' });
      return;
    }
    if (current) return;
    const local = await chrome.storage.local.get(PROFILE);
    const temporary = await chrome.storage.session.get(SESSION);
    const profile = typeof local[PROFILE] === 'string' ? local[PROFILE] : crypto.randomUUID();
    const session = typeof temporary[SESSION] === 'string' ? temporary[SESSION] : crypto.randomUUID();
    if (!local[PROFILE]) await chrome.storage.local.set({ [PROFILE]: profile });
    if (!temporary[SESSION]) await chrome.storage.session.set({ [SESSION]: session });
    const identity = {
      backend: 'nanobrowser',
      v: 1,
      bridge: 1,
      profile,
      session,
      extension_id: chrome.runtime.id,
      version: chrome.runtime.getManifest().version,
      browser: /Edg\//.test(navigator.userAgent) ? 'Edge' : 'Chrome',
    };
    const port = chrome.runtime.connectNative(HOST);
    current = port;
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (port !== current) return;
      current = undefined;
      void bridgeStatus.set({ profile, session, state: 'unavailable' });
    });
    handleNative(port, identity, dispatch, state => {
      if (port === current) void bridgeStatus.set({ profile, session, state });
    });
  };
  const sync = () => {
    pending = pending.then(reconcile).catch(() => bridgeStatus.set({ state: 'unavailable' }));
  };
  chrome.storage.local.onChanged.addListener(changes => {
    if (BRIDGE_ENABLED in changes) sync();
  });
  chrome.permissions.onAdded.addListener(sync);
  chrome.permissions.onRemoved.addListener(sync);
  chrome.runtime.onStartup.addListener(sync);
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (
      sender.id === chrome.runtime.id &&
      sender.url === chrome.runtime.getURL('sidepanel.html') &&
      message?.type === BRIDGE_RETRY
    )
      sync();
  });
  sync();
}
