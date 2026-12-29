import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { useStorage } from '@src/ui/hooks';
import { HelperStatus } from '../HelperStatus';

vi.mock('@src/ui/hooks', () => ({ useStorage: vi.fn() }));

describe('Helper indicator', () => {
  it.each(['connected', 'waiting', 'off', 'unavailable', 'incompatible'] as const)(
    'uses the same full label for display, tooltip and accessible name when %s',
    state => {
      vi.mocked(useStorage).mockReturnValue({ state });
      const html = renderToStaticMarkup(<HelperStatus />);
      const label = state === 'connected' ? 'Connected to Helper' : 'Disconnected from Helper';
      expect(html.replace(/<[^>]+>/g, '')).toBe(label);
      expect(html).toContain(`title="${label}"`);
      expect(html).toContain(`aria-label="${label}"`);
      expect(html).toContain('aria-expanded="false"');
      expect(html.includes('bg-[#34c759]')).toBe(state === 'connected');
    },
  );
});
