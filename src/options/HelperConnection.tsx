import { useState } from 'react';
import { bridgeStatus, BRIDGE_ENABLED, BRIDGE_RETRY } from '@src/ui/bridge-status';
import { Button, Switch } from '@src/ui/components';
import { useStorage } from '@src/ui/hooks';
import { t } from '@src/ui/i18n';
import { SettingsCard, SettingsRow } from './SettingsCard';

export function HelperConnection() {
  const status = useStorage(bridgeStatus, { state: 'off' } as const);
  const [denied, setDenied] = useState(false);
  const [pending, setPending] = useState(false);
  const required = status.binding === 'required';
  const toggle = async (enable: boolean) => {
    const request = { permissions: ['nativeMessaging'] as chrome.runtime.ManifestPermission[] };
    const optional = !chrome.runtime.getManifest().permissions?.includes('nativeMessaging');
    setPending(true);
    setDenied(false);
    try {
      if (enable && optional && !(await chrome.permissions.request(request))) {
        setDenied(true);
        return;
      }
      await chrome.storage.local.set({ [BRIDGE_ENABLED]: enable });
      if (!enable && optional) await chrome.permissions.remove(request);
    } catch {
      setDenied(true);
    } finally {
      setPending(false);
    }
  };
  const retry = () => chrome.runtime.sendMessage({ type: BRIDGE_RETRY }).catch(() => undefined);
  return (
    <SettingsCard title="Shared Browser" description={t('helper.scope')} className="flex flex-col gap-3">
      <SettingsRow
        label={t('helper.connection')}
        description={t(
          required ? 'helper.required' : status.binding === 'authorized' ? 'helper.automatic' : 'helper.manual',
        )}>
        <Switch
          id="shared-browser-helper-connection"
          aria-label={t('helper.connection')}
          checked={status.state !== 'off'}
          disabled={pending || required}
          onChange={on => void toggle(on)}
        />
      </SettingsRow>
      <div className="flex flex-wrap items-center gap-2 text-sm text-nb-muted">
        <span role="status">{denied ? t('helper.denied') : t(`helper.${status.state}`)}</span>
        {(required || status.state === 'unavailable' || status.state === 'incompatible') && (
          <Button variant="ghost" onClick={() => void retry()}>
            {t('helper.retry')}
          </Button>
        )}
      </div>
    </SettingsCard>
  );
}
