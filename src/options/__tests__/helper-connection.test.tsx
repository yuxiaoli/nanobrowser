import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { useStorage } from '@src/ui/hooks';
import { HelperConnection } from '../HelperConnection';

vi.mock('@src/ui/hooks', () => ({ useStorage: vi.fn() }));

it.each([
  [{ state: 'off' }, false, false],
  [{ state: 'off', binding: 'required' }, false, true],
  [{ state: 'connected', binding: 'authorized' }, true, false],
  [{ state: 'waiting', binding: 'authorized' }, true, false],
  [{ state: 'unavailable' }, true, false],
] as const)('shows the profile switch separately from connectivity for %o', (status, checked, disabled) => {
  vi.mocked(useStorage).mockReturnValue(status);
  const html = renderToStaticMarkup(<HelperConnection />);
  const button = html.match(/<button[^>]+role="switch"[^>]*>/)?.[0];
  expect(button).toContain('id="shared-browser-helper-connection"');
  expect(button).toContain('aria-label="Helper connection"');
  expect(button).toContain(`aria-checked="${checked}"`);
  expect(button?.includes('disabled')).toBe(disabled);
});
