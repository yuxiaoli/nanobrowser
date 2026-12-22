import { describe, expect, it, vi } from 'vitest';
import { handleNative } from '../native-bridge';

const identity = {
  backend: 'nanobrowser',
  bridge: 1,
  v: 1,
  version: '0.3.1',
  extension_id: 'a'.repeat(32),
  profile: crypto.randomUUID(),
  session: crypto.randomUUID(),
  browser: 'Chrome',
};
const probe = { type: 'probe', id: '1'.repeat(32), ...identity };
const command = {
  type: 'request',
  id: '2'.repeat(32),
  request_id: crypto.randomUUID(),
  action: 'chat.list',
  params: {},
  profile: identity.profile,
  session: identity.session,
};

function open() {
  const send = vi.fn();
  const report = vi.fn();
  const dispatch = vi.fn().mockResolvedValue({ chats: [] });
  let receive!: (frame: unknown) => void;
  const port = {
    onDisconnect: { addListener: vi.fn() },
    onMessage: { addListener: (listener: typeof receive) => (receive = listener) },
    postMessage: send,
  } as unknown as chrome.runtime.Port;
  handleNative(port, identity, dispatch, report);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ ...identity, type: 'hello' }));
  return { receive, dispatch, report, send };
}

describe('Shared Browser native port', () => {
  it('requires the matching challenge and rejects a changed session and protocol', () => {
    const { receive, dispatch, report, send } = open();
    receive(command);
    receive({ ...probe, type: 'connected' });
    receive({ ...probe, bridge: 2 });
    expect(report).toHaveBeenCalledWith('incompatible');
    receive(probe);
    expect(send).toHaveBeenLastCalledWith({ ...probe, type: 'proof' });
    receive({ ...probe, type: 'connected', id: '3'.repeat(32) });
    receive(command);
    expect(dispatch).not.toHaveBeenCalled();
    receive({ ...probe, type: 'connected' });
    expect(report).toHaveBeenLastCalledWith('connected');
    receive({ ...command, session: crypto.randomUUID() });
    receive({ ...command, action: 'approve' });
    expect(dispatch).not.toHaveBeenCalled();
    receive(command);
    expect(dispatch).toHaveBeenCalledWith('chat.list', {}, command.request_id);
  });

  it('discards late responses on disconnect and never replays a request', async () => {
    const { receive, dispatch, send } = open();
    receive(probe);
    receive({ ...probe, type: 'connected' });
    receive(command);
    receive({ type: 'offline' });
    receive(command);
    await Promise.resolve();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('bounds large frames and preserves Unicode through reassembly', async () => {
    const { receive, dispatch, send } = open();
    const data = { text: '中文🧭'.repeat(70000) };
    dispatch.mockResolvedValueOnce(data);
    receive(probe);
    receive({ ...probe, type: 'connected' });
    receive(command);
    await vi.waitFor(() => expect(send.mock.lastCall?.[0].last).toBe(true));
    const chunks = send.mock.calls.slice(2).map(([chunk]) => chunk);
    expect(chunks.every(c => new TextEncoder().encode(JSON.stringify(c)).length <= 1048576)).toBe(true);
    expect(JSON.parse(chunks.map(c => c.text).join('')).data).toEqual(data);
  });
});
