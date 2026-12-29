import { useState } from 'react';
import { bridgeStatus } from '@src/ui/bridge-status';
import { useStorage } from '@src/ui/hooks';
import { t } from '@src/ui/i18n';

export function HelperStatus() {
  const status = useStorage(bridgeStatus, { state: 'off' } as const);
  const [expanded, setExpanded] = useState(false);
  const active = status.state === 'connected';
  const label = t(active ? 'helper.connected' : 'helper.disconnected');
  return (
    <div className="relative min-w-0 text-xs">
      <button
        type="button"
        title={label}
        aria-label={label}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        className="flex max-w-full items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-nb-border/40">
        <span
          aria-hidden="true"
          className={`size-2 shrink-0 rounded-full ${active ? 'bg-[#34c759]' : 'bg-zinc-400'}`}
        />
        <span className="min-w-0 text-left text-balance [overflow-wrap:anywhere]">{label}</span>
      </button>
      {expanded && (
        <div className="absolute -left-8 top-full z-50 mt-1 w-64 max-w-[calc(100vw-0.5rem)] space-y-2 rounded-lg border border-nb-border bg-white p-3 shadow-lg dark:bg-zinc-900">
          <strong>Shared Browser</strong>
          {!active && <p>{t(`helper.${status.state}`)}</p>}
          {status.binding === 'required' && <p>{t('helper.required')}</p>}
          <p>{t('helper.settings')}</p>
          <div className="select-text break-all font-mono text-[11px]">
            ID {chrome.runtime.id}
            {status.profile && <p>Profile {status.profile}</p>}
            {status.session && <p>Session {status.session}</p>}
          </div>
          {status.state === 'waiting' && <code>shared-browser nanobrowser connect</code>}
        </div>
      )}
    </div>
  );
}
