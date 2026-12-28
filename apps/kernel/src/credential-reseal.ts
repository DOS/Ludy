// Reseals channel credentials after a credential key rotation (#776, ADR-0025). With CREDENTIAL_KEY set to the new key
// and CREDENTIAL_KEY_PREVIOUS to the old one, the worker opens each envelope still sealed with the old key and seals it
// again with the new one, a batch every few minutes, and logs how many are left. Once none is left under the old key,
// CREDENTIAL_KEY_PREVIOUS can go (docs/runbooks/credential-key.md).
//
// Only credentials of active connections whose connecting member may still use them are resealed (the rule of
// credential_get); the others reseal when they are reconnected, and the counts say how many there are. No token is ever logged.
// Outside calendar credentials (#2134, ludy_kernel.calendar_credential) go through the same pass and counts under the
// rule of calendar_credential_get (active connections whose owning member is an active editor, plus disconnecting
// connections awaiting provider revoke).
// Orgs being offboarded are resealed too, as they are counted (#1889): one may return to active before its purge.
//
// The sealed targets of team chat alerts (#863, ludy_social.chat_alert_target) go through the same pass, under the
// same lock, when the Social module is on: those whose saver is still an owner or admin are resealed, the others when
// the chat is saved again, and both are in the counts. With Social left out (ADR-0031: its tables stay) they are
// counted all the same (#1878), apart: they reseal only once Social is on again, so the previous key must stay until
// then, or those targets never open again.
//
// The DKIM private keys of sender domains (E3, #540, ludy_email.dkim_key) and Meetings secrets (media keys,
// #2576, ludy_meetings.media_key; minutes chat channels, #3168, ludy_meetings.chat_channel_target) go through the
// same pass when their module is on, and are counted whatever is installed: with a module left out they wait for it,
// so the previous key must stay until then.
//
// The opposite mistake, the previous key retired too early, is reported too (#1888): each pass names the key ids that
// still seal usable credentials or waiting module credentials but that the broker cannot open, with their counts. The
// worker logs active ones as an error (and waiting-only ones as a warning); nothing stops, since a lost key is a
// runbook path (reconnect or re-save), not an outage.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import { DomainError, unwrapMediaKeyWithSubkey, wrapMediaKeyWithSubkey, type CredentialBroker, type MediaKind, type Runtime, type SystemActor } from '@ludy/kernel-runtime';
import { EXTERNAL_MCP_CREDENTIAL_PROVIDER, SUBJECT_KEY_RESEAL_BATCH, type SealedCalendarCredential, type SealedChannelCredential } from '@ludy/kernel';
import { ADS_CONVERSION_SECRET_PROVIDER, ENRICHMENT_CONNECTOR_BINDING_PROVIDER, HR_CHAT_PROVIDER, MEETING_CHAT_PROVIDER, SOCIAL_LISTENING_BINDING_PROVIDER, calendarBinding, emailProviderSecretBinding, mailHostedDkimBinding, type CalendarProvider, type ChatTarget, type EmailByoProvider, type EmailProviderSecretPurpose, type MailMailboxProvider, type RepMailboxProvider } from '@ludy/kernel-contract';
import { mailCredentialBinding } from '@ludy/mail';
import { EMAIL_DKIM_PROVIDER } from '@ludy/mod-email';
import { CHAT_ALERT_PROVIDER, type SealedChatAlert } from '@ludy/mod-social';
import { caldavUrlHashFromSecret } from './caldav-url-hash.ts';
import { externalMcpCredentialAccountId } from './external-mcp.ts';
import { repMailboxBinding } from './rep-mailbox-adapters.ts';
import type { SubjectKeyResealDeps, SubjectKeyResealOutcome } from './subject-key-reseal.ts';

const ACTOR: SystemActor = { type: 'system', component: 'kernel.channel.reseal' };
const CALENDAR_ACTOR: SystemActor = { type: 'system', component: 'kernel.calendar.reseal' };
const CHAT_ACTOR: SystemActor = { type: 'system', component: 'social.chat_alert.reseal' };
const MEDIA_ACTOR: SystemActor = { type: 'system', component: 'meetings.media_key.reseal' };
const MINUTES_ACTOR: SystemActor = { type: 'system', component: 'meetings.chat.reseal' };
const HR_ACTOR: SystemActor = { type: 'system', component: 'hr.chat.reseal' };
export const RESEAL_SWEEP_MS = 10 * 60_000;
const RESEAL_LIMIT = 200;
const SUBJECT_ACTOR: SystemActor = { type: 'system', component: 'kernel.subject_key.reseal' };
const SUBJECT_LOCK_KEY = 'crove.subject-key-reseal';
const SUBJECT_RESEAL_LIMIT = SUBJECT_KEY_RESEAL_BATCH;
// At most this many pages a pass; the rest waits for the next pass.
const RESEAL_PAGES = 5;
const LOCK_KEY = 'crove.credential-reseal';

export interface ResealDeps {
  runtime: Runtime;
  broker: CredentialBroker;
  workerDb: Db;
}

export interface ResealOutcome {
  resealed: number;
  failed: number;
  // Envelopes still under a key other than the current one: of active connections, and of the others.
  leftActive: number;
  leftInactive: number;
  // Sealed module credentials (Social team chat alerts, Meetings media keys or minutes channels, Email DKIM keys)
  // under an older key while their module is off: they reseal only once that module is on again.
  leftWaiting: number;
  // Of those left active or waiting, the ones under a key the broker cannot open, by key id (#1888): they never reseal.
  unopenable: UnopenableKey[];
  skipped: boolean;
}

export interface UnopenableKey {
  keyId: string;
  // Active sealed credentials (channel/calendar connections and enabled modules' targets or keys).
  active: number;
  // Sealed module credentials waiting for their disabled module (Social, Meetings, or Email) to be turned back on.
  waiting: number;
}

// The key a broker seals with now; a broker that does not say (another implementation) is not resealed here.
const currentKeyOf = (broker: CredentialBroker): string | null => {
  const id = (broker as { keyId?: unknown }).keyId;
  return typeof id === 'string' && id ? id : null;
};

// The keys a broker opens; null when it does not say, and then nothing is reported as unopenable.
const openableKeysOf = (broker: CredentialBroker): ReadonlySet<string> | null => {
  const ids = (broker as { keyIds?: unknown }).keyIds;
  return Array.isArray(ids) && ids.every((id) => typeof id === 'string') ? new Set(ids as string[]) : null;
};

