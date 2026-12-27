// Multi-org Social isolation after retiring /clients (#1261, #11001): a user with two companies lands directly on the
// first org instead of the retired /clients dashboard, sees its pending review post and expired channel on that org's
// Social screens, and switching to the second org keeps Social posts isolated; at 360px the screen does not scroll sideways.
import { expect, test } from '@playwright/test';
import { exec } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';
import { connectSandboxChannel } from '../lib/social-channels.ts';
import { openApp } from '../lib/app-nav.ts';

test('a multi-org user lands directly on their org and keeps Social review posts isolated per org', async ({ page }) => {
  await page.goto('/');
  await signInNewUser(page, newEmail('clients-social'));
  const first = await createOrg(page, 'Công ty An Bình');

  await test.step('the first company has a post waiting for review on its sandbox channel', async () => {
    await openApp(page, 'Marketing');
    await page.getByRole('navigation', { name: 'Menu chính' }).getByRole('link', { name: 'Bài đăng', exact: true }).click();
    await page.getByRole('link', { name: 'Kết nối kênh' }).first().click();
    await connectSandboxChannel(page, 'Fanpage An Bình');
    await page.getByRole('link', { name: 'Về Bài đăng' }).click();
    await page.getByRole('link', { name: 'Soạn bài' }).first().click();
    await page.getByLabel('Nội dung chung').fill('Khuyến mãi cuối tuần của An Bình');
    await page.getByRole('button', { name: 'Lưu và gửi duyệt' }).click();
    await expect(page).toHaveURL(/\/social\/[0-9a-f-]{36}$/);
    await expect(page.getByText('Chờ duyệt', { exact: true })).toBeVisible();
  });

  const second = await test.step('a second company', async () => {
    await page.goto('/onboarding');
    return createOrg(page, 'Công ty Bình Minh');
  });

  await test.step('visiting / or /clients lands directly on the first org and its Social review queue keeps the post', async () => {
    await page.goto('/');
    await expect(page).toHaveURL(new RegExp(`/${first}/vy$`));
    await page.goto('/clients');
    await expect(page).toHaveURL(new RegExp(`/${first}/vy$`));

    await page.goto(`/${first}/social?tab=review`);
    await expect(page.getByText('Khuyến mãi cuối tuần của An Bình').first()).toBeVisible();
  });

  await test.step('switching to the second company via the org switcher keeps Social review posts isolated', async () => {
    const appRail = page.getByRole('navigation', { name: 'Ứng dụng' });
    await appRail.getByRole('button', { name: /^Tài khoản:/ }).click();
    await appRail.getByRole('button', { name: /^Tổ chức:/ }).click();
    await page.getByRole('menuitemradio', { name: 'Công ty Bình Minh' }).click();
    await expect(page).toHaveURL(new RegExp(`/${second}/vy$`));

    await page.goto(`/${second}/social?tab=review`);
    await expect(page.getByText('Khuyến mãi cuối tuần của An Bình')).toHaveCount(0);
  });

  await test.step('an expired channel stays visible on the first org channels page with no horizontal overflow at 360px', async () => {
    exec(`UPDATE ludy_kernel.channel_connection SET status = 'expired' WHERE org_id = (SELECT org_id FROM ludy_kernel.tenant WHERE slug = :'slug')`, { slug: first });
    await page.setViewportSize({ width: 360, height: 780 });
    await page.goto(`/${first}/social/channels`);
    await expect(page.getByTestId('connected-channels-list').getByText('Fanpage An Bình', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  });
});
