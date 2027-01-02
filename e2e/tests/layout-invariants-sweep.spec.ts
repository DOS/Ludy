// SPDX-License-Identifier: AGPL-3.0-only
// Tier 1 CI Playwright Layout Invariant Sweep (#14473).
// Checks core authenticated routes across 1440x900, 1180x800 (laptop breakpoint where md:pb-16
// activates), and 375x812 (mobile), in both Light and Dark modes, with zero AI token cost.
//
// Enforced invariants per (route, viewport, theme):
// 1. Zero nested active vertical scrollbars inside [data-app-shell-scroller] and zero adjacent
//    active vertical scrollbars along the right edge.
// 2. Zero horizontal overflow on document, [data-app-shell-scroller], main#main-content, and
//    self-clipping route roots (leaving intentional overflow-x-auto containers exempt).
// 3. Zero console errors, zero uncaught page errors, and zero HTTP >= 400 responses.
// 4. Zero clipped or overlapping topbar primary actions (+, bell badge, ?, and any other visible
//    control such as Vy, AI meter pill, search, or home).
// 5. Mobile 375x812 primary header control touch target sanity (>= 44px width and height).
import { expect, test, type ConsoleMessage, type Page, type Response } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

interface ViewportSpec {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly mobile: boolean;
}

interface CoreRoute {
  readonly key: string;
  readonly path: string;
}

interface RuntimeTracker {
  enabled: boolean;
  context: string;
  errors: string[];
}

interface LayoutEvaluation {
  readonly violations: string[];
}

const VIEWPORTS: readonly ViewportSpec[] = [
  { name: 'desktop-1440', width: 1440, height: 900, mobile: false },
  { name: 'laptop-1180', width: 1180, height: 800, mobile: false },
  { name: 'mobile-375', width: 375, height: 812, mobile: true },
];

const THEMES = ['light', 'dark'] as const;

const CORE_ROUTES: readonly CoreRoute[] = [
  { key: 'vy', path: 'vy' },
  { key: 'messenger', path: 'messenger' },
  { key: 'mail', path: 'mail' },
  { key: 'calendar', path: 'calendar' },
  { key: 'meetings', path: 'meetings' },
  { key: 'tasks', path: 'tasks' },
  { key: 'my-work', path: 'my-work' },
  { key: 'notes', path: 'notes' },
  { key: 'finance', path: 'accounting' },
  { key: 'crm-inbox', path: 'social/inbox' },
  { key: 'crm-deals', path: 'deals' },
  { key: 'hr', path: 'hr/employees' },
  { key: 'esign', path: 'sign/envelopes' },
  { key: 'settings', path: 'settings' },
];

async function waitForLayoutSettle(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve());
        });
      }),
  );
}

