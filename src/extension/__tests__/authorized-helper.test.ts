import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BRIDGE_ENABLED, BRIDGE_BOUND, bridgeStatus } from '@src/ui/bridge-status';
import { helperAccess, STANDARD_HOST } from '../helper-binding';
import { handleNative, listenForHelper } from '../native-bridge';

const identity = {
  backend: 'nanobrowser',
  v: 1,
  bridge: 1,
  version: '0.3.3',
  extension_id: 'a'.repeat(32),
  session: crypto.randomUUID(),
  profile: crypto.randomUUID(),
  browser: 'Chrome',
};
const probe = { type: 'probe', ...identity, id: 'a'.repeat(32) };
const connected = { ...probe, type: 'connected' };
const request = {
  type: 'request',
  profile: identity.profile,
  session: identity.session,
  id: 'b'.repeat(32),
  action: 'task.start',
  params: { message: '你好' },
  request_id: crypto.randomUUID(),
};
type Frame = Record<string, unknown>;
const encode = (data: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(data)));
const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
const binding = {
  v: 1,
  host: STANDARD_HOST,
  extension_id: identity.extension_id,
  public_key: encode(await crypto.subtle.exportKey('spki', pair.publicKey)),
};
const signed = async (nonce: string, seq: number, frame: Frame) => {
  const body = JSON.stringify(frame);
  const bytes = new TextEncoder().encode(
    ['sb-nano-auto-v1', identity.extension_id, identity.profile, identity.session, nonce, String(seq), body].join('\n'),
  );
  const signature = encode(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, bytes));
  return { type: 'signed', seq, body, signature };
};

function nativePort() {
  let receive!: (msg: Frame) => void;
  const close: Array<() => void> = [];
  const send = vi.fn();
  const disconnect = vi.fn();
  const port = {
    onMessage: {
      addListener: (listener: typeof receive) => {
        receive = listener;
      },
    },
    onDisconnect: { addListener: (listener: () => void) => close.push(listener) },
    postMessage: send,
    disconnect,
  } as unknown as chrome.runtime.Port;
  return { port, send, disconnect, receive: (msg: Frame) => receive(msg), crash: () => close.forEach(fn => fn()) };
}

