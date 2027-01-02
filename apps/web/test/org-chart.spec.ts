// SPDX-License-Identifier: AGPL-3.0-only
// Real-browser verification for OrgChart right-panel height stability (zero layout jump) and auto-cycling flow (#13228).
import { expect, test, type Page } from '@playwright/test';

const BASE_URL = process.env.WEB_BASE_URL ?? 'http://localhost:3000';
const POSITIONS = ['acc', 'lan', 'tasks', 'social', 'minh', 'tuan'] as const;

const chooseLanguage = (page: Page, lang: 'vi' | 'en') =>
  page.context().addCookies([{ name: 'ludy-lang', value: lang, url: BASE_URL }]);

for (const lang of ['vi', 'en'] as const) {
  for (const viewport of [
    { name: '1440px', width: 1440, height: 900 },
    { name: '375px', width: 375, height: 812 },
  ] as const) {
    test(`OrgChart keeps exact right-panel and card height across all 6 positions in ${lang} at ${viewport.name}`, async ({ page }) => {
      await chooseLanguage(page, lang);
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto('/');
      await page.waitForLoadState('networkidle');

      const chart = page.locator('[data-org-chart]');
      const detail = chart.locator('[data-org-detail]');
      await expect(chart).toBeVisible();

      const baseChartBox = await chart.boundingBox();
      const baseDetailBox = await detail.boundingBox();
      expect(baseChartBox).not.toBeNull();
      expect(baseDetailBox).not.toBeNull();

      for (const id of POSITIONS) {
        const button = chart.locator(`[data-org-node-id="${id}"]`);
        await button.click();
        await expect(button).toHaveAttribute('aria-pressed', 'true');
        await expect(chart.locator(`[data-org-panel="${id}"]`)).toHaveAttribute('data-active', 'true');

        const nextChartBox = await chart.boundingBox();
        const nextDetailBox = await detail.boundingBox();
        expect(Math.abs((nextChartBox?.height ?? 0) - (baseChartBox?.height ?? 0)), `${lang} ${viewport.name} card height on ${id}`).toBeLessThanOrEqual(0.5);
        expect(Math.abs((nextDetailBox?.height ?? 0) - (baseDetailBox?.height ?? 0)), `${lang} ${viewport.name} detail height on ${id}`).toBeLessThanOrEqual(0.5);
      }
    });
  }
}

test('OrgChart auto-cycles flow when motion is allowed and pauses on hover or click', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    reducedMotion: 'no-preference',
  });
  await context.addCookies([{ name: 'ludy-lang', value: 'vi', url: BASE_URL }]);
  const page = await context.newPage();
  // Move pointer away from the chart before load so hover never pauses the automatic cycle.
  await page.mouse.move(10, 10);
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  const chart = page.locator('[data-org-chart]');
  const detail = chart.locator('[data-org-detail]');
  await expect(chart).toBeVisible();
  await expect(chart).toHaveAttribute('data-org-active', 'acc');
  await expect(detail).toHaveAttribute('aria-live', 'off');

  const initialHeight = (await detail.boundingBox())?.height ?? 0;

  await expect(chart).toHaveAttribute('data-org-active', 'lan', { timeout: 8000 });
  await expect(chart.locator('[data-org-node-id="lan"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(chart.locator('[data-org-flow-dot="top-left"]')).toBeVisible();
  expect(Math.abs(((await detail.boundingBox())?.height ?? 0) - initialHeight)).toBeLessThanOrEqual(0.5);

  // Hovering over the chart pauses auto-cycling until the pointer leaves.
  await chart.hover();
  await page.waitForTimeout(4500);
  await expect(chart).toHaveAttribute('data-org-active', 'lan');

  // Clicking a position pins it and switches aria-live to polite.
  await chart.locator('[data-org-node-id="minh"]').click();
  await expect(chart).toHaveAttribute('data-org-active', 'minh');
  await expect(detail).toHaveAttribute('aria-live', 'polite');
  await page.mouse.move(10, 10);
  await page.waitForTimeout(4600);
  await expect(chart).toHaveAttribute('data-org-active', 'minh');

  await context.close();
});