async function checkScrollAndOverflowInvariants(page: Page): Promise<LayoutEvaluation> {
  return page.evaluate(() => {
    const violations: string[] = [];
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    const docScrollWidth = document.documentElement.scrollWidth;

    if (docScrollWidth > innerWidth + 1) {
      violations.push(
        `horizontal overflow: document.documentElement.scrollWidth=${docScrollWidth} > innerWidth=${innerWidth} (+1 tolerance)`,
      );
    }

    const describeEl = (el: Element): string => {
      const testId = el.getAttribute('data-testid');
      if (testId) return `[data-testid="${testId}"]`;
      if (el.hasAttribute('data-app-shell-scroller')) return '[data-app-shell-scroller]';
      const id = el.id;
      if (id) return `${el.tagName.toLowerCase()}#${id}`;
      const classes =
        typeof el.className === 'string'
          ? el.className
              .split(/\s+/)
              .filter(Boolean)
              .slice(0, 3)
              .join('.')
          : '';
      return classes ? `${el.tagName.toLowerCase()}.${classes}` : el.tagName.toLowerCase();
    };

    const isHorizontalClipCandidate = (el: Element): boolean => {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const overflowX = style.overflowX;
      if (overflowX !== 'hidden' && overflowX !== 'clip') return false;
      const rect = el.getBoundingClientRect();
      return rect.width >= 40 && rect.height >= 40;
    };

    // Check clipped shell and route roots so overflow-x-clip / overflow-x-hidden cannot hide wide content.
    const checkedClipRoots = new Set<Element>();
    const mainEl = document.querySelector('main#main-content');
    const shellScroller = document.querySelector('[data-app-shell-scroller]');
    for (const candidate of [shellScroller, mainEl, document.querySelector('[data-testid="calendar-page"]')]) {
      if (!candidate || checkedClipRoots.has(candidate)) continue;
      checkedClipRoots.add(candidate);
      if (candidate.scrollWidth > candidate.clientWidth + 1) {
        violations.push(
          `horizontal overflow inside ${describeEl(candidate)}: scrollWidth=${candidate.scrollWidth} > clientWidth=${candidate.clientWidth} (+1 tolerance)`,
        );
      }
    }
    if (mainEl) {
      for (const child of mainEl.children) {
        if (checkedClipRoots.has(child)) continue;
        if (!isHorizontalClipCandidate(child)) continue;
        checkedClipRoots.add(child);
        if (child.scrollWidth > child.clientWidth + 1) {
          violations.push(
            `horizontal overflow inside ${describeEl(child)}: scrollWidth=${child.scrollWidth} > clientWidth=${child.clientWidth} (+1 tolerance)`,
          );
        }
      }
    }

    const isPaneCandidate = (el: Element, minSize: number): boolean => {
      const tag = el.tagName;
      if (tag === 'TEXTAREA' || tag === 'PRE' || tag === 'CODE' || tag === 'SELECT') return false;
      if (el.closest('[aria-hidden="true"], [inert], [role="dialog"], [data-collapsed="true"]')) {
        return false;
      }
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity || '1') <= 0) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width < minSize || rect.height < minSize) return false;
      return rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth;
    };

    const isActiveVerticalScroller = (el: Element, allowVisibleRoot: boolean): boolean => {
      const style = window.getComputedStyle(el);
      const overflowY = style.overflowY;
      const canScroll = allowVisibleRoot
        ? overflowY !== 'hidden' && overflowY !== 'clip'
        : overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
      if (!canScroll) return false;
      return el.scrollHeight > el.clientHeight + 1;
    };

    const shellIsActiveScroller = Boolean(
      shellScroller &&
        isActiveVerticalScroller(shellScroller, false) &&
        (() => {
          const rect = shellScroller.getBoundingClientRect();
          return rect.width >= 100 && rect.height >= 100;
        })(),
    );

    const activeRightEdgeScrollers: Array<{ el: Element; rect: DOMRect; label: string }> = [];
    const scrollingRoot = document.scrollingElement;
    const rootIsActiveScroller = Boolean(scrollingRoot && isActiveVerticalScroller(scrollingRoot, true));
    if (scrollingRoot && rootIsActiveScroller) {
      const rootRect = new DOMRect(0, 0, innerWidth, innerHeight);
      activeRightEdgeScrollers.push({
        el: scrollingRoot,
        rect: rootRect,
        label: `document (${scrollingRoot.scrollHeight}/${scrollingRoot.clientHeight})`,
      });
    }

    // Single DOM pass for both nested [data-app-shell-scroller] checks and adjacent right-edge scrollbar checks.
    for (const el of document.querySelectorAll('*')) {
      if (el === scrollingRoot) continue;
      if (el === document.body && rootIsActiveScroller) continue;
      if (!isPaneCandidate(el, 100)) continue;
      if (!isActiveVerticalScroller(el, false)) continue;

      if (shellIsActiveScroller && shellScroller && el !== shellScroller && shellScroller.contains(el)) {
        violations.push(
          `nested active vertical scrollbar: [data-app-shell-scroller] (${shellScroller.scrollHeight}/${shellScroller.clientHeight}) wraps ${describeEl(el)} (${el.scrollHeight}/${el.clientHeight})`,
        );
      }

      const rect = el.getBoundingClientRect();
      if (rect.right < innerWidth - 64) continue;
      activeRightEdgeScrollers.push({
        el,
        rect,
        label: `${describeEl(el)} (${el.scrollHeight}/${el.clientHeight}, right=${Math.round(rect.right)})`,
      });
    }

    for (let i = 0; i < activeRightEdgeScrollers.length; i += 1) {
      const first = activeRightEdgeScrollers[i];
      if (!first) continue;
      for (let j = i + 1; j < activeRightEdgeScrollers.length; j += 1) {
        const second = activeRightEdgeScrollers[j];
        if (!second) continue;
        const rightDelta = Math.abs(first.rect.right - second.rect.right);
        const verticalOverlap =
          Math.min(first.rect.bottom, second.rect.bottom) - Math.max(first.rect.top, second.rect.top);
        if (rightDelta <= 48 && verticalOverlap >= 80) {
          violations.push(
            `adjacent right-edge vertical scrollbars: ${first.label} and ${second.label} (rightDelta=${Math.round(rightDelta)}px, overlap=${Math.round(verticalOverlap)}px)`,
          );
        }
      }
    }

    return { violations };
  });
}