export async function resealCredentials(deps: ResealDeps): Promise<ResealOutcome> {
  const outcome: ResealOutcome = { resealed: 0, failed: 0, leftActive: 0, leftInactive: 0, leftWaiting: 0, unopenable: [], skipped: false };
  const current = currentKeyOf(deps.broker);
  if (!current) return { ...outcome, skipped: true };
  return deps.workerDb.connection().execute(async (db) => {
    const { rows: lock } = await sql<{ locked: boolean }>`SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended(${LOCK_KEY}, 0)) AS locked`.execute(db);
    if (!lock[0]?.locked) return { ...outcome, skipped: true };
    try {
      // Page after page, so a credential that cannot be resealed never holds back the ones after it.
      let after = null as { sealed: Date; id: string } | null;
      for (let page = 0; page < RESEAL_PAGES; page += 1) {
        const { rows } = await sql<{ org_id: string; connection_id: string; key_id: string; sealed_at: Date }>`
          SELECT org_id, connection_id, key_id, sealed_at FROM ludy_kernel.credential_reseal_due(${current}, ${RESEAL_LIMIT}::int, ${after?.sealed ?? null}::timestamptz, ${after?.id ?? null}::uuid)`.execute(db);
        for (const row of rows) {
          const done = await resealOne(deps, row).catch((error: unknown) => {
            // The connection id only: never the envelope or what it holds.
            console.error(`[credential-reseal] connection ${row.connection_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
            return false;
          });
          if (done) outcome.resealed += 1;
          else outcome.failed += 1;
        }
        const last = rows.at(-1);
        if (!last || rows.length < RESEAL_LIMIT) break;
        after = { sealed: last.sealed_at, id: last.connection_id };
      }
      await resealCalendarCredentials(deps, db, current, outcome).catch((error: unknown) => {
        console.error('[credential-reseal] calendar pass', error instanceof Error ? error.name : typeof error);
      });
      const social = deps.runtime.installed('social');
      // A failing chat alert pass (its scan, say) leaves the channel pass's outcome and the counts standing.
      if (social) {
        await resealChatAlerts(deps, db, current, outcome).catch((error: unknown) => {
          console.error('[credential-reseal] chat alert pass', error instanceof Error ? error.name : typeof error);
        });
        await resealSocialListeningSecrets(deps, db, current, outcome).catch((error: unknown) => {
          console.error('[credential-reseal] social listening secret pass', error instanceof Error ? error.name : typeof error);
        });
      }
      const email = deps.runtime.installed('email');
      if (email) {
        await resealDkimKeys(deps, db, current, outcome).catch((error: unknown) => {
          console.error('[credential-reseal] dkim key pass', error instanceof Error ? error.name : typeof error);
        });
        await resealEmailProviderSecrets(deps, db, current, outcome).catch((error: unknown) => {
          console.error('[credential-reseal] email provider pass', error instanceof Error ? error.name : typeof error);
        });
      }
      const meetings = deps.runtime.installed('meetings');
      if (meetings) {
        await resealMediaKeys(deps, db, current, outcome).catch((error: unknown) => {
          console.error('[credential-reseal] media key pass', error instanceof Error ? error.name : typeof error);
        });
        // The addresses of the org's minutes channels (B4, #3168) go through the same pass: those whose saver is still an owner or admin are resealed, the others when pasted again.
        await resealMinutesChannels(deps, db, current, outcome).catch((error: unknown) => {
          console.error('[credential-reseal] minutes channel pass', error instanceof Error ? error.name : typeof error);
        });
      }
      const hr = deps.runtime.installed('hr');
      if (hr) {
        await resealHrChatChannels(deps, db, current, outcome).catch((error: unknown) => {
          console.error('[credential-reseal] hr chat channel pass', error instanceof Error ? error.name : typeof error);
        });
      }
      const crm = deps.runtime.installed('crm');
      if (crm) {
        await resealCrmConnectorSecrets(deps, db, current, outcome).catch((error: unknown) => {
          console.error('[credential-reseal] crm connector pass', error instanceof Error ? error.name : typeof error);
        });
        await resealCrmRepMailboxCredentials(deps, db, current, outcome).catch((error: unknown) => {
          console.error('[credential-reseal] crm rep mailbox pass', error instanceof Error ? error.name : typeof error);
        });
      }
      const ads = deps.runtime.installed('ads');
      if (ads) {
        await resealAdsConversionSecrets(deps, db, current, outcome).catch((error: unknown) => {
          console.error('[credential-reseal] ads conversion secret pass', error instanceof Error ? error.name : typeof error);
        });
      }
      const mail = deps.runtime.installed('mail');
      if (mail) {
        await resealMailMailboxCredentials(deps, db, current, outcome).catch((error: unknown) => {
          console.error('[credential-reseal] mail mailbox pass', error instanceof Error ? error.name : typeof error);
        });
        await resealMailHostedDkimKeys(deps, db, current, outcome).catch((error: unknown) => {
          console.error('[credential-reseal] mail hosted dkim pass', error instanceof Error ? error.name : typeof error);
        });
      }
      const openable = openableKeysOf(deps.broker);
      const openableList = openable ? [...openable] : null;
      const sign = deps.runtime.installed('sign');
      if (sign) {
        await resealSignCaConnections(deps, db, current, openableList, outcome).catch((error: unknown) => {
          console.error('[credential-reseal] sign ca pass', error instanceof Error ? error.name : typeof error);
        });
        await resealSignMemberCaConnections(deps, db, current, openableList, outcome).catch((error: unknown) => {
          console.error('[credential-reseal] sign member ca pass', error instanceof Error ? error.name : typeof error);
        });
      }
      await resealExternalMcpSecrets(deps, db, current, outcome).catch((error: unknown) => {
        console.error('[credential-reseal] external mcp pass', error instanceof Error ? error.name : typeof error);
      });
      const { rows: counts } = await sql<{ key_id: string; active: string; inactive: string }>`SELECT key_id, active, inactive FROM ludy_kernel.credential_key_counts()`.execute(db);
      const { rows: calendarCounts } = await sql<{ key_id: string; active: string; inactive: string }>`SELECT key_id, active, inactive FROM ludy_kernel.calendar_credential_key_counts()`.execute(db);
      // Counted whatever is installed: the tables exist with Social left out too (ADR-0031), and a target left under the
      // previous key must keep it from being retired (#1878).
      const { rows: chatCounts } = await sql<{ key_id: string; active: string; inactive: string }>`SELECT key_id, active, inactive FROM ludy_social.chat_alert_target_key_counts()`.execute(db);
      const { rows: listeningCounts } = await sql<{ key_id: string; active: string; inactive: string }>`SELECT key_id, active, inactive FROM ludy_social.listening_source_secret_key_counts()`.execute(db);
      const { rows: mediaCounts } = await sql<{ key_id: string; active: string; inactive: string }>`SELECT key_id, active, inactive FROM ludy_meetings.media_key_counts()`.execute(db);
      const { rows: minutesCounts } = await sql<{ key_id: string; active: string; inactive: string }>`SELECT key_id, active, inactive FROM ludy_meetings.chat_target_key_counts()`.execute(db);
      const { rows: hrChatCounts } = await sql<{ key_id: string; active: string; inactive: string }>`SELECT key_id, active, inactive FROM ludy_hr.chat_target_key_counts()`.execute(db);
      const { rows: dkimCounts } = await sql<{ key_id: string; active: string; inactive: string }>`SELECT key_id, active, inactive FROM ludy_email.dkim_key_key_counts()`.execute(db);
      const { rows: emailProviderCounts } = await sql<{ key_id: string; active: string; inactive: string }>`SELECT key_id, active, inactive FROM ludy_email.provider_account_secret_key_counts()`.execute(db);
      const { rows: crmConnectorCounts } = await sql<{ key_id: string; active: string; inactive: string }>`SELECT key_id, active, inactive FROM ludy_crm.enrichment_connector_secret_key_counts()`.execute(db);
      const { rows: crmRepMailboxCounts } = await sql<{ key_id: string; active: string; inactive: string }>`SELECT key_id, active, inactive FROM ludy_crm.rep_mailbox_credential_key_counts()`.execute(db);
      const { rows: adsConversionCounts } = await sql<{ key_id: string; active: string; inactive: string }>`SELECT key_id, active, inactive FROM ludy_ads.conversion_destination_secret_key_counts()`.execute(db);
      const { rows: mailMailboxCounts } = await sql<{ key_id: string; active: string; inactive: string }>`SELECT key_id, active, inactive FROM ludy_mail.mailbox_credential_key_counts()`.execute(db);
      const { rows: mailHostedDkimCounts } = await sql<{ key_id: string; active: string; inactive: string }>`SELECT key_id, active, inactive FROM ludy_mail.hosted_dkim_key_key_counts()`.execute(db);
      const { rows: signCaCounts } = await sql<{ key_id: string; active: string; inactive: string }>`SELECT key_id, active, inactive FROM ludy_sign.ca_connection_key_counts()`.execute(db);
      const { rows: signMemberCaCounts } = await sql<{ key_id: string; active: string; inactive: string }>`SELECT key_id, active, inactive FROM ludy_sign.member_ca_connection_key_counts()`.execute(db);
      const { rows: externalMcpCounts } = await sql<{ key_id: string; active: string; inactive: string }>`SELECT key_id, active, inactive FROM ludy_kernel.external_mcp_secret_key_counts()`.execute(db);
      const unopenable = new Map<string, UnopenableKey>();
      const lost = (keyId: string, active: number, waiting: number) => {
        if (!openable || openable.has(keyId) || active + waiting === 0) return;
        const entry = unopenable.get(keyId) ?? { keyId, active: 0, waiting: 0 };
        entry.active += active;
        entry.waiting += waiting;
        unopenable.set(keyId, entry);
      };
      for (const c of counts) {
        if (c.key_id === current) continue;
        outcome.leftActive += Number(c.active);
        outcome.leftInactive += Number(c.inactive);
        lost(c.key_id, Number(c.active), 0);
      }
      for (const c of calendarCounts) {
        if (c.key_id === current) continue;
        outcome.leftActive += Number(c.active);
        outcome.leftInactive += Number(c.inactive);
        lost(c.key_id, Number(c.active), 0);
      }
      for (const c of chatCounts) {
        if (c.key_id === current) continue;
        if (social) outcome.leftActive += Number(c.active);
        else outcome.leftWaiting += Number(c.active);
        outcome.leftInactive += Number(c.inactive);
        lost(c.key_id, social ? Number(c.active) : 0, social ? 0 : Number(c.active));
      }
      for (const c of listeningCounts) {
        if (c.key_id === current) continue;
        if (social) outcome.leftActive += Number(c.active);
        else outcome.leftWaiting += Number(c.active);
        outcome.leftInactive += Number(c.inactive);
        lost(c.key_id, social ? Number(c.active) : 0, social ? 0 : Number(c.active));
      }
      for (const c of mediaCounts) {
        if (c.key_id === current) continue;
        if (meetings) outcome.leftActive += Number(c.active);
        else outcome.leftWaiting += Number(c.active);
        outcome.leftInactive += Number(c.inactive);
        lost(c.key_id, meetings ? Number(c.active) : 0, meetings ? 0 : Number(c.active));
      }
      for (const c of minutesCounts) {
        if (c.key_id === current) continue;
        if (meetings) outcome.leftActive += Number(c.active);
        else outcome.leftWaiting += Number(c.active);
        outcome.leftInactive += Number(c.inactive);
        lost(c.key_id, meetings ? Number(c.active) : 0, meetings ? 0 : Number(c.active));
      }
      for (const c of dkimCounts) {
        if (c.key_id === current) continue;
        if (email) outcome.leftActive += Number(c.active);
        else outcome.leftWaiting += Number(c.active);
        outcome.leftInactive += Number(c.inactive);
        lost(c.key_id, email ? Number(c.active) : 0, email ? 0 : Number(c.active));
      }
      for (const c of emailProviderCounts) {
        if (c.key_id === current) continue;
        if (email) outcome.leftActive += Number(c.active);
        else outcome.leftWaiting += Number(c.active);
        outcome.leftInactive += Number(c.inactive);
        lost(c.key_id, email ? Number(c.active) : 0, email ? 0 : Number(c.active));
      }
      for (const c of hrChatCounts) {
        if (c.key_id === current) continue;
        if (hr) outcome.leftActive += Number(c.active);
        else outcome.leftWaiting += Number(c.active);
        outcome.leftInactive += Number(c.inactive);
        lost(c.key_id, hr ? Number(c.active) : 0, hr ? 0 : Number(c.active));
      }
      for (const c of crmConnectorCounts) {
        if (c.key_id === current) continue;
        if (crm) outcome.leftActive += Number(c.active);
        else outcome.leftWaiting += Number(c.active);
        outcome.leftInactive += Number(c.inactive);
        lost(c.key_id, crm ? Number(c.active) : 0, crm ? 0 : Number(c.active));
      }
      for (const c of crmRepMailboxCounts) {
        if (c.key_id === current) continue;
        if (crm) outcome.leftActive += Number(c.active);
        else outcome.leftWaiting += Number(c.active);
        outcome.leftInactive += Number(c.inactive);
        lost(c.key_id, crm ? Number(c.active) : 0, crm ? 0 : Number(c.active));
      }
      for (const c of adsConversionCounts) {
        if (c.key_id === current) continue;
        if (ads) outcome.leftActive += Number(c.active);
        else outcome.leftWaiting += Number(c.active);
        outcome.leftInactive += Number(c.inactive);
        lost(c.key_id, ads ? Number(c.active) : 0, ads ? 0 : Number(c.active));
      }
      for (const c of mailMailboxCounts) {
        if (c.key_id === current) continue;
        if (mail) outcome.leftActive += Number(c.active);
        else outcome.leftWaiting += Number(c.active);
        outcome.leftInactive += Number(c.inactive);
        lost(c.key_id, mail ? Number(c.active) : 0, mail ? 0 : Number(c.active));
      }
      for (const c of mailHostedDkimCounts) {
        if (c.key_id === current) continue;
        if (mail) outcome.leftActive += Number(c.active);
        else outcome.leftWaiting += Number(c.active);
        outcome.leftInactive += Number(c.inactive);
        lost(c.key_id, mail ? Number(c.active) : 0, mail ? 0 : Number(c.active));
      }
      for (const c of signCaCounts) {
        if (c.key_id === current) continue;
        if (sign) outcome.leftActive += Number(c.active);
        else outcome.leftWaiting += Number(c.active);
        outcome.leftInactive += Number(c.inactive);
        lost(c.key_id, sign ? Number(c.active) : 0, sign ? 0 : Number(c.active));
      }
      for (const c of signMemberCaCounts) {
        if (c.key_id === current) continue;
        if (sign) outcome.leftActive += Number(c.active);
        else outcome.leftWaiting += Number(c.active);
        outcome.leftInactive += Number(c.inactive);
        lost(c.key_id, sign ? Number(c.active) : 0, sign ? 0 : Number(c.active));
      }
      for (const c of externalMcpCounts) {
        if (c.key_id === current) continue;
        outcome.leftActive += Number(c.active);
        outcome.leftInactive += Number(c.inactive);
        lost(c.key_id, Number(c.active), 0);
      }
      outcome.unopenable = [...unopenable.values()].sort((a, b) => a.keyId.localeCompare(b.keyId));
      return outcome;
    } finally {
      await sql`SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended(${LOCK_KEY}, 0))`.execute(db);
    }
  });
}

// What a pass logs when envelopes sit under a key the broker cannot open (#1888): the key was lost, or
// CREDENTIAL_KEY_PREVIOUS removed before they were resealed. Key ids and counts only. Envelopes in use make an error;
// module credentials waiting for disabled modules alone make a warning, since nothing clears them before their module
// is on again (a second rotation that could not wait loses them on purpose, credential-key.md).
export function unopenableKeysLog(keys: readonly UnopenableKey[]): Array<{ level: 'error' | 'warn'; line: string }> {
  const log: Array<{ level: 'error' | 'warn'; line: string }> = [];
  const inUse = keys.filter((k) => k.active > 0);
  if (inUse.length > 0) {
    const parts = inUse.map((k) => `${k.keyId} (${k.active} active${k.waiting > 0 ? `, ${k.waiting} waiting for disabled modules` : ''})`);
    log.push({
      level: 'error',
      line:
        `[credential-reseal] ERROR sealed under a key this worker cannot open: ${parts.join('; ')}. The key was lost, or CREDENTIAL_KEY_PREVIOUS ` +
        'removed before they were resealed: set that key again as CREDENTIAL_KEY_PREVIOUS on the API and the worker, or reconnect or ' +
        're-save the affected credentials (docs/runbooks/credential-key.md)',
    });
  }
  const waiting = keys.filter((k) => k.active === 0 && k.waiting > 0);
  if (waiting.length > 0) {
    log.push({
      level: 'warn',
      line:
        `[credential-reseal] module credentials waiting for disabled modules are sealed under a key this worker cannot open: ` +
        `${waiting.map((k) => `${k.keyId} (${k.waiting})`).join('; ')}. Set that key again as CREDENTIAL_KEY_PREVIOUS, or re-save or ` +
        're-create the affected credentials once their modules are on (docs/runbooks/credential-key.md)',
    });
  }
  return log;
}

async function resealOne(deps: ResealDeps, row: { org_id: string; connection_id: string; key_id: string }): Promise<boolean> {
  const options = { actor: ACTOR, orgId: row.org_id };
  let sealed: SealedChannelCredential;
  try {
    sealed = await deps.runtime.query<SealedChannelCredential>('kernel.channel.credential', { connectionId: row.connection_id }, options);
  } catch (error) {
    // The member who connected it left, or it stopped being active since the scan: it reseals when reconnected.
    if (error instanceof DomainError) return false;
    throw error;
  }
  const binding = { orgId: row.org_id, provider: sealed.provider, externalAccountId: sealed.externalAccountId };
  let secret: string | null = deps.broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, binding);
  const next = deps.broker.seal(secret, binding);
  secret = null;
  const stored = await deps.runtime.execute<{ resealed: boolean }>(
    'kernel.channel.reseal',
    { connectionId: row.connection_id, fromKeyId: sealed.keyId, fromEnvelopeSha256: createHash('sha256').update(Buffer.from(sealed.envelope, 'base64')).digest('hex'), credential: { keyId: next.keyId, envelope: next.envelope.toString('base64') } },
    options,
  );
  return stored.resealed;
}

// Outside calendar credentials still under an older key (#2134), page after page as the channel credentials.
async function resealCalendarCredentials(deps: ResealDeps, db: Db, current: string, outcome: ResealOutcome): Promise<void> {
  let after = null as { sealed: Date; id: string } | null;
  for (let page = 0; page < RESEAL_PAGES; page += 1) {
    const { rows } = await sql<{ org_id: string; connection_id: string; key_id: string; sealed_at: Date }>`
      SELECT org_id, connection_id, key_id, sealed_at
      FROM ludy_kernel.calendar_credential_reseal_due(${current}, ${RESEAL_LIMIT}::int, ${after?.sealed ?? null}::timestamptz, ${after?.id ?? null}::uuid)`.execute(db);
    for (const row of rows) {
      const done = await resealCalendarCredential(deps, row).catch((error: unknown) => {
        // The connection id only: never the envelope or what it holds.
        console.error(`[credential-reseal] calendar ${row.connection_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
        return false;
      });
      if (done) outcome.resealed += 1;
      else outcome.failed += 1;
    }
    const last = rows.at(-1);
    if (!last || rows.length < RESEAL_LIMIT) break;
    after = { sealed: last.sealed_at, id: last.connection_id };
  }
}

async function resealCalendarCredential(deps: ResealDeps, row: { org_id: string; connection_id: string }): Promise<boolean> {
  const options = { actor: CALENDAR_ACTOR, orgId: row.org_id };
  let sealed: SealedCalendarCredential;
  try {
    sealed = await deps.runtime.query<SealedCalendarCredential>('kernel.calendar.credential', { connectionId: row.connection_id }, options);
  } catch (error) {
    // The member who owns it left, was demoted to viewer or disabled, or it expired or finished disconnecting since the scan: it reseals when reconnected.
    if (error instanceof DomainError) return false;
    throw error;
  }
  const binding = calendarBinding(row.org_id, sealed.provider as CalendarProvider, sealed.externalAccount);
  const envelope = Buffer.from(sealed.envelope, 'base64');
  let secret: string | null = deps.broker.open({ keyId: sealed.keyId, envelope }, binding);
  const next = deps.broker.seal(secret, binding);
  const urlHash = caldavUrlHashFromSecret(deps.broker, row.org_id, sealed.provider, secret);
  secret = null;
  const stored = await deps.runtime.execute<{ resealed: boolean }>(
    'kernel.calendar.reseal',
    {
      connectionId: row.connection_id,
      fromKeyId: sealed.keyId,
      fromEnvelopeSha256: createHash('sha256').update(envelope).digest('hex'),
      credential: { keyId: next.keyId, envelope: next.envelope.toString('base64') },
      ...(urlHash ? { urlHash } : {}),
    },
    options,
  );
  return stored.resealed;
}

// The team chat alert targets still under an older key, page after page as the credentials.
async function resealChatAlerts(deps: ResealDeps, db: Db, current: string, outcome: ResealOutcome): Promise<void> {
  let after = null as { sealed: Date; id: string } | null;
  for (let page = 0; page < RESEAL_PAGES; page += 1) {
    const { rows } = await sql<{ org_id: string; alert_id: string; key_id: string; sealed_at: Date }>`
      SELECT org_id, alert_id, key_id, sealed_at FROM ludy_social.chat_alert_target_reseal_due(${current}, ${RESEAL_LIMIT}::int, ${after?.sealed ?? null}::timestamptz, ${after?.id ?? null}::uuid)`.execute(db);
    for (const row of rows) {
      const done = await resealChatAlert(deps, row).catch((error: unknown) => {
        // The alert id only: never the envelope or what it holds.
        console.error(`[credential-reseal] chat alert ${row.alert_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
        return false;
      });
      if (done) outcome.resealed += 1;
      else outcome.failed += 1;
    }
    const last = rows.at(-1);
    if (!last || rows.length < RESEAL_LIMIT) break;
    after = { sealed: last.sealed_at, id: last.alert_id };
  }
}

async function resealChatAlert(deps: ResealDeps, row: { org_id: string; alert_id: string }): Promise<boolean> {
  const options = { actor: CHAT_ACTOR, orgId: row.org_id };
  let sealed: SealedChatAlert;
  try {
    sealed = await deps.runtime.query<SealedChatAlert>('social.chat_alert.target', { alertId: row.alert_id }, options);
  } catch (error) {
    // The member who saved it is no longer an owner or admin, or it was removed since the scan: it reseals when saved again.
    if (error instanceof DomainError) return false;
    throw error;
  }
  const binding = { orgId: row.org_id, provider: CHAT_ALERT_PROVIDER, externalAccountId: sealed.id };
  const envelope = Buffer.from(sealed.envelope, 'base64');
  let secret: string | null = deps.broker.open({ keyId: sealed.keyId, envelope }, binding);
  const next = deps.broker.seal(secret, binding);
  secret = null;
  const stored = await deps.runtime.execute<{ resealed: boolean }>(
    'social.chat_alert.reseal',
    { alertId: sealed.id, fromKeyId: sealed.keyId, fromEnvelopeSha256: createHash('sha256').update(envelope).digest('hex'), keyId: next.keyId, envelope: next.envelope.toString('base64') },
    options,
  );
  return stored.resealed;
}

// The DKIM keys of sender domains still under an older key, page after page as the credentials.
async function resealDkimKeys(deps: ResealDeps, db: Db, current: string, outcome: ResealOutcome): Promise<void> {
  let after = null as { sealed: Date; id: string } | null;
  for (let page = 0; page < RESEAL_PAGES; page += 1) {
    const { rows } = await sql<{ org_id: string; id: string; sender_domain_id: string; key_id: string; sealed_at: Date }>`
      SELECT org_id, id, sender_domain_id, key_id, sealed_at FROM ludy_email.dkim_key_reseal_due(${current}, ${RESEAL_LIMIT}::int, ${after?.sealed ?? null}::timestamptz, ${after?.id ?? null}::uuid)`.execute(db);
    for (const row of rows) {
      const done = await resealDkimKey(deps, row).catch((error: unknown) => {
        // The key's row id only: never the envelope or what it holds.
        console.error(`[credential-reseal] dkim key ${row.id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
        return false;
      });
      if (done) outcome.resealed += 1;
      else outcome.failed += 1;
    }
    const last = rows.at(-1);
    if (!last || rows.length < RESEAL_LIMIT) break;
    after = { sealed: last.sealed_at, id: last.id };
  }
}

// The sealed key and the domain name the broker binds it to come from the worker-only definer, and the new envelope is stored by another that checks the
// stored one is still the one read. No command: see the migration 20270412100000 for why.
async function resealDkimKey(deps: ResealDeps, row: { org_id: string; sender_domain_id: string }): Promise<boolean> {
  const { rows } = await sql<{ domain: string; key_id: string; envelope: Buffer }>`SELECT domain, key_id, envelope FROM ludy_email.dkim_key_get(${row.org_id}::uuid, ${row.sender_domain_id}::uuid)`.execute(deps.workerDb);
  const sealed = rows[0];
  // The domain was removed, or its org closed, since the scan: its key went with it.
  if (!sealed) return false;
  const binding = { orgId: row.org_id, provider: EMAIL_DKIM_PROVIDER, externalAccountId: sealed.domain };
  const envelope = Buffer.from(sealed.envelope);
  let secret: string | null = deps.broker.open({ keyId: sealed.key_id, envelope }, binding);
  const next = deps.broker.seal(secret, binding);
  secret = null;
  const { rows: stored } = await sql<{ resealed: boolean }>`
    SELECT ludy_email.dkim_key_reseal(${row.org_id}::uuid, ${row.sender_domain_id}::uuid, ${sealed.key_id}, ${createHash('sha256').update(envelope).digest('hex')}, ${next.keyId}, decode(${next.envelope.toString('base64')}, 'base64')) AS resealed`.execute(deps.workerDb);
  return stored[0]?.resealed === true;
}

// The addresses of minutes channels (B4, #3168) still under an older key, page after page as the credentials.
async function resealMinutesChannels(deps: ResealDeps, db: Db, current: string, outcome: ResealOutcome): Promise<void> {
  let after = null as { sealed: Date; id: string } | null;
  for (let page = 0; page < RESEAL_PAGES; page += 1) {
    const { rows } = await sql<{ org_id: string; channel_id: string; key_id: string; sealed_at: Date }>`
      SELECT org_id, channel_id, key_id, sealed_at FROM ludy_meetings.chat_target_reseal_due(${current}, ${RESEAL_LIMIT}::int, ${after?.sealed ?? null}::timestamptz, ${after?.id ?? null}::uuid)`.execute(db);
    for (const row of rows) {
      const done = await resealMinutesChannel(deps, row).catch((error: unknown) => {
        // The channel id only: never the envelope or the address.
        console.error(`[credential-reseal] minutes channel ${row.channel_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
        return false;
      });
      if (done) outcome.resealed += 1;
      else outcome.failed += 1;
    }
    const last = rows.at(-1);
    if (!last || rows.length < RESEAL_LIMIT) break;
    after = { sealed: last.sealed_at, id: last.channel_id };
  }
}

async function resealMinutesChannel(deps: ResealDeps, row: { org_id: string; channel_id: string }): Promise<boolean> {
  const options = { actor: MINUTES_ACTOR, orgId: row.org_id };
  // No address back: the channel stopped standing since the scan (its saver left or was demoted, or it was removed): it reseals when pasted again.
  const sealed = await deps.runtime.query<ChatTarget | null>('meetings.chat.target', { channelId: row.channel_id }, options);
  if (!sealed) return false;
  const binding = { orgId: row.org_id, provider: MEETING_CHAT_PROVIDER, externalAccountId: row.channel_id };
  const envelope = Buffer.from(sealed.envelope, 'base64');
  let secret: string | null = deps.broker.open({ keyId: sealed.keyId, envelope }, binding);
  const next = deps.broker.seal(secret, binding);
  secret = null;
  const stored = await deps.runtime.execute<{ resealed: boolean }>(
    'meetings.chat.reseal',
    { channelId: row.channel_id, fromKeyId: sealed.keyId, fromSha256: createHash('sha256').update(envelope).digest('hex'), keyId: next.keyId, envelope: next.envelope.toString('base64') },
    options,
  );
  return stored.resealed;
}

// HR Stage 15 notification channels (#7126): resealed while the channel stands (even if HR app is off, runsWhenOff: true).
async function resealHrChatChannels(deps: ResealDeps, db: Db, current: string, outcome: ResealOutcome): Promise<void> {
  let after = null as { sealed: Date; id: string } | null;
  for (let page = 0; page < RESEAL_PAGES; page += 1) {
    const { rows } = await sql<{ org_id: string; channel_id: string; key_id: string; sealed_at: Date }>`
      SELECT org_id, channel_id, key_id, sealed_at FROM ludy_hr.chat_target_reseal_due(${current}, ${RESEAL_LIMIT}::int, ${after?.sealed ?? null}::timestamptz, ${after?.id ?? null}::uuid)
    `.execute(db);
    for (const row of rows) {
      const done = await resealHrChatChannel(deps, row).catch((error: unknown) => {
        console.error(`[credential-reseal] hr chat channel ${row.channel_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
        return false;
      });
      if (done) outcome.resealed += 1;
      else outcome.failed += 1;
    }
    const last = rows.at(-1);
    if (!last || rows.length < RESEAL_LIMIT) break;
    after = { sealed: last.sealed_at, id: last.channel_id };
  }
}

async function resealHrChatChannel(deps: ResealDeps, row: { org_id: string; channel_id: string }): Promise<boolean> {
  const options = { actor: HR_ACTOR, orgId: row.org_id };
  const sealed = await deps.runtime.query<ChatTarget | null>('hr.chat.target', { channelId: row.channel_id }, options);
  if (!sealed) return false;
  const binding = { orgId: row.org_id, provider: HR_CHAT_PROVIDER, externalAccountId: row.channel_id };
  const envelope = Buffer.from(sealed.envelope, 'base64');
  let secret: string | null = deps.broker.open({ keyId: sealed.keyId, envelope }, binding);
  const next = deps.broker.seal(secret, binding);
  secret = null;
  const stored = await deps.runtime.execute<{ resealed: boolean }>(
    'hr.chat.reseal',
    {
      channelId: row.channel_id,
      fromKeyId: sealed.keyId,
      fromSha256: createHash('sha256').update(envelope).digest('hex'),
      keyId: next.keyId,
      envelope: next.envelope.toString('base64'),
    },
    options,
  );
  return stored.resealed;
}

// BYO CRM external enrichment connector API keys (#9548) still under an older key, via worker-only definers
// so rotation reaches orgs regardless of apps_off without needing a user actor.
async function resealCrmConnectorSecrets(deps: ResealDeps, db: Db, current: string, outcome: ResealOutcome): Promise<void> {
  let after = null as { sealed: Date; id: string } | null;
  for (let page = 0; page < RESEAL_PAGES; page += 1) {
    const { rows } = await sql<{ org_id: string; connector_id: string; key_id: string; sealed_at: Date }>`
      SELECT org_id, connector_id, key_id, sealed_at
      FROM ludy_crm.enrichment_connector_secret_reseal_due(${current}, ${RESEAL_LIMIT}::int, ${after?.sealed ?? null}::timestamptz, ${after?.id ?? null}::uuid)
    `.execute(db);
    for (const row of rows) {
      const done = await resealCrmConnectorSecret(deps, row).catch((error: unknown) => {
        console.error(`[credential-reseal] crm connector ${row.connector_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
        return false;
      });
      if (done) outcome.resealed += 1;
      else outcome.failed += 1;
    }
    const last = rows.at(-1);
    if (!last || rows.length < RESEAL_LIMIT) break;
    after = { sealed: last.sealed_at, id: last.connector_id };
  }
}

async function resealCrmConnectorSecret(deps: ResealDeps, row: { org_id: string; connector_id: string }): Promise<boolean> {
  const { rows } = await sql<{ connector_id: string; key_id: string; envelope: Buffer }>`
    SELECT connector_id, key_id, envelope
    FROM ludy_crm.enrichment_connector_secret_reseal_get(${row.org_id}::uuid, ${row.connector_id}::uuid)
  `.execute(deps.workerDb);
  const sealed = rows[0];
  if (!sealed) return false;
  const binding = { orgId: row.org_id, provider: ENRICHMENT_CONNECTOR_BINDING_PROVIDER, externalAccountId: sealed.connector_id };
  const envelope = Buffer.from(sealed.envelope);
  let secret: string | null = deps.broker.open({ keyId: sealed.key_id, envelope }, binding);
  const next = deps.broker.seal(secret, binding);
  secret = null;
  const { rows: stored } = await sql<{ resealed: boolean }>`
    SELECT ludy_crm.enrichment_connector_secret_reseal(
      ${row.org_id}::uuid,
      ${row.connector_id}::uuid,
      ${sealed.key_id},
      ${createHash('sha256').update(envelope).digest('hex')},
      ${next.keyId},
      decode(${next.envelope.toString('base64')}, 'base64')
    ) AS resealed
  `.execute(deps.workerDb);
  return stored[0]?.resealed === true;
}

// Sales rep 2-way mailbox OAuth credentials (CRM Wave J4, #13111) still under an older key, via worker-only definers
// so rotation reaches active, paused, and disconnecting mailboxes across active/offboarding orgs.
async function resealCrmRepMailboxCredentials(deps: ResealDeps, db: Db, current: string, outcome: ResealOutcome): Promise<void> {
  let after = null as { sealed: Date; id: string } | null;
  for (let page = 0; page < RESEAL_PAGES; page += 1) {
    const { rows } = await sql<{ org_id: string; connection_id: string; key_id: string; sealed_at: Date }>`
      SELECT org_id, connection_id, key_id, sealed_at
      FROM ludy_crm.rep_mailbox_credential_reseal_due(${current}, ${RESEAL_LIMIT}::int, ${after?.sealed ?? null}::timestamptz, ${after?.id ?? null}::uuid)
    `.execute(db);
    for (const row of rows) {
      const done = await resealCrmRepMailboxCredential(deps, row).catch((error: unknown) => {
        console.error(`[credential-reseal] crm rep mailbox ${row.connection_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
        return false;
      });
      if (done) outcome.resealed += 1;
      else outcome.failed += 1;
    }
    const last = rows.at(-1);
    if (!last || rows.length < RESEAL_LIMIT) break;
    after = { sealed: last.sealed_at, id: last.connection_id };
  }
}

async function resealCrmRepMailboxCredential(deps: ResealDeps, row: { org_id: string; connection_id: string }): Promise<boolean> {
  const { rows } = await sql<{
    connection_id: string;
    provider: RepMailboxProvider;
    mailbox_email: string;
    key_id: string;
    envelope: Buffer;
  }>`
    SELECT connection_id, provider, mailbox_email, key_id, envelope
    FROM ludy_crm.rep_mailbox_credential_reseal_get(${row.org_id}::uuid, ${row.connection_id}::uuid)
  `.execute(deps.workerDb);
  const sealed = rows[0];
  if (!sealed) return false;
  const binding = repMailboxBinding(row.org_id, sealed.provider, sealed.mailbox_email);
  const envelope = Buffer.from(sealed.envelope);
  let secret: string | null = null;
  try {
    secret = deps.broker.open({ keyId: sealed.key_id, envelope }, binding);
    const next = deps.broker.seal(secret, binding);
    const { rows: stored } = await sql<{ resealed: boolean }>`
      SELECT ludy_crm.rep_mailbox_credential_reseal(
        ${row.org_id}::uuid,
        ${row.connection_id}::uuid,
        ${sealed.key_id},
        ${createHash('sha256').update(envelope).digest('hex')},
        ${next.keyId},
        decode(${next.envelope.toString('base64')}, 'base64')
      ) AS resealed
    `.execute(deps.workerDb);
    return stored[0]?.resealed === true;
  } finally {
    secret = null;
  }
}

// Ludy Mail mailbox credentials (#13414, ADR-0071) still under an older key, via worker-only definers
// so rotation reaches active, paused, needs_reauth, and disconnecting mailboxes across active/offboarding orgs.
async function resealMailMailboxCredentials(deps: ResealDeps, db: Db, current: string, outcome: ResealOutcome): Promise<void> {
  let after = null as { sealed: Date; id: string } | null;
  for (let page = 0; page < RESEAL_PAGES; page += 1) {
    const { rows } = await sql<{ org_id: string; mailbox_id: string; key_id: string; sealed_at: Date }>`
      SELECT org_id, mailbox_id, key_id, sealed_at
      FROM ludy_mail.mailbox_credential_reseal_due(${current}, ${RESEAL_LIMIT}::int, ${after?.sealed ?? null}::timestamptz, ${after?.id ?? null}::uuid)
    `.execute(db);
    for (const row of rows) {
      const done = await resealMailMailboxCredential(deps, row).catch((error: unknown) => {
        console.error(`[credential-reseal] mail mailbox ${row.mailbox_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
        return false;
      });
      if (done) outcome.resealed += 1;
      else outcome.failed += 1;
    }
    const last = rows.at(-1);
    if (!last || rows.length < RESEAL_LIMIT) break;
    after = { sealed: last.sealed_at, id: last.mailbox_id };
  }
}

async function resealMailMailboxCredential(deps: ResealDeps, row: { org_id: string; mailbox_id: string }): Promise<boolean> {
  const { rows } = await sql<{
    mailbox_id: string;
    provider: MailMailboxProvider;
    key_id: string;
    envelope: Buffer;
  }>`
    SELECT mailbox_id, provider, key_id, envelope
    FROM ludy_mail.mailbox_credential_reseal_get(${row.org_id}::uuid, ${row.mailbox_id}::uuid)
  `.execute(deps.workerDb);
  const sealed = rows[0];
  if (!sealed) return false;
  const binding = mailCredentialBinding(row.org_id, sealed.mailbox_id, sealed.provider);
  const envelope = Buffer.from(sealed.envelope);
  let secret: string | null = null;
  try {
    secret = deps.broker.open({ keyId: sealed.key_id, envelope }, binding);
    const next = deps.broker.seal(secret, binding);
    const { rows: stored } = await sql<{ resealed: boolean }>`
      SELECT ludy_mail.mailbox_credential_reseal(
        ${row.org_id}::uuid,
        ${row.mailbox_id}::uuid,
        ${sealed.key_id},
        ${createHash('sha256').update(envelope).digest('hex')},
        ${next.keyId},
        decode(${next.envelope.toString('base64')}, 'base64')
      ) AS resealed
    `.execute(deps.workerDb);
    return stored[0]?.resealed === true;
  } finally {
    secret = null;
    envelope.fill(0);
  }
}

// Ludy Mail hosted custom-domain DKIM private keys (#13551, ADR-0071) still under an older key, via worker-only definers.
async function resealMailHostedDkimKeys(deps: ResealDeps, db: Db, current: string, outcome: ResealOutcome): Promise<void> {
  let after = null as { sealed: Date; id: string } | null;
  for (let page = 0; page < RESEAL_PAGES; page += 1) {
    const { rows } = await sql<{ org_id: string; hosted_domain_id: string; key_id: string; sealed_at: Date }>`
      SELECT org_id, hosted_domain_id, key_id, sealed_at
      FROM ludy_mail.hosted_dkim_key_reseal_due(${current}, ${RESEAL_LIMIT}::int, ${after?.sealed ?? null}::timestamptz, ${after?.id ?? null}::uuid)
    `.execute(db);
    for (const row of rows) {
      const done = await resealMailHostedDkimKey(deps, row).catch((error: unknown) => {
        console.error(`[credential-reseal] mail hosted dkim ${row.hosted_domain_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
        return false;
      });
      if (done) outcome.resealed += 1;
      else outcome.failed += 1;
    }
    const last = rows.at(-1);
    if (!last || rows.length < RESEAL_LIMIT) break;
    after = { sealed: last.sealed_at, id: last.hosted_domain_id };
  }
}

async function resealMailHostedDkimKey(deps: ResealDeps, row: { org_id: string; hosted_domain_id: string }): Promise<boolean> {
  const { rows } = await sql<{
    hosted_domain_id: string;
    key_id: string;
    envelope: Buffer;
  }>`
    SELECT hosted_domain_id, key_id, envelope
    FROM ludy_mail.hosted_dkim_key_reseal_get(${row.org_id}::uuid, ${row.hosted_domain_id}::uuid)
  `.execute(deps.workerDb);
  const sealed = rows[0];
  if (!sealed) return false;
  const binding = mailHostedDkimBinding(row.org_id, sealed.hosted_domain_id);
  const envelope = Buffer.from(sealed.envelope);
  let secret: string | null = null;
  try {
    secret = deps.broker.open({ keyId: sealed.key_id, envelope }, binding);
    const next = deps.broker.seal(secret, binding);
    const { rows: stored } = await sql<{ resealed: boolean }>`
      SELECT ludy_mail.hosted_dkim_key_reseal(
        ${row.org_id}::uuid,
        ${row.hosted_domain_id}::uuid,
        ${sealed.key_id},
        ${createHash('sha256').update(envelope).digest('hex')},
        ${next.keyId},
        decode(${next.envelope.toString('base64')}, 'base64')
      ) AS resealed
    `.execute(deps.workerDb);
    return stored[0]?.resealed === true;
  } finally {
    secret = null;
    envelope.fill(0);
  }
}

// eSign org CA connections (#12565) still under an older key, via worker-only definers
// so rotation reaches active and offboarding orgs without needing a user actor or touching test state.
async function resealSignCaConnections(
  deps: ResealDeps,
  db: Db,
  current: string,
  openable: readonly string[] | null,
  outcome: ResealOutcome,
): Promise<void> {
  let after = null as { sealed: string; id: string } | null;
  for (let page = 0; page < RESEAL_PAGES; page += 1) {
    const { rows } = await sql<{ org_id: string; connection_id: string; key_id: string; sealed_at: string }>`
      SELECT org_id, connection_id, key_id, sealed_at::text AS sealed_at
      FROM ludy_sign.ca_connection_reseal_due(${current}, ${openable}::text[], ${RESEAL_LIMIT}::int, ${after?.sealed ?? null}::timestamptz, ${after?.id ?? null}::uuid)
    `.execute(db);
    for (const row of rows) {
      const done = await resealSignCaConnection(deps, current, row).catch((error: unknown) => {
        // The connection id prefix only: never the envelope or what it holds.
        console.error(`[credential-reseal] sign ca ${row.connection_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
        return false;
      });
      if (done) outcome.resealed += 1;
      else outcome.failed += 1;
    }
    const last = rows.at(-1);
    if (!last || rows.length < RESEAL_LIMIT) break;
    after = { sealed: last.sealed_at, id: last.connection_id };
  }
}

async function resealSignCaConnection(
  deps: ResealDeps,
  current: string,
  row: { org_id: string; connection_id: string },
): Promise<boolean> {
  const { rows } = await sql<{ connection_id: string; provider: string; key_id: string; secret_envelope: string }>`
    SELECT connection_id, provider, key_id, secret_envelope
    FROM ludy_sign.ca_connection_reseal_get(${row.org_id}::uuid, ${row.connection_id}::uuid)
  `.execute(deps.workerDb);
  const sealed = rows[0];
  if (!sealed || sealed.key_id === current) return false;
  const binding = {
    orgId: row.org_id,
    provider: `sign_ca:${sealed.provider}`,
    externalAccountId: sealed.connection_id,
  };
  const envelope = Buffer.from(sealed.secret_envelope, 'base64');
  let nextEnvelope: Buffer | null = null;
  let secret: string | null = null;
  try {
    secret = deps.broker.open({ keyId: sealed.key_id, envelope }, binding);
    const next = deps.broker.seal(secret, binding);
    nextEnvelope = next.envelope;
    const { rows: stored } = await sql<{ resealed: boolean }>`
      SELECT ludy_sign.ca_connection_reseal(
        ${row.org_id}::uuid,
        ${row.connection_id}::uuid,
        ${sealed.key_id},
        ${createHash('sha256').update(sealed.secret_envelope, 'utf8').digest('hex')},
        ${next.keyId},
        ${next.envelope.toString('base64')}
      ) AS resealed
    `.execute(deps.workerDb);
    return stored[0]?.resealed === true;
  } finally {
    secret = null;
    envelope.fill(0);
    nextEnvelope?.fill(0);
  }
}

// eSign personal member CA connections (#12565) still under an older key, via worker-only definers
// preserving author-only isolation (no user/admin ever reads plaintext or envelopes).
async function resealSignMemberCaConnections(
  deps: ResealDeps,
  db: Db,
  current: string,
  openable: readonly string[] | null,
  outcome: ResealOutcome,
): Promise<void> {
  let after = null as { sealed: string; id: string } | null;
  for (let page = 0; page < RESEAL_PAGES; page += 1) {
    const { rows } = await sql<{ org_id: string; connection_id: string; key_id: string; sealed_at: string }>`
      SELECT org_id, connection_id, key_id, sealed_at::text AS sealed_at
      FROM ludy_sign.member_ca_connection_reseal_due(${current}, ${openable}::text[], ${RESEAL_LIMIT}::int, ${after?.sealed ?? null}::timestamptz, ${after?.id ?? null}::uuid)
    `.execute(db);
    for (const row of rows) {
      const done = await resealSignMemberCaConnection(deps, current, row).catch((error: unknown) => {
        // The connection id prefix only: never the envelope or what it holds.
        console.error(`[credential-reseal] sign member ca ${row.connection_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
        return false;
      });
      if (done) outcome.resealed += 1;
      else outcome.failed += 1;
    }
    const last = rows.at(-1);
    if (!last || rows.length < RESEAL_LIMIT) break;
    after = { sealed: last.sealed_at, id: last.connection_id };
  }
}

async function resealSignMemberCaConnection(
  deps: ResealDeps,
  current: string,
  row: { org_id: string; connection_id: string },
): Promise<boolean> {
  const { rows } = await sql<{ connection_id: string; provider: string; key_id: string; secret_envelope: string }>`
    SELECT connection_id, provider, key_id, secret_envelope
    FROM ludy_sign.member_ca_connection_reseal_get(${row.org_id}::uuid, ${row.connection_id}::uuid)
  `.execute(deps.workerDb);
  const sealed = rows[0];
  if (!sealed || sealed.key_id === current) return false;
  const binding = {
    orgId: row.org_id,
    provider: `sign_member_ca:${sealed.provider}`,
    externalAccountId: sealed.connection_id,
  };
  const envelope = Buffer.from(sealed.secret_envelope, 'base64');
  let nextEnvelope: Buffer | null = null;
  let secret: string | null = null;
  try {
    secret = deps.broker.open({ keyId: sealed.key_id, envelope }, binding);
    const next = deps.broker.seal(secret, binding);
    nextEnvelope = next.envelope;
    const { rows: stored } = await sql<{ resealed: boolean }>`
      SELECT ludy_sign.member_ca_connection_reseal(
        ${row.org_id}::uuid,
        ${row.connection_id}::uuid,
        ${sealed.key_id},
        ${createHash('sha256').update(sealed.secret_envelope, 'utf8').digest('hex')},
        ${next.keyId},
        ${next.envelope.toString('base64')}
      ) AS resealed
    `.execute(deps.workerDb);
    return stored[0]?.resealed === true;
  } finally {
    secret = null;
    envelope.fill(0);
    nextEnvelope?.fill(0);
  }
}

// Per-org BYO email provider credentials (#11940) still under an older key, via worker-only definers
// so rotation reaches orgs regardless of apps_off without needing a user actor (covers both outbound and webhook envelopes).
async function resealEmailProviderSecrets(deps: ResealDeps, db: Db, current: string, outcome: ResealOutcome): Promise<void> {
  let after = null as { sealed: Date; id: string } | null;
  for (let page = 0; page < RESEAL_PAGES; page += 1) {
    const { rows } = await sql<{
      org_id: string;
      secret_id: string;
      provider_account_id: string;
      provider: EmailByoProvider;
      purpose: EmailProviderSecretPurpose;
      key_id: string;
      sealed_at: Date;
    }>`
      SELECT org_id, secret_id, provider_account_id, provider, purpose, key_id, sealed_at
      FROM ludy_email.provider_account_secret_reseal_due(${current}, ${RESEAL_LIMIT}::int, ${after?.sealed ?? null}::timestamptz, ${after?.id ?? null}::uuid)
    `.execute(db);
    for (const row of rows) {
      const done = await resealEmailProviderSecret(deps, row).catch((error: unknown) => {
        console.error(`[credential-reseal] email provider ${row.secret_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
        return false;
      });
      if (done) outcome.resealed += 1;
      else outcome.failed += 1;
    }
    const last = rows.at(-1);
    if (!last || rows.length < RESEAL_LIMIT) break;
    after = { sealed: last.sealed_at, id: last.secret_id };
  }
}

async function resealEmailProviderSecret(deps: ResealDeps, row: { org_id: string; secret_id: string }): Promise<boolean> {
  const { rows } = await sql<{
    secret_id: string;
    provider_account_id: string;
    provider: EmailByoProvider;
    purpose: EmailProviderSecretPurpose;
    key_id: string;
    envelope: Buffer;
  }>`
    SELECT secret_id, provider_account_id, provider, purpose, key_id, envelope
    FROM ludy_email.provider_account_secret_reseal_get(${row.org_id}::uuid, ${row.secret_id}::uuid)
  `.execute(deps.workerDb);
  const sealed = rows[0];
  if (!sealed) return false;
  const binding = emailProviderSecretBinding(row.org_id, sealed.provider, sealed.provider_account_id, sealed.purpose);
  const envelope = Buffer.from(sealed.envelope);
  let secret: string | null = null;
  try {
    secret = deps.broker.open({ keyId: sealed.key_id, envelope }, binding);
    const next = deps.broker.seal(secret, binding);
    const { rows: stored } = await sql<{ resealed: boolean }>`
      SELECT ludy_email.provider_account_secret_reseal(
        ${row.org_id}::uuid,
        ${row.secret_id}::uuid,
        ${sealed.key_id},
        ${createHash('sha256').update(envelope).digest('hex')},
        ${next.keyId},
        decode(${next.envelope.toString('base64')}, 'base64')
      ) AS resealed
    `.execute(deps.workerDb);
    return stored[0]?.resealed === true;
  } finally {
    secret = null;
    envelope.fill(0);
  }
}

// Pillar 3 External Remote MCP server credentials (#11758) still under an older key, via worker-only definers.
async function resealExternalMcpSecrets(deps: ResealDeps, db: Db, current: string, outcome: ResealOutcome): Promise<void> {
  let after = null as { sealed: Date; id: string } | null;
  for (let page = 0; page < RESEAL_PAGES; page += 1) {
    const { rows } = await sql<{ org_id: string; server_id: string; key_id: string; sealed_at: Date }>`
      SELECT org_id, server_id, key_id, sealed_at
      FROM ludy_kernel.external_mcp_secret_reseal_due(${current}, ${RESEAL_LIMIT}::int, ${after?.sealed ?? null}::timestamptz, ${after?.id ?? null}::uuid)
    `.execute(db);
    for (const row of rows) {
      const done = await resealExternalMcpSecret(deps, row).catch((error: unknown) => {
        console.error(`[credential-reseal] external mcp ${row.server_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
        return false;
      });
      if (done) outcome.resealed += 1;
      else outcome.failed += 1;
    }
    const last = rows.at(-1);
    if (!last || rows.length < RESEAL_LIMIT) break;
    after = { sealed: last.sealed_at, id: last.server_id };
  }
}

async function resealExternalMcpSecret(deps: ResealDeps, row: { org_id: string; server_id: string }): Promise<boolean> {
  const { rows } = await sql<{ server_id: string; server_url: string; key_id: string; envelope: Buffer }>`
    SELECT server_id, server_url, key_id, envelope
    FROM ludy_kernel.external_mcp_secret_reseal_get(${row.org_id}::uuid, ${row.server_id}::uuid)
  `.execute(deps.workerDb);
  const sealed = rows[0];
  if (!sealed) return false;
  const binding = {
    orgId: row.org_id,
    provider: EXTERNAL_MCP_CREDENTIAL_PROVIDER,
    externalAccountId: externalMcpCredentialAccountId(sealed.server_id, sealed.server_url),
  };
  const envelope = Buffer.from(sealed.envelope);
  let secret: string | null = deps.broker.open({ keyId: sealed.key_id, envelope }, binding);
  const next = deps.broker.seal(secret, binding);
  secret = null;
  const { rows: stored } = await sql<{ resealed: boolean }>`
    SELECT ludy_kernel.external_mcp_secret_reseal(
      ${row.org_id}::uuid,
      ${row.server_id}::uuid,
      ${sealed.key_id},
      ${createHash('sha256').update(envelope).digest('hex')},
      ${next.keyId},
      decode(${next.envelope.toString('base64')}, 'base64')
    ) AS resealed
  `.execute(deps.workerDb);
  return stored[0]?.resealed === true;
}

// BYO Social Listening webhook signing secrets (#9894) still under an older key, via worker-only definers
// so rotation reaches orgs regardless of apps_off without needing a user actor.
async function resealSocialListeningSecrets(deps: ResealDeps, db: Db, current: string, outcome: ResealOutcome): Promise<void> {
  let after = null as { sealed: Date; id: string } | null;
  for (let page = 0; page < RESEAL_PAGES; page += 1) {
    const { rows } = await sql<{ org_id: string; source_id: string; key_id: string; sealed_at: Date }>`
      SELECT org_id, source_id, key_id, sealed_at
      FROM ludy_social.listening_source_secret_reseal_due(${current}, ${RESEAL_LIMIT}::int, ${after?.sealed ?? null}::timestamptz, ${after?.id ?? null}::uuid)
    `.execute(db);
    for (const row of rows) {
      const done = await resealSocialListeningSecret(deps, row).catch((error: unknown) => {
        console.error(`[credential-reseal] social listening source ${row.source_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
        return false;
      });
      if (done) outcome.resealed += 1;
      else outcome.failed += 1;
    }
    const last = rows.at(-1);
    if (!last || rows.length < RESEAL_LIMIT) break;
    after = { sealed: last.sealed_at, id: last.source_id };
  }
}

async function resealSocialListeningSecret(deps: ResealDeps, row: { org_id: string; source_id: string }): Promise<boolean> {
  const { rows } = await sql<{ source_id: string; key_id: string; envelope: Buffer }>`
    SELECT source_id, key_id, envelope
    FROM ludy_social.listening_source_secret_reseal_get(${row.org_id}::uuid, ${row.source_id}::uuid)
  `.execute(deps.workerDb);
  const sealed = rows[0];
  if (!sealed) return false;
  const binding = { orgId: row.org_id, provider: SOCIAL_LISTENING_BINDING_PROVIDER, externalAccountId: sealed.source_id };
  const envelope = Buffer.from(sealed.envelope);
  let secret: string | null = deps.broker.open({ keyId: sealed.key_id, envelope }, binding);
  const next = deps.broker.seal(secret, binding);
  secret = null;
  const { rows: stored } = await sql<{ resealed: boolean }>`
    SELECT ludy_social.listening_source_secret_reseal(
      ${row.org_id}::uuid,
      ${row.source_id}::uuid,
      ${sealed.key_id},
      ${createHash('sha256').update(envelope).digest('hex')},
      ${next.keyId},
      decode(${next.envelope.toString('base64')}, 'base64')
    ) AS resealed
  `.execute(deps.workerDb);
  return stored[0]?.resealed === true;
}

// Sealed API tokens of outbound Ad Conversions API destinations (#13108, Wave J1).
async function resealAdsConversionSecrets(deps: ResealDeps, db: Db, current: string, outcome: ResealOutcome): Promise<void> {
  let after = null as { sealed: Date; id: string } | null;
  for (let page = 0; page < RESEAL_PAGES; page += 1) {
    const { rows } = await sql<{ org_id: string; destination_id: string; key_id: string; sealed_at: Date }>`
      SELECT org_id, destination_id, key_id, sealed_at
        FROM ludy_ads.conversion_destination_secret_reseal_due(${current}, ${RESEAL_LIMIT}::int, ${after?.sealed ?? null}::timestamptz, ${after?.id ?? null}::uuid)
    `.execute(db);
    for (const row of rows) {
      const done = await resealOneAdsConversionSecret(deps, row).catch((error: unknown) => {
        console.error(`[credential-reseal] ads_conversion_secret ${row.destination_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
        return false;
      });
      if (done) outcome.resealed += 1;
      else outcome.failed += 1;
    }
    const last = rows.at(-1);
    if (!last || rows.length < RESEAL_LIMIT) break;
    after = { sealed: last.sealed_at, id: last.destination_id };
  }
}

async function resealOneAdsConversionSecret(deps: ResealDeps, row: { org_id: string; destination_id: string }): Promise<boolean> {
  const { rows } = await sql<{ destination_id: string; key_id: string; envelope: Buffer }>`
    SELECT destination_id, key_id, envelope
    FROM ludy_ads.conversion_destination_secret_worker_get(${row.org_id}::uuid, ${row.destination_id}::uuid)
  `.execute(deps.workerDb);
  const sealed = rows[0];
  if (!sealed) return false;
  const binding = { orgId: row.org_id, provider: ADS_CONVERSION_SECRET_PROVIDER, externalAccountId: sealed.destination_id };
  const envelope = Buffer.from(sealed.envelope);
  let secret: string | null = deps.broker.open({ keyId: sealed.key_id, envelope }, binding);
  const next = deps.broker.seal(secret, binding);
  secret = null;
  const { rows: stored } = await sql<{ resealed: boolean }>`
    SELECT ludy_ads.conversion_destination_secret_reseal(
      ${row.org_id}::uuid,
      ${row.destination_id}::uuid,
      ${sealed.key_id},
      ${createHash('sha256').update(envelope).digest('hex')},
      ${next.keyId},
      decode(${next.envelope.toString('base64')}, 'base64')
    ) AS resealed
  `.execute(deps.workerDb);
  return stored[0]?.resealed === true;
}

// Media keys of recorded meetings (#2576).
async function resealMediaKeys(deps: ResealDeps, db: Db, current: string, outcome: ResealOutcome): Promise<void> {
  let after = null as { created: Date; id: string } | null;
  for (let page = 0; page < RESEAL_PAGES; page += 1) {
    const { rows } = await sql<{
      org_id: string;
      meeting_id: string;
      id: string;
      key_id: string;
      kind: MediaKind;
      wrapped_key: Buffer;
      created_at: Date;
    }>`
      SELECT org_id, meeting_id, id, key_id, kind, wrapped_key, created_at
        FROM ludy_meetings.media_key_reseal_due(${current}, ${RESEAL_LIMIT}::int, ${after?.created ?? null}::timestamptz, ${after?.id ?? null}::uuid)
    `.execute(db);

    for (const row of rows) {
      const done = await resealOneMediaKey(deps, db, current, row).catch((error: unknown) => {
        console.error(`[credential-reseal] media_key ${row.id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
        return false;
      });
      if (done) outcome.resealed += 1;
      else outcome.failed += 1;
    }
    const last = rows.at(-1);
    if (!last || rows.length < RESEAL_LIMIT) break;
    after = { created: last.created_at, id: last.id };
  }
}

async function resealOneMediaKey(
  deps: ResealDeps,
  db: Db,
  current: string,
  row: { org_id: string; meeting_id: string; id: string; key_id: string; kind: MediaKind; wrapped_key: Buffer },
): Promise<boolean> {
  const binding = { orgId: row.org_id, meetingId: row.meeting_id, kind: row.kind, keyId: row.key_id };
  const oldSubkey = deps.broker.deriveKey
    ? deps.broker.deriveKey(row.key_id, 'crove.meetings.v1|wrap')
    : deps.broker.derive && deps.broker.keyId === row.key_id
      ? deps.broker.derive('crove.meetings.v1|wrap')
      : null;
  if (!oldSubkey) return false;

  let dataKey: Buffer | null = null;
  let newSubkey: Buffer | null = null;
  try {
    dataKey = unwrapMediaKeyWithSubkey(row.wrapped_key, binding, oldSubkey);

    const newBinding = { orgId: row.org_id, meetingId: row.meeting_id, kind: row.kind, keyId: current };
    newSubkey = deps.broker.deriveKey
      ? deps.broker.deriveKey(current, 'crove.meetings.v1|wrap')
      : deps.broker.derive && deps.broker.keyId === current
        ? deps.broker.derive('crove.meetings.v1|wrap')
        : null;
    if (!newSubkey) return false;
    const newWrapped = wrapMediaKeyWithSubkey(dataKey, newBinding, newSubkey);

    const stored = await deps.runtime.execute<{ resealed: boolean }>(
      'meetings.media_key.reseal',
      { id: row.id, fromKeyId: row.key_id, toKeyId: current, fromWrappedKeyHex: row.wrapped_key.toString('hex'), wrappedKeyHex: newWrapped.toString('hex') },
      { actor: MEDIA_ACTOR, orgId: row.org_id },
    );
    return stored.resealed;
  } finally {
    dataKey?.fill(0);
    oldSubkey?.fill(0);
    newSubkey?.fill(0);
  }
}

// The subject keys of people (#2643, ADR-0017 section 7): see subject-key-reseal.ts for what the pass does. It lives here because the worker's one database handle for the reseal passes does.
export async function resealSubjectKeys(deps: SubjectKeyResealDeps): Promise<SubjectKeyResealOutcome> {
  const outcome: SubjectKeyResealOutcome = { resealed: 0, failed: 0, left: 0, unopenable: [], skipped: false };
  const vault = deps.runtime.subjectKeyReseal;
  if (!vault) return { ...outcome, skipped: true };
  const current = vault.keyId;
  // Only the rows under a key this vault opens are read: one under a lost key (or damaged bytes under it) can never hide openable rows behind it, and stays in the database, counted below.
  const openable = vault.keyIds;
  return deps.workerDb.connection().execute(async (db) => {
    const { rows: lock } = await sql<{ locked: boolean }>`SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended(${SUBJECT_LOCK_KEY}, 0)) AS locked`.execute(db);
    if (!lock[0]?.locked) return { ...outcome, skipped: true };
    try {
      let after = null as { orgId: string; id: string } | null;
      for (let page = 0; page < RESEAL_PAGES; page += 1) {
        const { rows } = await sql<{ org_id: string; id: string; key_id: string; wrapped_key: Buffer }>`
          SELECT org_id, id, key_id, wrapped_key FROM ludy_kernel.subject_key_reseal_due(${current}, ${openable}::text[], ${SUBJECT_RESEAL_LIMIT}::int, ${after?.orgId ?? null}::uuid, ${after?.id ?? null}::uuid)`.execute(db);
        // Rows come in (org, id) order: one batch per org.
        const byOrg = new Map<string, Array<{ id: string; fromKeyId: string; fromWrapped: string; keyId: string; wrapped: string }>>();
        for (const row of rows) {
          try {
            const next = vault.rewrap(row.org_id, row.id, row.key_id, row.wrapped_key);
            const items = byOrg.get(row.org_id) ?? [];
            items.push({ id: row.id, fromKeyId: row.key_id, fromWrapped: Buffer.from(row.wrapped_key).toString('base64'), keyId: next.keyId, wrapped: next.wrapped.toString('base64') });
            byOrg.set(row.org_id, items);
          } catch (error) {
            // The key id only: never the subject, the bytes or what they wrap.
            outcome.failed += 1;
            console.error(`[subject-key-reseal] a subject key under ${row.key_id} did not unwrap`, error instanceof Error ? error.name : typeof error);
          }
        }
        for (const [orgId, items] of byOrg) {
          try {
            const done = await deps.runtime.execute<{ resealed: number; skipped: number }>('kernel.subject_key.reseal', { items }, { actor: SUBJECT_ACTOR, orgId });
            outcome.resealed += done.resealed;
          } catch (error) {
            outcome.failed += items.length;
            console.error(`[subject-key-reseal] org ${createHash('sha256').update(orgId).digest('hex').slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
          }
        }
        const last = rows.at(-1);
        if (!last || rows.length < SUBJECT_RESEAL_LIMIT) break;
        after = { orgId: last.org_id, id: last.id };
      }
      const { rows: counts } = await sql<{ key_id: string; n: string }>`SELECT key_id, n FROM ludy_kernel.subject_key_key_counts()`.execute(db);
      const openableIds = new Set(openable);
      for (const c of counts) {
        if (c.key_id === current) continue;
        outcome.left += Number(c.n);
        if (!openableIds.has(c.key_id)) outcome.unopenable.push({ keyId: c.key_id, count: Number(c.n) });
      }
      outcome.unopenable.sort((a, b) => a.keyId.localeCompare(b.keyId));
      return outcome;
    } finally {
      await sql`SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended(${SUBJECT_LOCK_KEY}, 0))`.execute(db);
    }
  });
}
