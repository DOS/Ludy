// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 66c stateless 1-click Test-Before-Save integration probes (Refs #7990).
import { describe, expect, it, vi } from 'vitest';
import { SepayError } from '@ludy/bank-feed';
import { AmisError } from '@ludy/misa-amis';
import { EgressError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import { probeAmisTransport, runIntegrationProbe } from '../src/integration-probe.ts';

const OWNER_ACTOR: Actor = { type: 'user', userId: '00000000-0000-7000-8000-000000000001' };
const ORG_ID = '00000000-0000-7000-8000-000000000010';

function makeFakeRuntime(entityTaxCode: string | null = '0312345678') {
  const executed: Array<{ command: string; input: unknown }> = [];
  const runtime = {
    query: vi.fn(async (name: string) => {
      if (name === 'finance.legal_entities.list') {
        return [{ id: '00000000-0000-7000-8000-000000000020', taxCode: entityTaxCode, isDefault: true }];
      }
      return [];
    }),
    execute: vi.fn(async (command: string, input: unknown) => {
      executed.push({ command, input });
      return { recorded: true };
    }),
  } as unknown as Runtime;
  return { runtime, executed };
}

describe('stateless Test-Before-Save integration probes (Wave 66c)', () => {
  it('supports deterministic offline einvoice_sandbox and bank_sandbox with zero persisted credentials', async () => {
    const { runtime, executed } = makeFakeRuntime();
    const einv = await runIntegrationProbe({ runtime }, OWNER_ACTOR, ORG_ID, {
      family: 'einvoice',
      provider: 'einvoice_sandbox',
      fields: {},
    });
    expect(einv).toEqual({ status: 'OK', summary: { templatesCount: 1 } });

    const bank = await runIntegrationProbe({ runtime }, OWNER_ACTOR, ORG_ID, {
      family: 'bank_feed',
      provider: 'bank_sandbox',
    });
    expect(bank.status).toBe('OK');
    expect(bank.summary?.accountsCount).toBeGreaterThan(0);

    expect(executed).toEqual([
      {
        command: 'finance.integration_probe.record',
        input: { providerFamily: 'einvoice', provider: 'einvoice_sandbox', outcome: 'OK' },
      },
      {
        command: 'finance.integration_probe.record',
        input: { providerFamily: 'bank_feed', provider: 'bank_sandbox', outcome: 'OK' },
      },
    ]);
  });

  it('detects TAX_CODE_MISMATCH and never logs credentials in audit command', async () => {
    const { runtime, executed } = makeFakeRuntime('0312345678');
    const result = await runIntegrationProbe(
      {
        runtime,
        einvoiceProviders: {
          misa: {
            id: 'misa',
            hosts: ['api.meinvoice.vn'],
            connectFields: ['username', 'password'],
            capabilities: { signing: 'provider_hsm' },
            testConnection: vi.fn(async () => 'works' as const),
            listTemplates: vi.fn(async () => []),
          } as never,
        },
      },
      OWNER_ACTOR,
      ORG_ID,
      {
        family: 'einvoice',
        provider: 'misa',
        sellerTaxCode: '0109998888',
        fields: { username: 'secret-user', password: 'super-secret-password' },
      },
    );
    expect(result).toEqual({ status: 'TAX_CODE_MISMATCH' });
    const serialized = JSON.stringify(executed);
    expect(serialized).not.toContain('super-secret-password');
    expect(serialized).not.toContain('secret-user');
    expect(executed[0]?.input).toEqual({
      providerFamily: 'einvoice',
      provider: 'misa',
      outcome: 'TAX_CODE_MISMATCH',
    });
  });

  it('maps provider errors to closed error taxonomy without echoing secrets', async () => {
    const { runtime, executed } = makeFakeRuntime();
    const bankRes = await runIntegrationProbe(
      {
        runtime,
        bankFeedHosted: {
          bank_sepay: {
            id: 'bank_sepay',
            hosts: ['my.sepay.vn'],
            accounts: vi.fn(async () => {
              throw new SepayError('credentials');
            }),
            pull: vi.fn(),
          },
        },
      },
      OWNER_ACTOR,
      ORG_ID,
      {
        family: 'bank_feed',
        provider: 'bank_sepay',
        apiToken: 'sepay-secret-token-xyz',
      },
    );
    expect(bankRes).toEqual({ status: 'AUTH_FAILED' });

    const amisRes = await runIntegrationProbe(
      {
        runtime,
        misaAmisProbeClient: {
          companyInfo: vi.fn(async () => {
            throw new AmisError('rate_limited');
          }),
          dictionary: vi.fn(),
          saveDictionary: vi.fn(),
          save: vi.fn(),
          remove: vi.fn(),
          callbackResults: vi.fn(),
        },
      },
      OWNER_ACTOR,
      ORG_ID,
      {
        family: 'misa_amis',
        product: 'amis',
        accessCode: 'amis-secret-code-123',
      },
    );
    expect(amisRes).toEqual({ status: 'RATE_LIMITED' });
    expect(JSON.stringify(executed)).not.toContain('sepay-secret-token-xyz');
    expect(JSON.stringify(executed)).not.toContain('amis-secret-code-123');
  });

  it('enforces AMIS_HOSTS allowlist and maps EgressError timeout in probeAmisTransport', async () => {
    const request = vi.fn(async () => {
      throw new EgressError('timeout', 'timed out');
    });
    const transport = probeAmisTransport({ request: request as never });

    await expect(
      transport({ method: 'POST', url: 'https://evil.example/apis/token', headers: {}, body: '{}' }),
    ).rejects.toMatchObject({ kind: 'unreachable' });
    expect(request).not.toHaveBeenCalled();

    await expect(
      transport({ method: 'POST', url: 'https://developer.misa.vn/apis/amiskt/v1/token', headers: {}, body: '{}' }),
    ).rejects.toMatchObject({ kind: 'timeout' });
  });
});
