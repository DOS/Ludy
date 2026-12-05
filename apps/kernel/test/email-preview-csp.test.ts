// SPDX-License-Identifier: AGPL-3.0-only
// The CSP of the sandboxed email preview page (#6451 review N7): a draft an AI app wrote loads no remote image (a tracking pixel in it would tell a stranger's server who opened the preview),
// every other preview keeps https images, and in both the page stays sandboxed with no script, no form and no base.
import { describe, expect, it } from 'vitest';
import { emailPreviewCsp } from '../src/email-preview-ticket.ts';

const ancestors = ["'self'", 'https://app.example.test'];

describe('emailPreviewCsp', () => {
  it('lets an AI draft show inline (data:) images only', () => {
    const csp = emailPreviewCsp(ancestors, true);
    expect(csp).toContain('img-src data:;');
    // Only the img-src directive is looked at: a frame ancestor is an https origin.
    expect(csp).not.toMatch(/img-src[^;]*https:/);
  });

  it('keeps https images for any other preview', () => {
    expect(emailPreviewCsp(ancestors, false)).toContain('img-src https: data:;');
  });

  it('stays sandboxed and closed otherwise, with the frame ancestors given', () => {
    for (const block of [true, false]) {
      const csp = emailPreviewCsp(ancestors, block);
      expect(csp.startsWith("sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src ")).toBe(true);
      expect(csp).toContain("base-uri 'none'; form-action 'none'; frame-ancestors 'self' https://app.example.test");
      expect(csp).not.toContain('allow-scripts');
      expect(csp).not.toContain('script-src');
    }
  });
});
