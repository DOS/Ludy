// The Content-Security-Policy the kernel sends with the SPA: scripts and styles from its own origin only, connections
// to the auth and storage origins it is given, and Trusted Types enforced (#681), so a DOM sink reached with a string
// throws; the one policy allowed is the service worker's (#1238).
import { describe, expect, it } from 'vitest';
import { contentSecurityPolicy } from '../src/http.ts';

const directives = (csp: string) => new Map(csp.split(';').map((d) => d.trim().split(/\s+/)).map(([name, ...values]) => [name, values.join(' ')]));

describe('the SPA Content-Security-Policy', () => {
  it('enforces Trusted Types for scripts and allows only the service worker policy, once', () => {
    const header = contentSecurityPolicy('/auth/v1', null);
    const csp = directives(header);
    expect(csp.get('require-trusted-types-for')).toBe("'script'");
    // One named policy (#1238): no 'none', no 'allow-duplicates', no default policy, no wildcard.
    expect(csp.get('trusted-types')).toBe('ludy-sw');
    expect(header).toBe(
      "default-src 'self'; script-src 'self' https://www.googletagmanager.com; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' https://www.googletagmanager.com https://analytics.google.com https://google.com http://localhost; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types ludy-sw",
    );
  });

  it('keeps scripts and styles to its own origin, and adds the auth and storage origins to connect-src only', () => {
    const csp = directives(contentSecurityPolicy('https://auth.example.test/auth/v1', 'https://files.example.test'));
    expect(csp.get('script-src')).toBe("'self' https://www.googletagmanager.com");
    expect(csp.get('style-src')).toBe("'self'");
    expect(csp.get('object-src')).toBe("'none'");
    expect(csp.get('base-uri')).toBe("'none'");
    expect(csp.get('frame-ancestors')).toBe("'none'");
    expect(csp.get('connect-src')).toBe("'self' https://www.googletagmanager.com https://analytics.google.com https://google.com https://auth.example.test https://files.example.test");
    expect(directives(contentSecurityPolicy('/auth/v1', null)).get('connect-src')).toBe("'self' https://www.googletagmanager.com https://analytics.google.com https://google.com http://localhost");
  });

  it('lets the app play its own blob audio and, apart from the API, the API origin for the video by ticket (#2703)', () => {
    expect(directives(contentSecurityPolicy('/auth/v1', null)).get('media-src')).toBe("'self' blob:");
    expect(directives(contentSecurityPolicy('/auth/v1', null, false, 'https://api.example.test')).get('media-src')).toBe("'self' blob: https://api.example.test");
  });
});
