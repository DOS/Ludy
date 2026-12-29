// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for opt-in sealed GDT portal password vault helpers and PortalSync credential methods (Wave 36-2, #13684).
import { describe, expect, it, vi } from 'vitest';
import { CredentialVault, DomainError, generateVaultKey, parseVaultKey } from '@ludy/kernel-runtime';
import {
  GDT_PORTAL_CREDENTIAL_PROVIDER,
  openGdtPortalPassword,
  sealGdtPortalPassword,
} from '../src/credentials.ts';
import { createPortalSync } from '../src/portal-sync.ts';
import type { TaxPortalClient } from '../src/tax-portal.ts';

function makeVault() {
  return new CredentialVault([parseVaultKey(generateVaultKey())]);
}

describe('GDT portal credential vault helpers (Wave 36-2, #13684)', () => {
  const orgA = '0190a000-0000-7000-8000-00000000000a';
  const orgB = '0190a000-0000-7000-8000-00000000000b';
  const entityA1 = '0190a000-0000-7000-8000-0000000000e1';
  const entityA2 = '0190a000-0000-7000-8000-0000000000e2';
  const secret = 'Gdt#Secret2026!';

  it('round-trips a sealed password with org + legal_entity binding', () => {
    const vault = makeVault();
    const sealed = sealGdtPortalPassword(vault, orgA, entityA1, secret);
    expect(sealed.envelope.toString('utf8')).not.toContain(secret);
    expect(openGdtPortalPassword(vault, sealed, orgA, entityA1)).toBe(secret);
  });

  it('rejects opening with another org, another legal entity, or another vault key without leaking plaintext', () => {
    const vault = makeVault();
    const otherVault = makeVault();
    const sealed = sealGdtPortalPassword(vault, orgA, entityA1, secret);

    for (const attempt of [
      () => openGdtPortalPassword(vault, sealed, orgB, entityA1),
      () => openGdtPortalPassword(vault, sealed, orgA, entityA2),
      () => openGdtPortalPassword(otherVault, sealed, orgA, entityA1),
    ]) {
      let caught: unknown;
      try {
        attempt();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe('PORTAL_CREDENTIAL_INVALID');
      expect((caught as Error).message).not.toContain(secret);
    }
  });

  it('rejects empty, oversized, or control-character passwords', () => {
    const vault = makeVault();
    expect(() => sealGdtPortalPassword(vault, orgA, entityA1, '')).toThrow(DomainError);
    expect(() => sealGdtPortalPassword(vault, orgA, entityA1, 'abc\n123')).toThrow(DomainError);
    expect(() => sealGdtPortalPassword(vault, orgA, entityA1, 'x'.repeat(129))).toThrow(DomainError);
  });

  it('rejects tampered envelopes cleanly', () => {
    const vault = makeVault();
    const sealed = sealGdtPortalPassword(vault, orgA, entityA1, secret);
    const tampered = Buffer.from(sealed.envelope);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
    expect(() => openGdtPortalPassword(vault, { keyId: sealed.keyId, envelope: tampered }, orgA, entityA1)).toThrow(
      DomainError,
    );
  });

  it('never exposes plaintext password or envelope through PortalSync save/status/clear', async () => {
    const vault = makeVault();
    const capturedCommands: Array<{ name: string; input: Record<string, unknown> }> = [];
    let activeConnectionId: string | null = null;

    const runtime = {
      query: vi.fn(async (name: string, input: Record<string, unknown>) => {
        if (name === 'finance.portal_sync.credential_target') {
          return { legalEntityId: String(input.legalEntityId ?? entityA1), connectionId: activeConnectionId };
        }
        if (name === 'finance.portal_sync.credential_status') {
          return {
            configured: activeConnectionId !== null,
            legalEntityId: String(input.legalEntityId ?? entityA1),
            updatedAt: activeConnectionId ? '2026-11-30T10:00:00.000Z' : null,
            ownerLeft: false,
            captchaAlwaysRequired: true,
          };
        }
        throw new Error(`unexpected query: ${name}`);
      }),
      execute: vi.fn(async (name: string, input: Record<string, unknown>) => {
        capturedCommands.push({ name, input });
        if (name === 'kernel.channel.connect') {
          expect(input.provider).toBe(GDT_PORTAL_CREDENTIAL_PROVIDER);
          expect(input.externalAccountId).toBe(entityA1);
          const cred = input.credential as { keyId: string; envelope: string };
          expect(cred.envelope).not.toContain(secret);
          const reopened = openGdtPortalPassword(
            vault,
            { keyId: cred.keyId, envelope: Buffer.from(cred.envelope, 'base64') },
            orgA,
            entityA1,
          );
          expect(reopened).toBe(secret);
          activeConnectionId = '0190a000-0000-7000-8000-0000000000c1';
          return { connectionId: activeConnectionId, reconnected: false };
        }
        if (name === 'kernel.channel.disconnect') {
          activeConnectionId = null;
          return { connectionId: input.connectionId, status: 'revoked' };
        }
        throw new Error(`unexpected command: ${name}`);
      }),
    };

    const sync = createPortalSync({
      runtime: runtime as never,
      store: {} as never,
      broker: vault,
      client: {} as TaxPortalClient,
    });
    const actor = { type: 'user' as const, userId: '0190a000-0000-7000-8000-0000000000u1', aal: 'aal1' as const };

    const saved = await sync.saveCredential(orgA, actor, { legalEntityId: entityA1, password: secret, consent: true });
    expect(saved.configured).toBe(true);
    expect(saved.captchaAlwaysRequired).toBe(true);
    expect(JSON.stringify(saved)).not.toContain(secret);
    expect(JSON.stringify(saved)).not.toContain('envelope');
    expect(JSON.stringify(saved)).not.toContain('keyId');

    const status = await sync.credentialStatus(orgA, actor, { legalEntityId: entityA1 });
    expect(status.configured).toBe(true);
    expect(JSON.stringify(status)).not.toContain(secret);

    const cleared = await sync.clearCredential(orgA, actor, { legalEntityId: entityA1 });
    expect(cleared.configured).toBe(false);
    expect(cleared.cleared).toBe(true);
    expect(capturedCommands.map((c) => c.name)).toEqual(['kernel.channel.connect', 'kernel.channel.disconnect']);
  });
});
