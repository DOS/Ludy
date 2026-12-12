// SPDX-License-Identifier: AGPL-3.0-only
// The Inbox card of what an AI coworker asks to do in an Engage line (E4 #3863; ADR-0051 decision 10): the text and the amounts exactly as the AI app sent them, marked as not trusted, who asked, and a plain
// statement that nothing has happened yet. It reads the proposal's stored payload (kernel.inbox.get, `engage`) and renders every value as text, never as markup. Approve and Reject are the page's own buttons.
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Card } from '@ludy/ui/components/card';
import { useFormat } from '../i18n/provider.tsx';
import type { EngageProposalView } from '@ludy/kernel-contract';

// The screen where the thing the AI asked about can be seen, when there is one.
function screenOf(kind: string, fields: readonly { key: string; value: string }[]): { to: 'social' | 'ads' | 'bookings' | 'email'; postId?: string; label: 'engageOpenPost' | 'engageOpenAds' | 'engageOpenBookings' | 'engageOpenEmail' } | null {
  if (kind.startsWith('social.')) {
    const postId = fields.find((f) => f.key === 'postId')?.value;
    return postId ? { to: 'social', postId, label: 'engageOpenPost' } : null;
  }
  if (kind.startsWith('email.')) return { to: 'email', label: 'engageOpenEmail' };
  if (kind.startsWith('ads.')) return { to: 'ads', label: 'engageOpenAds' };
  if (kind.startsWith('crm.booking_')) return { to: 'bookings', label: 'engageOpenBookings' };
  return null;
}

// The words the card has for each kind and each field of the payloads (a key outside them shows as it is).
const KIND_KEYS = [
  'kernel_conversation_reply',
  'kernel_conversation_reply_privately',
  'kernel_conversation_hide',
  'kernel_conversation_follow_up',
  'crm_quote_send',
  'crm_quote_accept',
  'crm_booking_create',
  'crm_booking_move',
  'crm_booking_cancel',
  'crm_booking_zns_remind',
  'crm_order_zns_notify',
  'crm_order_shipment_create',
  'crm_sales_order_deliver',
  'crm_sales_order_cancel',
  'social_post_submit',
  'social_variant_schedule',
  'email_campaign_schedule',
  'ads_launch_stop',
  'ads_pause_all',
  'ads_object_pause',
  'ads_object_archive',
  'ads_budget_lower',
  'ads_schedule_shorten',
  'ads_manage_cancel',
] as const;
const FIELD_KEYS = ['body', 'conversationId', 'lastSeenSeq', 'draftId', 'savedReplyId', 'messageId', 'hidden', 'quoteId', 'version', 'via', 'acceptedOn', 'acceptedVia', 'to', 'eventTypeId', 'partyId', 'bookingId', 'startsAt', 'note', 'timeZone', 'postId', 'variantIds', 'at', 'queue', 'slotAt', 'times', 'launchId', 'slot', 'dailyBudget', 'endOn', 'changeId', 'title', 'assigneePositionId', 'due', 'sendAt', 'orderId', 'lineNo', 'deliveredOn', 'reason', 'shipmentId', 'noticeType', 'quotedFeeVnd', 'codAmountVnd', 'weightGrams', 'serviceTypeId', 'recipientName', 'recipientPhone', 'recipientAddress', 'toDistrictId', 'toWardCode'] as const;
// A time the AI wrote as an ISO instant is shown in the reader's own clock beside what was written, so 09:00Z is not read as 09:00 in Vietnam.
const TIME_KEYS = ['startsAt', 'at', 'slotAt', 'due', 'sendAt'] as const;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
// The words of the `about` lines (a label outside them cannot arrive: the contract's enum is the same list) and of the states a quote and a launch can be in (a state outside them shows as it is).
const ABOUT_KEYS = [
  'channel',
  'contact',
  'customerMessage',
  'guest',
  'guestEmail',
  'eventType',
  'bookingTime',
  'quote',
  'quoteStatus',
  'quoteTotal',
  'party',
  'partyEmail',
  'post',
  'channels',
  'launch',
  'adAccount',
  'launchState',
  'launchBudget',
  'launchEnds',
  'changeKind',
  'changeState',
  'changeTo',
  'assignee',
  'assigneeState',
  'campaign',
  'campaignSubject',
  'campaignState',
  'campaignRevision',
  'campaignAudience',
  'order',
  'carrier',
  'quotedFee',
  'shipmentRecipient',
  'shipmentPhone',
  'shipmentAddress',
  'shipmentCod',
  'shipmentWeight',
  'noticeType',
  'znsConsent',
  'znsCost',
  'campaignTopic',
  'campaignAi',
  'citationState',
] as const satisfies readonly EngageProposalView['about'][number]['label'][];
// A label the contract adds and this list lacks fails the typecheck here, not on a card.
const ABOUT_KEYS_ARE_ALL: EngageProposalView['about'][number]['label'] extends (typeof ABOUT_KEYS)[number] ? true : never = true;
void ABOUT_KEYS_ARE_ALL;
const STATE_KEYS = ['draft', 'sent', 'in_review', 'approved', 'scheduled', 'sending', 'paused', 'accepted', 'declined', 'superseded', 'queued', 'launching', 'live', 'needs_attention', 'stopped', 'failed', 'cancelled', 'applied', 'unclear'] as const;
const CITATION_STATES = ['ok', 'wrong_thread', 'before_send', 'not_customer', 'missing'] as const;
const isCitationState = (value: string): value is (typeof CITATION_STATES)[number] => (CITATION_STATES as readonly string[]).includes(value);
const CHANGE_KINDS = ['resume', 'budget_raise', 'schedule_extend', 'pause', 'archive', 'budget_lower', 'schedule_shorten'] as const;
const SLOT_KEYS = ['campaign', 'ad_set', 'ad_1', 'ad_2', 'ad_3'] as const;
const isSlotKey = (value: string): value is (typeof SLOT_KEYS)[number] => (SLOT_KEYS as readonly string[]).includes(value);
const isChangeKind = (value: string): value is (typeof CHANGE_KINDS)[number] => (CHANGE_KINDS as readonly string[]).includes(value);
const isStateKey = (value: string): value is (typeof STATE_KEYS)[number] => (STATE_KEYS as readonly string[]).includes(value);
const isKindKey = (key: string): key is (typeof KIND_KEYS)[number] => (KIND_KEYS as readonly string[]).includes(key);
const isFieldKey = (key: string): key is (typeof FIELD_KEYS)[number] => (FIELD_KEYS as readonly string[]).includes(key);