let local: Frame;
let session: Frame;
let changed: (delta: Frame) => void;
let startup: () => void;
let ports: ReturnType<typeof nativePort>[];
const connect = vi.fn((host: string) => {
  expect(host).toBe(STANDARD_HOST);
  const entry = nativePort();
  ports.push(entry);
  return entry.port;
});
beforeEach(() => {
  local = {};
  session = {};
  ports = [];
  const area = (state: Frame) => ({
    get: async (keys: string | string[]) =>
      Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(k => [k, state[k]])),
    set: async (update: Frame) => void Object.assign(state, update),
    onChanged: {
      addListener: (listener: typeof changed) => {
        changed = listener;
      },
    },
  });
  vi.stubEnv('WXT_WINDOWS_BRIDGE', '1');
  vi.stubEnv('WXT_NANO_CANDIDATE', undefined);
  vi.stubEnv('WXT_AUTORUN_URL', undefined);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(binding)),
  );
  vi.stubGlobal('chrome', {
    storage: { local: area(local), session: area(session) },
    permissions: {
      contains: vi.fn(async () => true),
      onAdded: { addListener: vi.fn() },
      onRemoved: { addListener: vi.fn() },
    },
    runtime: {
      id: identity.extension_id,
      connectNative: connect,
      getManifest: () => ({ permissions: ['nativeMessaging'], version: '0.3.3' }),
      getURL: (file: string) => 'chrome-extension://' + identity.extension_id + '/' + file,
      onStartup: {
        addListener: (listener: typeof startup) => {
          startup = listener;
        },
      },
      onMessage: { addListener: vi.fn() },
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('requires an installer file for this host and extension even when a legacy Windows switch was on', async () => {
  local[BRIDGE_ENABLED] = true;
  for (const data of [
    null,
    { ...binding, host: 'wrong' },
    { ...binding, extension_id: 'b'.repeat(32) },
    { ...binding, public_key: '!!!!' },
    { ...binding, v: 2 },
  ]) {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(data));
    await expect(helperAccess()).resolves.toEqual({ mode: 'required' });
  }
  vi.mocked(fetch).mockRejectedValueOnce(new Error('missing file'));
  listenForHelper(vi.fn());
  await vi.waitFor(() => expect(session['nb.sharedBrowser.status']).toEqual({ state: 'off', binding: 'required' }));
  expect(connect).not.toHaveBeenCalled();
});

it('cannot downgrade a bound profile if its binding disappears, even across build types', async () => {
  await expect(helperAccess()).resolves.toMatchObject({ mode: 'authorized' });
  expect(local[BRIDGE_BOUND]).toBe(true);
  expect(fetch).toHaveBeenCalledWith(
    chrome.runtime.getURL('shared-browser-binding.json'),
    expect.objectContaining({ cache: 'no-store' }),
  );
  local[BRIDGE_ENABLED] = true;
  vi.mocked(fetch).mockRejectedValueOnce(new Error('gone'));
  await expect(helperAccess()).resolves.toEqual({ mode: 'required' });
  vi.stubEnv('WXT_WINDOWS_BRIDGE', undefined);
  await expect(helperAccess()).resolves.toEqual({ mode: 'required' });
  local[BRIDGE_ENABLED] = false;
  await expect(helperAccess()).resolves.toEqual({ mode: 'off' });
});

it('keeps optional builds opt-in, excludes candidates, and requires manifest and browser permission', async () => {
  vi.stubEnv('WXT_WINDOWS_BRIDGE', undefined);
  await expect(helperAccess()).resolves.toEqual({ mode: 'off' });
  local[BRIDGE_ENABLED] = true;
  await expect(helperAccess()).resolves.toEqual({ mode: 'manual' });
  delete local[BRIDGE_ENABLED];
  vi.stubEnv('WXT_WINDOWS_BRIDGE', '1');
  vi.stubEnv('WXT_NANO_CANDIDATE', '1');
  await expect(helperAccess()).resolves.toEqual({ mode: 'off' });
  vi.stubEnv('WXT_NANO_CANDIDATE', undefined);
  vi.spyOn(chrome.runtime, 'getManifest').mockReturnValueOnce({
    permissions: [],
  } as unknown as chrome.runtime.Manifest);
  await expect(helperAccess()).resolves.toEqual({ mode: 'required' });
  expect(fetch).not.toHaveBeenCalled();
  Object.assign(chrome.permissions, { contains: vi.fn(async () => false) });
  listenForHelper(vi.fn());
  await vi.waitFor(() => expect(session['nb.sharedBrowser.status']).toEqual({ state: 'off' }));
  expect(bridgeStatus.getSnapshot()?.state).toBe('off');
  expect(connect).not.toHaveBeenCalled();
});

it('opens on startup without panel input, recovers a lost port with a fresh nonce, and honors a persistent stop', async () => {
  listenForHelper(vi.fn());
  await vi.waitFor(() => expect(ports).toHaveLength(1));
  const hello = ports[0].send.mock.calls[0][0];
  expect(hello).toMatchObject({ type: 'hello', auto: true, nonce: expect.any(String) });
  expect(local[BRIDGE_ENABLED]).toBeUndefined();
  startup();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(ports).toHaveLength(1);
  ports[0].crash();
  await vi.waitFor(() => expect(ports).toHaveLength(2), { timeout: 2500 });
  const next = ports[1].send.mock.calls[0][0];
  expect(next.nonce).not.toBe(hello.nonce);
  expect(next).toMatchObject({ session: hello.session, profile: hello.profile });
  local[BRIDGE_ENABLED] = false;
  changed({ [BRIDGE_ENABLED]: { newValue: false } });
  expect(ports[1].disconnect).toHaveBeenCalledOnce();
  startup();
  await vi.waitFor(() => expect(session['nb.sharedBrowser.status']).toEqual({ state: 'off' }));
  await expect(helperAccess()).resolves.toEqual({ mode: 'off' });
  expect(ports).toHaveLength(2);
});

function bound() {
  const entry = nativePort();
  const dispatch = vi.fn().mockResolvedValue({});
  const report = vi.fn();
  const close = handleNative(entry.port, identity, dispatch, report, pair.publicKey);
  const nonce = entry.send.mock.calls[0][0].nonce as string;
  return { ...entry, dispatch, report, nonce, close };
}

it('authenticates in wire order while a running task does not block a signed cancellation', async () => {
  const { dispatch, receive, nonce, send, report } = bound();
  dispatch.mockImplementationOnce(() => new Promise(() => {}));
  const cancel = {
    ...request,
    action: 'task.cancel',
    id: 'c'.repeat(32),
    request_id: crypto.randomUUID(),
    params: { task_id: 'running' },
  };
  const frames = await Promise.all([probe, connected, request, cancel].map((msg, i) => signed(nonce, i + 1, msg)));
  frames.forEach(receive);
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1][0]).toEqual({ ...probe, type: 'proof' });
  expect(dispatch).toHaveBeenNthCalledWith(1, 'task.start', request.params, request.request_id);
  expect(dispatch).toHaveBeenNthCalledWith(2, 'task.cancel', cancel.params, cancel.request_id);
  receive({ type: 'offline' });
  expect(report).toHaveBeenLastCalledWith('waiting');
  receive(await signed(nonce, 5, probe));
  receive(await signed(nonce, 6, connected));
  await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith('connected'));
  receive(frames[2]);
  await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith('incompatible', true));
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it('cannot dispatch after revocation, including a message awaiting signature verification', async () => {
  const { dispatch, receive, nonce, report, close } = bound();
  receive(await signed(nonce, 1, probe));
  receive(await signed(nonce, 2, connected));
  await vi.waitFor(() => expect(report).toHaveBeenCalledWith('connected'));
  receive(await signed(nonce, 3, request));
  close();
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(dispatch).not.toHaveBeenCalled();
});

it.each(['unsigned', 'tampered', 'other port', 'out of sequence'])(
  'closes the bound port for %s commands',
  async fault => {
    const { dispatch, receive, nonce, report, disconnect } = bound();
    receive(await signed(nonce, 1, probe));
    receive(await signed(nonce, 2, connected));
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith('connected'));
    const frame = await signed(
      fault === 'other port' ? crypto.randomUUID() : nonce,
      fault === 'out of sequence' ? 4 : 3,
      request,
    );
    if (fault === 'tampered') frame.body += ' ';
    receive(fault === 'unsigned' ? request : frame);
    await vi.waitFor(() => expect(disconnect).toHaveBeenCalledOnce());
    expect(dispatch).not.toHaveBeenCalled();
  },
);
