// SPDX-License-Identifier: AGPL-3.0-only
// The desktop sidebar on a short window (#516): its footer (sign out, the account menu) and the app switcher's foot
// (Settings) stay in view, and the Social home at phone width (#1043). The sidebar sticks to the top at the window's
// height, so a footer below the fold could never be scrolled to. Each app's menu fits a 1366x768 laptop without
// scrolling, and a deep link opens with its app selected (#1528). The same session walks every screen of every app
// under Trusted Types (#681) and expects no CSP violation; it shares this spec's sign-up because every spec draws on
// one sign-up budget (auth-rate-limits.spec.ts).
import { expect, test } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

test.use({ viewport: { width: 1280, height: 600 } });


// The e-invoice the Inbox specs upload, and its parties (synthetic tax codes, checksum-invalid on purpose, #157).

import { appScreens, phoneWidthProblems } from '../lib/layout-helpers.ts';

// Every sidebar screen at phone width, in both themes (#1517; DESIGN.md §7 and §10): the page never scrolls sideways,
// and axe finds no serious or critical violation of the WCAG 2.2 AA rules. Each screen is opened from a fresh document.
// Its own user, created confirmed without the sign-up form, so it draws nothing from the sign-up budget.
test('every sidebar screen fits 360px with no horizontal scroll and passes an axe scan, in light and dark (#1517)', async ({ page }) => {
  test.setTimeout(300_000);
  await signInNewUser(page, newEmail('layout-a11y'));
  await createOrg(page, 'Công ty Kiểm tra truy cập');
  expect(await phoneWidthProblems(page, await appScreens(page))).toEqual([]);
});

