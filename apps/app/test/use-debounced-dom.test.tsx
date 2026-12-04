// SPDX-License-Identifier: AGPL-3.0-only
// useDebounced (#6332): the value a search box sends to the server settles only after a pause in typing. The foreign invoice search of the voucher form (apps/app/src/routes/vouchers.tsx) reads its
// query term through it, so a few keys are one request and not one request each. Mounted on the shared fake DOM with real timers and a short pause.
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

// Install the scoped DOM before importing react-dom/client so React 19 registers its listeners cleanly (as the other mounted tests do).
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();
const { useDebounced } = await import('../src/lib/use-debounced.ts');

// Long enough that the awaited renders of one test never outlast it on a slow runner; the pauses below cost three times this.
const PAUSE_MS = 150;

function Probe({ value }: { value: string }) {
  const settled = useDebounced(value, PAUSE_MS);
  return <span data-testid="settled">{settled}</span>;
}

describe('useDebounced (#6332)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  function mount() {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const show = async (value: string) => {
      await act(async () => {
        root.render(<Probe value={value} />);
      });
    };
    const settled = () => container.querySelector('[data-testid="settled"]')?.textContent;
    const pause = async (times = 3) => {
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, PAUSE_MS * times));
      });
    };
    return { show, settled, pause };
  }

  it('keeps the settled value while keys come faster than the pause, and takes only the last text once it passes', async () => {
    const { show, settled, pause } = mount();
    await show('');
    expect(settled()).toBe('');
    // Three keys inside the pause: none of the intermediate texts ever settles.
    await show('U');
    await show('US');
    await show('USD');
    expect(settled()).toBe('');
    await pause();
    expect(settled()).toBe('USD');
  });

  it('settles each text that stays for the whole pause, and an unchanged text needs no new pause', async () => {
    const { show, settled, pause } = mount();
    await show('A');
    await pause();
    expect(settled()).toBe('A');
    await show('AB');
    expect(settled()).toBe('A');
    await pause();
    expect(settled()).toBe('AB');
    // The same text again changes nothing.
    await show('AB');
    expect(settled()).toBe('AB');
  });
});