async function checkHeaderInvariants(page: Page, mobile: boolean): Promise<LayoutEvaluation> {
  return page.evaluate((isMobile) => {
    const violations: string[] = [];
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    const headerTestId = isMobile ? 'phone-header' : 'global-top-bar';
    const header = document.querySelector(`[data-testid="${headerTestId}"]`);

    if (!header) {
      return { violations: [`missing header [data-testid="${headerTestId}"]`] };
    }

    const headerStyle = window.getComputedStyle(header);
    const headerRect = header.getBoundingClientRect();
    if (headerStyle.display === 'none' || headerRect.width === 0 || headerRect.height === 0) {
      return { violations: [`header [data-testid="${headerTestId}"] is not visible`] };
    }

    if (
      headerRect.left < -1 ||
      headerRect.top < -1 ||
      headerRect.right > innerWidth + 1 ||
      headerRect.bottom > innerHeight + 1
    ) {
      violations.push(
        `header [data-testid="${headerTestId}"] clipped outside viewport (${Math.round(headerRect.left)},${Math.round(headerRect.top)} -> ${Math.round(headerRect.right)},${Math.round(headerRect.bottom)} in ${innerWidth}x${innerHeight})`,
      );
    }

    const isVisible = (el: Element): boolean => {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity || '1') <= 0) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const describeControl = (el: Element): string => {
      const testId = el.getAttribute('data-testid');
      if (testId) return `[data-testid="${testId}"]`;
      const ariaLabel = el.getAttribute('aria-label');
      if (ariaLabel) return `${el.tagName.toLowerCase()}[aria-label="${ariaLabel}"]`;
      return el.tagName.toLowerCase();
    };

    if (!isMobile) {
      for (const requiredTestId of [
        'shell-quick-capture-btn',
        'topbar-notifications-link',
        'topbar-whats-new-btn',
      ]) {
        const el = header.querySelector(`[data-testid="${requiredTestId}"]`);
        if (!el || !isVisible(el)) {
          violations.push(`missing or hidden topbar primary action [data-testid="${requiredTestId}"]`);
        }
      }
    }

    const controls = [...header.querySelectorAll('a[href], button')].filter(isVisible);
    const controlBoxes: Array<{ el: Element; rect: DOMRect; label: string }> = [];

    for (const control of controls) {
      const rect = control.getBoundingClientRect();
      const label = describeControl(control);

      if (
        rect.left < -1 ||
        rect.top < -1 ||
        rect.right > innerWidth + 1 ||
        rect.bottom > innerHeight + 1
      ) {
        violations.push(
          `header control clipped outside viewport: ${label} (${Math.round(rect.left)},${Math.round(rect.top)} -> ${Math.round(rect.right)},${Math.round(rect.bottom)} in ${innerWidth}x${innerHeight})`,
        );
      }

      if (
        rect.left < headerRect.left - 1 ||
        rect.right > headerRect.right + 1 ||
        rect.top < headerRect.top - 1 ||
        rect.bottom > headerRect.bottom + 1
      ) {
        violations.push(
          `header control clipped outside ${headerTestId}: ${label} (${Math.round(rect.left)},${Math.round(rect.top)} -> ${Math.round(rect.right)},${Math.round(rect.bottom)} in header ${Math.round(headerRect.left)},${Math.round(headerRect.top)} -> ${Math.round(headerRect.right)},${Math.round(headerRect.bottom)})`,
        );
      }

      if (isMobile) {
        if (rect.width < 43.5 || rect.height < 43.5) {
          violations.push(
            `mobile header control below 44px touch target: ${label} (${rect.width.toFixed(1)}x${rect.height.toFixed(1)}px)`,
          );
        }
      }

      controlBoxes.push({ el: control, rect, label });
    }

    for (let i = 0; i < controlBoxes.length; i += 1) {
      const first = controlBoxes[i];
      if (!first) continue;
      for (let j = i + 1; j < controlBoxes.length; j += 1) {
        const second = controlBoxes[j];
        if (!second) continue;
        if (first.el.contains(second.el) || second.el.contains(first.el)) continue;
        const overlapsX = first.rect.right > second.rect.left + 1 && second.rect.right > first.rect.left + 1;
        const overlapsY = first.rect.bottom > second.rect.top + 1 && second.rect.bottom > first.rect.top + 1;
        if (overlapsX && overlapsY) {
          violations.push(`header controls overlap: ${first.label} and ${second.label}`);
        }
      }
    }

    if (!isMobile) {
      for (const badgeTestId of ['topbar-notifications-badge', 'whats-new-unread-dot']) {
        const badge = header.querySelector(`[data-testid="${badgeTestId}"]`);
        if (!badge || !isVisible(badge)) continue;
        const rect = badge.getBoundingClientRect();
        if (
          rect.left < headerRect.left - 1 ||
          rect.right > headerRect.right + 1 ||
          rect.top < headerRect.top - 1 ||
          rect.bottom > headerRect.bottom + 1 ||
          rect.right > innerWidth + 1
        ) {
          violations.push(
            `topbar badge clipped: [data-testid="${badgeTestId}"] (${Math.round(rect.left)},${Math.round(rect.top)} -> ${Math.round(rect.right)},${Math.round(rect.bottom)})`,
          );
        }
      }
    }

    return { violations };
  }, mobile);
}