test('OrgChart disables auto-cycling under prefers-reduced-motion: reduce while keeping manual selection', async ({ page }) => {
  // Default a11y project runs with reducedMotion: 'reduce'.
  await chooseLanguage(page, 'en');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.waitForLoadState('networkidle');

  const chart = page.locator('[data-org-chart]');
  await expect(chart).toHaveAttribute('data-org-active', 'acc');
  await page.mouse.move(10, 10);
  await page.waitForTimeout(4500);
  await expect(chart).toHaveAttribute('data-org-active', 'acc');

  await chart.locator('[data-org-node-id="social"]').click();
  await expect(chart).toHaveAttribute('data-org-active', 'social');
  await expect(chart.locator('[data-org-panel="social"]')).toHaveAttribute('data-active', 'true');
});

for (const lang of ['en', 'vi'] as const) {
  for (const viewport of [
    { name: '375px', width: 375, height: 812 },
    { name: '360px', width: 360, height: 780 },
  ] as const) {
    test(`OrgChart badge words stay intact without mid-word breaks or overflow in ${lang} at ${viewport.name} (#13938)`, async ({ page }) => {
      await chooseLanguage(page, lang);
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await page.evaluate(() => document.fonts.ready);

      const expectedChips: Record<'lan' | 'minh', string> =
        lang === 'en'
          ? { lan: 'Approved inv. 1284', minh: '1 post to approve' }
          : { lan: 'Đã duyệt HĐ 1284', minh: '1 bài chờ duyệt' };

      const result = await page.evaluate((chips) => {
        const pageOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
        const details: Array<{ id: string; word: string; lines: number; wordRight: number; chipRight: number; cardRight: number }> = [];
        for (const [id, label] of Object.entries(chips)) {
          const card = document.querySelector(`[data-org-node-id="${id}"]`) as HTMLElement | null;
          if (!card) {
            details.push({ id, word: label, lines: -1, wordRight: 0, chipRight: -1, cardRight: 0 });
            continue;
          }
          const cardRight = card.getBoundingClientRect().right;
          const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
          let found: Text | null = null;
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (node.textContent?.trim() === label) {
              found = node as Text;
              break;
            }
          }
          if (!found) {
            details.push({ id, word: label, lines: -2, wordRight: 0, chipRight: -1, cardRight });
            continue;
          }
          const chip = found.parentElement?.closest('span.rounded-full') as HTMLElement | null;
          if (!chip) {
            details.push({ id, word: label, lines: -3, wordRight: 0, chipRight: -1, cardRight });
            continue;
          }
          const chipRight = chip.getBoundingClientRect().right;
          const raw = found.textContent ?? '';
          const wordMatches = raw.matchAll(/\S+/g);
          const range = document.createRange();
          for (const match of wordMatches) {
            const start = match.index ?? 0;
            const end = start + match[0].length;
            range.setStart(found, start);
            range.setEnd(found, end);
            const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
            const lineTops = new Set(rects.map((r) => Math.round(r.top)));
            const wordRight = rects.reduce((max, r) => Math.max(max, r.right), 0);
            details.push({ id, word: match[0], lines: lineTops.size, wordRight, chipRight, cardRight });
          }
        }
        return { pageOverflow, details };
      }, expectedChips);

      expect(result.pageOverflow, `${lang} ${viewport.name} horizontal overflow`).toBeLessThanOrEqual(0);
      expect(result.details.length, `${lang} ${viewport.name} inspected words`).toBeGreaterThan(0);
      for (const item of result.details) {
        expect(item.chipRight, `${lang} ${viewport.name} ${item.id} chip element found`).toBeGreaterThan(0);
        expect(item.lines, `${lang} ${viewport.name} ${item.id} word "${item.word}" stays on one line`).toBe(1);
        expect(item.wordRight, `${lang} ${viewport.name} ${item.id} word "${item.word}" fits inside chip`).toBeLessThanOrEqual(item.chipRight + 0.5);
        expect(item.chipRight, `${lang} ${viewport.name} ${item.id} chip fits inside card`).toBeLessThanOrEqual(item.cardRight + 0.5);
      }
    });
  }
}
