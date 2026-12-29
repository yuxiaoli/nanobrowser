import { createStorage } from '@src/store/storage';

export type BridgeStatus = {
  state: 'off' | 'unavailable' | 'waiting' | 'connected' | 'incompatible';
  binding?: 'required' | 'authorized';
  profile?: string;
  session?: string;
};

export const bridgeStatus = createStorage<BridgeStatus>(
  'nb.sharedBrowser.status',
  { state: 'off' },
  {
    area: 'session',
    liveUpdate: true,
  },
);
export const BRIDGE_ENABLED = 'nb.sharedBrowser.enabled';
export const BRIDGE_BOUND = 'nb.sharedBrowser.bound';
export const BRIDGE_RETRY = 'nb.sharedBrowser.retry';
