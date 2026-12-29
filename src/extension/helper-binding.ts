// The installer writes public metadata next to manifest.json after explicit authorization.
// The extension never receives the host's private key or imports a key over Native Messaging.
import { z } from 'zod';
import { BRIDGE_BOUND, BRIDGE_ENABLED } from '@src/ui/bridge-status';

export const STANDARD_HOST = 'com.yuxiaoli.nanobrowser';
const binding = z.strictObject({
  v: z.literal(1),
  host: z.literal(STANDARD_HOST),
  extension_id: z.string().regex(/^[a-p]{32}$/),
  public_key: z.string().max(512),
});

function decode(encoded: string) {
  const binary = atob(encoded);
  if (btoa(binary) !== encoded) throw new Error('Invalid encoding.');
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

type Access = { mode: 'off' | 'manual' | 'required' } | { mode: 'authorized'; key: CryptoKey };

export async function helperAccess(): Promise<Access> {
  const saved = await chrome.storage.local.get([BRIDGE_ENABLED, BRIDGE_BOUND]);
  if (saved[BRIDGE_ENABLED] === false) return { mode: 'off' };
  const windows =
    import.meta.env.WXT_WINDOWS_BRIDGE === '1' &&
    import.meta.env.WXT_NANO_CANDIDATE !== '1' &&
    !import.meta.env.WXT_AUTORUN_URL;
  if (!windows) {
    // Replacing a bound installation with a manual build must not grant an unsigned host access.
    if (saved[BRIDGE_BOUND]) return { mode: 'required' };
    return { mode: saved[BRIDGE_ENABLED] === true ? 'manual' : 'off' };
  }
  if (!chrome.runtime.getManifest().permissions?.includes('nativeMessaging')) return { mode: 'required' };
  try {
    const response = await fetch(chrome.runtime.getURL('shared-browser-binding.json'), {
      cache: 'no-store',
      redirect: 'error',
    });
    if (!response.ok) return { mode: 'required' };
    const text = await response.text();
    if (text.length > 4096) return { mode: 'required' };
    const data = binding.parse(JSON.parse(text));
    if (data.extension_id !== chrome.runtime.id) return { mode: 'required' };
    const key = await crypto.subtle.importKey(
      'spki',
      decode(data.public_key),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    if (!saved[BRIDGE_BOUND]) await chrome.storage.local.set({ [BRIDGE_BOUND]: true });
    return { mode: 'authorized', key };
  } catch {
    return { mode: 'required' };
  }
}

const envelope = z.strictObject({
  type: z.literal('signed'),
  seq: z.int().positive(),
  body: z.string().max(1048576),
  signature: z.string().length(88),
});

// One verifier per native port. Reconnecting the Helper on a parked port does not reset its sequence.
export function signedReader(key: CryptoKey, identity: Record<string, unknown>, nonce: string) {
  const prefix = ['sb-nano-auto-v1', identity.extension_id, identity.profile, identity.session, nonce];
  let expected = 1;
  return async (input: unknown) => {
    const { seq, body, signature } = envelope.parse(input);
    const raw = decode(signature);
    const data = new TextEncoder().encode([...prefix, String(seq), body].join('\n'));
    if (
      seq !== expected ||
      raw.length !== 64 ||
      !(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, raw, data))
    )
      throw new Error('Invalid Helper signature.');
    const message: unknown = JSON.parse(body);
    if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Invalid Helper message.');
    const frame = message as Record<string, unknown>;
    if (frame.type !== 'probe' && frame.type !== 'connected' && frame.type !== 'request')
      throw new Error('Unexpected Helper message.');
    expected++;
    return frame;
  };
}
