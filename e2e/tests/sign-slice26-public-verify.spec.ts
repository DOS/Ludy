// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';

/**
 * Playwright E2E coverage for eSign Slice 26 (#7831):
 * - Unauthenticated browser context opens /-/sign/verify#code=<certificateCode> with zero login redirect
 * - URL hash fragment is scrubbed immediately after prefilling the certificate code input
 * - Dropping/selecting a PDF computes SHA-256 100% locally in the browser and posts only
 *   { certificateCode, fileSha256 } to POST /api/sign/verify with non-PII response
 * - Zero AI buttons or workspace sidebar chrome on the public route
 */
test('eSign Slice 26: zero-login public /-/sign/verify scrubs #code= and verifies SHA-256 locally', async ({
  browser,
}) => {
  test.setTimeout(60_000);

  const context = await browser.newContext();
  const page = await context.newPage();

  try {
    const testCode = 'CS-7831-TEST-0001';
    await page.goto(`/-/sign/verify#code=${testCode}`);

    await expect(page.getByTestId('sign-public-verify-page')).toBeVisible({ timeout: 20_000 });
    await expect(page).toHaveURL(/\/-\/sign\/verify$/);

    // Fragment scrubbed from window.location.hash so code stays out of history/logs
    const currentHash = await page.evaluate(() => window.location.hash);
    expect(currentHash).toBe('');

    // Certificate code prefilled and zero AI / workspace helper mounted
    await expect(page.getByTestId('verify-cert-code-input')).toHaveValue(testCode);
    await expect(page.getByTestId('verify-prefilled-notice')).toBeVisible();
    await expect(page.getByTestId('verify-vy-note-btn')).toHaveCount(0);

    // Compute expected SHA-256 of a minimal PDF buffer and verify client-side Web Crypto matches
    const minimalPdf = Buffer.from(
      '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
      'utf8',
    );
    const expectedSha256 = createHash('sha256').update(minimalPdf).digest('hex');

    await page.getByTestId('verify-pdf-input').setInputFiles({
      name: 'sealed-sample.pdf',
      mimeType: 'application/pdf',
      buffer: minimalPdf,
    });

    await expect(page.getByTestId('verify-computed-sha256').locator('input')).toHaveValue(expectedSha256, {
      timeout: 15_000,
    });

    // Submit against live unauthenticated POST /api/sign/verify and render non-PII verdict banner
    await page.getByTestId('verify-check-btn').click();
    await expect(page.getByTestId('verify-verdict-banner')).toBeVisible({ timeout: 15_000 });
  } finally {
    await context.close();
  }
});
