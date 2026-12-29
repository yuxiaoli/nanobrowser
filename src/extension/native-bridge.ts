// The only command source is the registered native host. No tab messages carry agent commands.
import { bridgeStatus, BRIDGE_RETRY, BRIDGE_ENABLED } from '@src/ui/bridge-status';
import type { BridgeStatus } from '@src/ui/bridge-status';
import { helperAccess, signedReader, STANDARD_HOST } from './helper-binding';

const HOST = import.meta.env.WXT_NANO_CANDIDATE === '1' ? 'com.yuxiaoli.nanobrowser.candidate' : STANDARD_HOST;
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
  report: (state: BridgeStatus['state'], terminated?: boolean) => void,
  publicKey?: CryptoKey,
) {
  const nonce = publicKey ? crypto.randomUUID() : undefined;
  const verify = publicKey && nonce ? signedReader(publicKey, identity, nonce) : undefined;
  let closed = false;
  let challenge: string | undefined;
  let connected = false;
  let epoch = 0;
  const active = new Set<string>();
  const reset = () => {
    connected = false;
    challenge = undefined;
    epoch++;
  };
  // Locally disconnecting a port does not fire its onDisconnect in this worker.
  const close = () => {
    closed = true;
    reset();
  };
  port.onDisconnect.addListener(close);
  const post = (frame: Frame) => {
    if (closed) return;
    try {
      port.postMessage(frame);
    } catch {
      close();
      report('unavailable', true);
      port.disconnect();
    }
  };
  const receive = (msg: Frame) => {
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
  };
  // Serialize verification only. receive starts a dispatch without awaiting task completion, so a
  // later cancellation can always reach it. A disconnect invalidates even already queued commands.
  let pending = Promise.resolve();
  let queued = 0;
  const reject = () => {
    if (closed) return;
    close();
    report('incompatible', true);
    port.disconnect();
  };
  port.onMessage.addListener((frame: Frame) => {
    if (closed) return;
    if (!verify || frame?.type === 'offline' || frame?.type === 'error') {
      receive(frame);
      return;
    }
    if (++queued > 64) {
      reject();
      return;
    }
    const generation = epoch;
    pending = pending
      .then(async () => {
        queued--;
        if (closed) return;
        const message = await verify(frame);
        if (!closed && generation === epoch) receive(message);
      })
      .catch(reject);
  });
  post({ type: 'hello', ...identity, capabilities, ...(nonce && { auto: true, nonce }) });
  return close;
}

export function listenForHelper(dispatch: Dispatch) {
  let current: { port: chrome.runtime.Port; close: () => void } | undefined;
  let pending = Promise.resolve();
  let generation = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  const stop = () => {
    generation++;
    clearTimeout(retry);
    const previous = current;
    current = undefined;
    previous?.close();
    previous?.port.disconnect();
  };
  // The native host parks when the Helper stops. Retry only a lost native port, with a finite
  // budget short enough for an idle worker. A worker restart always performs a fresh reconciliation.
  const retryBound = () => {
    const delay = [500, 2000, 8000][attempts++];
    if (delay !== undefined) retry = setTimeout(sync, delay);
  };
  const reconcile = async () => {
    const started = generation;
    const access = await helperAccess();
    if (started !== generation) return;
    const authorized = access.mode === 'authorized';
    const binding = authorized ? ('authorized' as const) : undefined;
    const permitted =
      access.mode !== 'off' &&
      access.mode !== 'required' &&
      (await chrome.permissions.contains({ permissions: ['nativeMessaging'] }));
    if (started !== generation) return;
    if (!permitted) {
      stop();
      await bridgeStatus.set({ state: 'off', ...(access.mode === 'required' && { binding: 'required' }) });
      return;
    }
    if (current) return;
    const local = await chrome.storage.local.get(PROFILE);
    const temporary = await chrome.storage.session.get(SESSION);
    const profile = typeof local[PROFILE] === 'string' ? local[PROFILE] : crypto.randomUUID();
    const session = typeof temporary[SESSION] === 'string' ? temporary[SESSION] : crypto.randomUUID();
    if (!local[PROFILE]) await chrome.storage.local.set({ [PROFILE]: profile });
    if (!temporary[SESSION]) await chrome.storage.session.set({ [SESSION]: session });
    if (started !== generation) return;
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
    clearTimeout(retry);
    await bridgeStatus.set({ profile, session, state: 'waiting', binding });
    if (started !== generation) return;
    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connectNative(HOST);
    } catch {
      if (authorized) retryBound();
      await bridgeStatus.set({ profile, session, state: 'unavailable', binding });
      return;
    }
    const connection = { port, close: () => {} };
    current = connection;
    const lost = () => {
      if (current !== connection) return;
      current = undefined;
      connection.close();
      void bridgeStatus.set({ profile, session, state: 'unavailable', binding });
      if (authorized) retryBound();
    };
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      lost();
    });
    connection.close = handleNative(
      port,
      identity,
      dispatch,
      (state, terminated) => {
        if (current !== connection) return;
        if (terminated && state === 'unavailable') return lost();
        if (terminated) current = undefined;
        if (state === 'connected') attempts = 0;
        void bridgeStatus.set({ profile, session, state, binding });
      },
      access.mode === 'authorized' ? access.key : undefined,
    );
  };
  function sync() {
    pending = pending.then(reconcile).catch(() => {
      stop();
      return bridgeStatus.set({ state: 'unavailable' });
    });
  }
  chrome.storage.local.onChanged.addListener(changes => {
    if (BRIDGE_ENABLED in changes) {
      stop();
      attempts = 0;
      if (changes[BRIDGE_ENABLED].newValue === false) void bridgeStatus.set({ state: 'off' });
      sync();
    }
  });
  chrome.permissions.onAdded.addListener(sync);
  chrome.permissions.onRemoved.addListener(permissions => {
    if (permissions.permissions?.includes('nativeMessaging')) stop();
    sync();
  });
  chrome.runtime.onStartup.addListener(sync);
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (
      sender.id === chrome.runtime.id &&
      sender.url?.split('#')[0] === chrome.runtime.getURL('options.html') &&
      message?.type === BRIDGE_RETRY
    ) {
      stop();
      attempts = 0;
      sync();
    }
  });
  sync();
}
