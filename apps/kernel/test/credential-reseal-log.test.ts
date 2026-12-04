// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for unopenableKeysLog wording across active and disabled-module waiting credentials (#6202).
import { describe, expect, it } from 'vitest';
import { unopenableKeysLog } from '../src/credential-reseal.ts';

describe('unopenableKeysLog', () => {
  it('returns nothing when there are no unopenable keys or all counts are zero', () => {
    expect(unopenableKeysLog([])).toEqual([]);
    expect(unopenableKeysLog([{ keyId: 'k1-0000000000000000', active: 0, waiting: 0 }])).toEqual([]);
  });

  it('logs an error line with key ids and counts for active credentials without Social-specific wording', () => {
    const entries = unopenableKeysLog([{ keyId: 'k1-0123456789abcdef', active: 2, waiting: 0 }]);
    expect(entries).toEqual([
      {
        level: 'error',
        line:
          '[credential-reseal] ERROR sealed under a key this worker cannot open: k1-0123456789abcdef (2 active). The key was lost, or CREDENTIAL_KEY_PREVIOUS ' +
          'removed before they were resealed: set that key again as CREDENTIAL_KEY_PREVIOUS on the API and the worker, or reconnect or ' +
          're-save the affected credentials (docs/runbooks/credential-key.md)',
      },
    ]);
    expect(entries[0]?.line).not.toContain('Social');
    expect(entries[0]?.line).not.toContain('team chat');
  });

  it('logs a warning line for credentials waiting on any disabled module without Social-specific wording', () => {
    const entries = unopenableKeysLog([{ keyId: 'k1-fedcba9876543210', active: 0, waiting: 3 }]);
    expect(entries).toEqual([
      {
        level: 'warn',
        line:
          '[credential-reseal] module credentials waiting for disabled modules are sealed under a key this worker cannot open: k1-fedcba9876543210 (3). ' +
          'Set that key again as CREDENTIAL_KEY_PREVIOUS, or re-save or re-create the affected credentials once their modules are on (docs/runbooks/credential-key.md)',
      },
    ]);
    expect(entries[0]?.line).toContain('cannot open');
    expect(entries[0]?.line).not.toContain('Social');
    expect(entries[0]?.line).not.toContain('team chat');
  });

  it('logs both combined active+waiting counts on error and waiting-only keys on warn', () => {
    const entries = unopenableKeysLog([
      { keyId: 'k1-aaaaaaaaaaaaaaaa', active: 3, waiting: 2 },
      { keyId: 'k1-bbbbbbbbbbbbbbbb', active: 0, waiting: 4 },
      { keyId: 'k1-cccccccccccccccc', active: 0, waiting: 0 },
    ]);
    expect(entries).toEqual([
      {
        level: 'error',
        line:
          '[credential-reseal] ERROR sealed under a key this worker cannot open: k1-aaaaaaaaaaaaaaaa (3 active, 2 waiting for disabled modules). The key was lost, or CREDENTIAL_KEY_PREVIOUS ' +
          'removed before they were resealed: set that key again as CREDENTIAL_KEY_PREVIOUS on the API and the worker, or reconnect or ' +
          're-save the affected credentials (docs/runbooks/credential-key.md)',
      },
      {
        level: 'warn',
        line:
          '[credential-reseal] module credentials waiting for disabled modules are sealed under a key this worker cannot open: k1-bbbbbbbbbbbbbbbb (4). ' +
          'Set that key again as CREDENTIAL_KEY_PREVIOUS, or re-save or re-create the affected credentials once their modules are on (docs/runbooks/credential-key.md)',
      },
    ]);
  });
});
