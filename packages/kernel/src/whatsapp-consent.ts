// SPDX-License-Identifier: AGPL-3.0-only
// Shared proven-consent resolver for WhatsApp Business outbound template notices (#9795):
// - Mirrors the fail-closed PDPL consent model of Zalo ZNS (#8178, #8197):
//   never treat an unproven typed phone or an erased party (erased_at IS NOT NULL) as consented.
// - Proven consent requires a valid normalized phone number on a live (non-erased) canonical party
//   AND an explicit non-revoked consent row in ludy_crm.party_whatsapp_consent whose org-keyed
//   phone_hash matches the party's current normalized phone (consent_source IN ('manual', 'whatsapp_opt_in')).
// - Explicit revocation (revoked_at IS NOT NULL) always takes precedence (fail closed).
import type { Transaction } from 'kysely';
import type { Database } from '@ludy/db';
import { normalizeWhatsAppPhone, type WhatsAppNoticeConsent } from '@ludy/kernel-contract';
import { mailAddressHashes } from './mail.ts';

export interface PartyWhatsAppConsentInput {
  id: string;
  phone: string | null;
  erased_at: Date | string | null;
}

export interface ResolvedPartyWhatsAppConsent extends WhatsAppNoticeConsent {
  consentSource: 'manual' | 'whatsapp_opt_in' | null;
  normalizedPhone: string | null;
  phoneHash: string | null;
}

export function whatsappPhoneHashInput(orgId: string, normalizedPhone: string): string {
  return `wa_tpl:${orgId}:${normalizedPhone}`;
}

export async function resolvePartyWhatsAppConsents(
  ctx: { trx: Transaction<Database>; orgId: string },
  parties: readonly PartyWhatsAppConsentInput[],
): Promise<Map<string, ResolvedPartyWhatsAppConsent>> {
  const result = new Map<string, ResolvedPartyWhatsAppConsent>();
  const eligible: Array<{ id: string; normalized: string; hashKey: string }> = [];

  for (const party of parties) {
    if (party.erased_at !== null) {
      result.set(party.id, {
        proven: false,
        revoked: false,
        validPhone: false,
        phoneLast3: null,
        consentSource: null,
        normalizedPhone: null,
        phoneHash: null,
      });
      continue;
    }
    const normalized = normalizeWhatsAppPhone(party.phone);
    if (!normalized) {
      result.set(party.id, {
        proven: false,
        revoked: false,
        validPhone: false,
        phoneLast3: null,
        consentSource: null,
        normalizedPhone: null,
        phoneHash: null,
      });
      continue;
    }
    eligible.push({ id: party.id, normalized, hashKey: whatsappPhoneHashInput(ctx.orgId, normalized) });
  }

  if (eligible.length === 0) return result;

  const partyIds = [...new Set(eligible.map((e) => e.id))];
  const hashes = await mailAddressHashes(ctx, eligible.map((e) => e.hashKey));
  const consentRows = await ctx.trx
    .selectFrom('ludy_crm.party_whatsapp_consent')
    .select(['party_id', 'phone_hash', 'consent_source', 'revoked_at'])
    .where('org_id', '=', ctx.orgId)
    .where('party_id', 'in', partyIds)
    .execute();

  const consentByParty = new Map(consentRows.map((r) => [r.party_id, r]));

  for (const item of eligible) {
    const phoneHash = hashes.get(item.hashKey) ?? null;
    const phoneLast3 = item.normalized.slice(-3);
    const consent = consentByParty.get(item.id);

    if (consent?.revoked_at !== null && consent?.revoked_at !== undefined) {
      result.set(item.id, {
        proven: false,
        revoked: true,
        validPhone: true,
        phoneLast3,
        consentSource: null,
        normalizedPhone: item.normalized,
        phoneHash,
      });
      continue;
    }

    if (
      consent &&
      phoneHash !== null &&
      consent.phone_hash === phoneHash &&
      (consent.consent_source === 'manual' || consent.consent_source === 'whatsapp_opt_in')
    ) {
      result.set(item.id, {
        proven: true,
        revoked: false,
        validPhone: true,
        phoneLast3,
        consentSource: consent.consent_source,
        normalizedPhone: item.normalized,
        phoneHash,
      });
      continue;
    }

    result.set(item.id, {
      proven: false,
      revoked: false,
      validPhone: true,
      phoneLast3,
      consentSource: null,
      normalizedPhone: item.normalized,
      phoneHash,
    });
  }

  return result;
}
