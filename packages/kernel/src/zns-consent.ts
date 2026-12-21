// SPDX-License-Identifier: AGPL-3.0-only
// Shared proven-consent resolver for Zalo ZNS order notices (#8178, #8197):
// - Enforces the exact #8197 rule: never treat an unproven typed phone as consented.
// - Proven consent requires a valid Vietnamese mobile number (84xxxxxxxxx) on a live (non-erased) canonical party
//   AND EITHER:
//     (a) explicit member confirmation recorded in ludy_crm.party_zns_consent matching the current phone_hash
//         (with revoked_at IS NULL), OR
//     (b) a verified phone contact_point matching the party's current normalized phone on that live canonical party
//         linked to a live zalo_oa conversation_identity (#8183), with no revocation in ludy_crm.party_zns_consent.
// - Explicit revocation in ludy_crm.party_zns_consent always takes precedence (fail closed).
import { sql } from 'kysely';
import type { Transaction } from 'kysely';
import type { Database } from '@ludy/db';
import { normalizeVietnamZnsPhone, type ZnsNoticeConsent } from '@ludy/kernel-contract';
import { mailAddressHashes } from './mail.ts';

export interface PartyZnsConsentInput {
  id: string;
  phone: string | null;
  erased_at: Date | string | null;
}

export interface ResolvedPartyZnsConsent extends ZnsNoticeConsent {
  revoked: boolean;
  consentSource: 'manual' | 'zalo_share_info' | null;
  normalizedPhone: string | null;
  phoneHash: string | null;
}

function znsPhoneCandidates(normalizedPhone: string): [string, string, string] {
  return [normalizedPhone, `0${normalizedPhone.slice(2)}`, `+${normalizedPhone}`];
}

export function znsPhoneHashInput(orgId: string, normalizedPhone: string): string {
  return `zns:${orgId}:${normalizedPhone}`;
}

export async function resolvePartyZnsConsents(
  ctx: { trx: Transaction<Database>; orgId: string },
  parties: readonly PartyZnsConsentInput[],
): Promise<Map<string, ResolvedPartyZnsConsent>> {
  const result = new Map<string, ResolvedPartyZnsConsent>();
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
    const normalized = normalizeVietnamZnsPhone(party.phone);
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
    eligible.push({ id: party.id, normalized, hashKey: znsPhoneHashInput(ctx.orgId, normalized) });
  }

  if (eligible.length === 0) return result;

  const partyIds = [...new Set(eligible.map((e) => e.id))];
  const candidates = [...new Set(eligible.flatMap((e) => znsPhoneCandidates(e.normalized)))];

  const hashes = await mailAddressHashes(ctx, eligible.map((e) => e.hashKey));
  const consentRows = await ctx.trx
    .selectFrom('ludy_crm.party_zns_consent')
    .select(['party_id', 'phone_hash', 'consent_source', 'revoked_at'])
    .where('org_id', '=', ctx.orgId)
    .where('party_id', 'in', partyIds)
    .execute();
  const zaloVerifiedRows = await sql<{ party_id: string; value_norm: string }>`
      SELECT DISTINCT cp.party_id, cp.value_norm
      FROM ludy_kernel.contact_point cp
      INNER JOIN ludy_kernel.party p
        ON p.org_id = cp.org_id
       AND p.id = cp.party_id
       AND p.duplicate_of IS NULL
       AND p.erased_at IS NULL
      WHERE cp.org_id = ${ctx.orgId}::uuid
        AND cp.party_id = ANY(${partyIds}::uuid[])
        AND cp.kind = 'phone'
        AND cp.verified_at IS NOT NULL
        AND cp.erased_at IS NULL
        AND cp.value_norm = ANY(${candidates}::text[])
        AND EXISTS (
          SELECT 1
          FROM ludy_kernel.conversation_identity ci
          WHERE ci.org_id = p.org_id
            AND ci.party_id = p.id
            AND ci.provider = 'zalo_oa'
            AND ci.erased_at IS NULL
        )`.execute(ctx.trx);

  const consentByParty = new Map(consentRows.map((r) => [r.party_id, r]));
  const zaloPhonesByParty = new Map<string, Set<string>>();
  for (const row of zaloVerifiedRows.rows) {
    const norm = normalizeVietnamZnsPhone(row.value_norm);
    if (!norm) continue;
    let set = zaloPhonesByParty.get(row.party_id);
    if (!set) {
      set = new Set();
      zaloPhonesByParty.set(row.party_id, set);
    }
    set.add(norm);
  }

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
      (consent.consent_source === 'manual' || consent.consent_source === 'zalo_share_info')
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

    if (zaloPhonesByParty.get(item.id)?.has(item.normalized)) {
      result.set(item.id, {
        proven: true,
        revoked: false,
        validPhone: true,
        phoneLast3,
        consentSource: 'zalo_share_info',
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