export function EngageProposalCard({ engage, kind, status, client, slug }: { engage: EngageProposalView; kind: string; status: string; client: { client: string; host: string } | null; slug: string }) {
  const t = useTranslations('inboxDetail');
  const fmt = useFormat();
  const kindKey = kind.replaceAll('.', '_');
  const screen = screenOf(kind, engage.fields);
  // A booking's current time is shown in the reader's own clock beside the instant, like the proposed time below; a state in words.
  const aboutValue = (a: { label: string; value: string }): string => {
    if (a.label === 'bookingTime' && ISO_INSTANT.test(a.value)) return `${fmt.dateTime(a.value)} (${a.value})`;
    if ((a.label === 'quoteStatus' || a.label === 'launchState' || a.label === 'changeState' || a.label === 'campaignState') && isStateKey(a.value)) return t(`engageAboutValue.${a.value}`);
    // A resume sets no number or day: the part of the ad it would start again, in words.
    if (a.label === 'citationState' && isCitationState(a.value)) return t(`engageAboutValue.citation_${a.value}`);
    if (a.label === 'campaignAi' && a.value === 'yes') return t('engageAboutValue.yes');
    if (a.label === 'changeTo' && isSlotKey(a.value)) return t(`engageAboutValue.slot_${a.value}`);
    if (a.label === 'changeKind' && isChangeKind(a.value)) return t(`engageAboutValue.change_${a.value}`);
    // An archived or paused seat: its state in words, so the approver sees the task cannot be given to it.
    if (a.label === 'assigneeState' && (a.value === 'archived' || a.value === 'paused')) return t(`engageAboutValue.seat_${a.value}`);
    if (a.label === 'noticeType' && (a.value === 'order_confirmed' || a.value === 'order_shipped' || a.value === 'order_delivered')) {
      return t(`engageAboutValue.zns_${a.value}`);
    }
    if (a.label === 'znsConsent') {
      if (a.value.startsWith('proven:')) return t('engageAboutValue.zns_consent_proven', { phone: a.value.slice('proven:'.length) });
      if (a.value === 'unproven') return t('engageAboutValue.zns_consent_unproven');
      if (a.value === 'invalid_phone') return t('engageAboutValue.zns_consent_invalid_phone');
    }
    return a.value;
  };
  return (
    <Card className="block space-y-3 p-4" data-testid="engage-change">
      <p className="text-sm font-medium text-muted-foreground">{t('engageChange')}</p>
      <p className="break-words text-base font-semibold text-foreground">{isKindKey(kindKey) ? t(`engageKinds.${kindKey}`) : kind}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="proposal">{t('engageBadge')}</Badge>
      </div>
      <p className="text-sm text-muted-foreground">{t('engageTainted')}</p>
      {engage.about.length > 0 && (
        <dl className="space-y-2 rounded-md border border-border p-3" data-testid="engage-about">
          {engage.about.filter((a) => (ABOUT_KEYS as readonly string[]).includes(a.label)).map((a) => (
            <div key={a.label}>
              <dt className="text-sm text-muted-foreground">{t(`engageAbout.${a.label}`)}</dt>
              <dd className="whitespace-pre-wrap break-words text-base text-foreground" data-testid={`engage-about-${a.label}`}>
                {aboutValue(a)}
              </dd>
            </div>
          ))}
        </dl>
      )}
      <dl className="space-y-2" data-testid="engage-fields">
        {engage.fields.map((f) => (
          <div key={f.key}>
            <dt className="text-sm text-muted-foreground">{f.key === 'startsAt' && kindKey === 'crm_booking_create' ? t('engageField.bookingStartsAt') : f.key === 'id' && kindKey === 'email_campaign_schedule' ? t('engageField.campaignId') : isFieldKey(f.key) ? t(`engageField.${f.key}`) : f.key}</dt>
            {f.long ? (
              // The text a customer will read: whole, in its own block, with its line breaks, as plain text.
              <dd className="mt-1 whitespace-pre-wrap break-words rounded-md border border-border bg-muted/40 p-3 text-base text-foreground" data-testid={`engage-field-${f.key}`}>
                {f.value}
              </dd>
            ) : (
              <dd className="break-words text-base text-foreground" data-testid={`engage-field-${f.key}`}>
                {(TIME_KEYS as readonly string[]).includes(f.key) && ISO_INSTANT.test(f.value) ? `${fmt.dateTime(f.value)} (${f.value})` : f.key === 'assigneePositionId' && f.value === 'null' ? t('engageField.rootSeat') : f.value}
              </dd>
            )}
          </div>
        ))}
      </dl>
      {kindKey === 'kernel_conversation_follow_up' && (
        // A task is read by every member, and the title is the AI's text: the approver is told before approving, since the title may carry what the customer wrote in a thread other members cannot read (#4370).
        <p className="text-sm text-muted-foreground" data-testid="engage-followup-visible">
          {t('engageFollowUpVisible')}
        </p>
      )}
      {kindKey === 'email_campaign_schedule' && (
        // A send reaches real people and cannot be taken back: the approver is told what approving does and, when the AI named no time, that it goes out as soon as they approve.
        <div className="space-y-1 text-sm text-muted-foreground" data-testid="engage-email-send">
          <p>{t('engageEmailSends')}</p>
          {!engage.fields.some((f) => f.key === 'sendAt') && <p data-testid="engage-email-now">{t('engageEmailNow')}</p>}
        </div>
      )}
      {client && <p className="text-sm text-muted-foreground">{t('engageWhoAsked', { client: client.client, host: client.host })}</p>}
      {/* What is true now: nothing yet while it waits; once decided, what was decided. */}
      <p role="note" className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground">
        {status === 'pending' ? t('engageNothingYet') : status === 'executed' ? t('engageDone') : status === 'rejected' ? t('engageRejected') : t('engageClosed')}
      </p>
      {screen?.to === 'social' && screen.postId && (
        <Link to="/o/$slug/social/$id" params={{ slug, id: screen.postId }} className="inline-flex min-h-11 items-center text-sm text-link hover:underline">
          {t(screen.label)}
        </Link>
      )}
      {screen?.to === 'ads' && (
        <Link to="/o/$slug/ads" params={{ slug }} className="inline-flex min-h-11 items-center text-sm text-link hover:underline">
          {t(screen.label)}
        </Link>
      )}
      {screen?.to === 'email' && (
        <Link to="/o/$slug/email" params={{ slug }} className="inline-flex min-h-11 items-center text-sm text-link hover:underline">
          {t(screen.label)}
        </Link>
      )}
      {screen?.to === 'bookings' && (
        <Link to="/o/$slug/bookings" params={{ slug }} className="inline-flex min-h-11 items-center text-sm text-link hover:underline">
          {t(screen.label)}
        </Link>
      )}
    </Card>
  );
}

// What a member or a viewer sees where an owner or an admin sees the card (L4 of #4160): the kernel gives them no `engage` view (the text an AI app proposed may hold a customer's words and numbers), so the
// page shows this plain card instead of falling back to the invoice layout. It says what it is, who asked, that only owners and admins see and decide it, and what is true now. It reads nothing of the payload.
export function EngageProposalHiddenCard({ status, client }: { status: string; client: { client: string; host: string } | null }) {
  const t = useTranslations('inboxDetail');
  return (
    <Card className="block space-y-3 p-4" data-testid="engage-change-hidden">
      <p className="text-sm font-medium text-muted-foreground">{t('engageChange')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="proposal">{t('engageBadge')}</Badge>
      </div>
      <p className="text-base text-foreground">{t('engageDetailsHidden')}</p>
      {client && <p className="text-sm text-muted-foreground">{t('engageWhoAsked', { client: client.client, host: client.host })}</p>}
      <p role="note" className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground">
        {status === 'pending' ? t('engageHiddenPending') : status === 'executed' ? t('engageHiddenDone') : status === 'rejected' ? t('engageRejected') : t('engageClosed')}
      </p>
    </Card>
  );
}
