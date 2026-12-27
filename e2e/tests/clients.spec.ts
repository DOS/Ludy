// Multi-org landing and retirement of legacy /clients dashboard (#11001): a user with two companies landing on / or
// visiting /clients goes straight to their first org's Vy workspace and switches to their second org via the top-right
// org switcher dropdown, with no /clients accounting-firm table and no trapped back-button loop.
import { expect, test } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

test('a multi-org user landing on / or /clients goes straight to their org and switches via the org dropdown', async ({ page }) => {
  await page.goto('/');
  await signInNewUser(page, newEmail('clients'));
  const first = await createOrg(page, 'Công ty An Bình');

  const second = await test.step('create a second organization', async () => {
    await page.goto('/onboarding');
    return createOrg(page, 'Công ty Bình Minh');
  });

  await test.step('landing on / goes straight to the first organization Vy workspace without /clients', async () => {
    await page.goto('/');
    await expect(page).toHaveURL(new RegExp(`/${first}/vy$`));
    await expect(page.getByRole('heading', { name: 'Tổng quan các doanh nghiệp' })).toHaveCount(0);
  });

  await test.step('visiting legacy /clients redirects cleanly to the first organization without trapping the user', async () => {
    await page.goto(`/${second}/vy`);
    await expect(page).toHaveURL(new RegExp(`/${second}/vy$`));
    await page.goto('/clients');
    await expect(page).toHaveURL(new RegExp(`/${first}/vy$`));
    // Replacing the redirect hop keeps Back cleanly on the previous screen rather than bouncing through /clients.
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/${second}/vy$`));
  });

  await test.step('the account popover switches to the other org directly with no All companies link', async () => {
    const appRail = page.getByRole('navigation', { name: 'Ứng dụng' });
    await appRail.getByRole('button', { name: /^Tài khoản:/ }).click();
    await expect(appRail.getByRole('link', { name: 'Tất cả doanh nghiệp' })).toHaveCount(0);
    await appRail.getByRole('button', { name: /^Tổ chức:/ }).click();
    await page.getByRole('menuitemradio', { name: 'Công ty An Bình' }).click();
    await expect(page).toHaveURL(new RegExp(`/${first}/vy$`));
  });

  await test.step('at 360px visiting /clients redirects cleanly with no horizontal overflow', async () => {
    await page.setViewportSize({ width: 360, height: 780 });
    await page.goto('/clients');
    await expect(page).toHaveURL(new RegExp(`/${first}/vy$`));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  });
});