test('Tier 1 layout invariant sweep passes across core routes, 1440/1180/375px, and Light/Dark modes (#14473)', async ({
  page,
}) => {
  test.setTimeout(300_000);

  const tracker: RuntimeTracker = {
    enabled: false,
    context: 'setup',
    errors: [],
  };

  page.on('console', (msg: ConsoleMessage) => {
    if (!tracker.enabled || msg.type() !== 'error') return;
    tracker.errors.push(`${tracker.context} console.error: ${msg.text()}`);
  });
  page.on('pageerror', (err: Error) => {
    if (!tracker.enabled) return;
    tracker.errors.push(`${tracker.context} pageerror: ${err.message}`);
  });
  page.on('response', (res: Response) => {
    if (!tracker.enabled || res.status() < 400) return;
    tracker.errors.push(`${tracker.context} http ${res.status()}: ${res.url()}`);
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await signInNewUser(page, newEmail('layout-invariants'));
  const slug = await createOrg(page, 'Cong ty Layout Sweep');

  // Mock AI meter enabled (matching engage-fold.spec.ts) so the compact Vy dock gutter
  // (md:pb-16 xl:pb-0) actually activates at 1180x800 in standard E2E CI without an AI endpoint.
  await page.route('**/api/rpc/ai/meter', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        json: {
          aiOn: true,
          state: 'ok',
          percent: 12,
          scope: 'org',
          resetAt: '2027-01-01T00:00:00.000Z',
        },
      }),
    });
  });

  const violations: string[] = [];
  tracker.enabled = true;

  for (const theme of THEMES) {
    await test.step(`theme: ${theme}`, async () => {
      await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);

      for (const route of CORE_ROUTES) {
        const targetPath = `/${slug}/${route.path}`;
        const initialViewport = VIEWPORTS[0]!;
        tracker.context = `[${theme} ${route.key} ${initialViewport.name}]`;

        await page.setViewportSize({ width: initialViewport.width, height: initialViewport.height });
        await page.goto(targetPath);
        await page.waitForLoadState('networkidle');
        const actualPath = new URL(page.url()).pathname;
        const normalizePath = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, '') : p);
        if (normalizePath(actualPath) !== normalizePath(targetPath)) {
          violations.push(
            `[${theme} ${route.key}] unexpected redirect: expected ${targetPath}, landed on ${actualPath}`,
          );
        }
        if (theme === 'dark') {
          await expect(page.locator('html')).toHaveClass(/\bdark\b/);
        } else {
          await expect(page.locator('html')).not.toHaveClass(/\bdark\b/);
        }
        await expect(page.locator('main#main-content')).toBeVisible();
        await expect(page.getByTestId('route-pending-bar')).toHaveCount(0);

        for (let vpIndex = 0; vpIndex < VIEWPORTS.length; vpIndex += 1) {
          const viewport = VIEWPORTS[vpIndex]!;
          const ctx = `[${theme} ${route.key} ${viewport.name}]`;
          tracker.context = ctx;

          if (vpIndex > 0) {
            await page.setViewportSize({ width: viewport.width, height: viewport.height });
          }
          await expect
            .poll(() => page.evaluate(() => window.innerWidth), { timeout: 5_000 })
            .toBe(viewport.width);
          const expectedHeader = viewport.mobile
            ? page.getByTestId('phone-header')
            : page.getByTestId('global-top-bar');
          await expect(expectedHeader).toBeVisible();
          await waitForLayoutSettle(page);

          // Ensure the 1180px compact Vy dock gutter (md:pb-16 xl:pb-0) cannot silently go vacuous.
          if (route.key === 'crm-inbox' && viewport.name === 'laptop-1180') {
            await expect(page.locator('main#main-content')).toHaveAttribute(
              'data-vy-dock-compact',
              'true',
            );
          }

          const scrollResult = await checkScrollAndOverflowInvariants(page);
          for (const issue of scrollResult.violations) {
            violations.push(`${ctx} ${issue}`);
          }

          const headerResult = await checkHeaderInvariants(page, viewport.mobile);
          for (const issue of headerResult.violations) {
            violations.push(`${ctx} ${issue}`);
          }
        }
      }
    });
  }

  for (const err of tracker.errors) {
    violations.push(err);
  }

  expect(violations, violations.join('\n')).toEqual([]);
});
