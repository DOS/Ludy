// SPDX-License-Identifier: AGPL-3.0-only
// The Inbox card of what an AI coworker asks to do in an Engage line (E4 #3863; ADR-0051 decision 10): the text and the amounts exactly as the AI app sent them, marked as not trusted, who asked, and a plain
// statement that nothing has happened yet. It reads the proposal's stored payload (kernel.inbox.get, `engage`) and renders every value as text, never as markup. Approve and Reject are the page's own buttons.
import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import { Badge } from "@ludy/ui/components/badge";
import { Card } from "@ludy/ui/components/card";
import { useFormat } from "../i18n/provider.tsx";
import {
  CoworkerAttribution,
  type ProposalCoworkerKey,
} from "./proposal-surface.tsx";
import type { EngageProposalView } from "@ludy/kernel-contract";

// The screen where the thing the AI asked about can be seen, when there is one.
function screenOf(
  kind: string,
  fields: readonly { key: string; value: string }[],
): {
  to: "social" | "ads" | "bookings" | "email" | "conversation" | "deal";
  postId?: string;
  threadId?: string;
  dealId?: string;
  label:
    | "engageOpenPost"
    | "engageOpenAds"
    | "engageOpenBookings"
    | "engageOpenEmail"
    | "engageOpenThread"
    | "engageOpenDeal";
} | null {
  if (kind === "crm.retainer_renewal") {
    const dealId = fields.find(
      (f) => f.key === "renewalDealId" && UUID_TEXT.test(f.value),
    )?.value;
    return dealId ? { to: "deal", dealId, label: "engageOpenDeal" } : null;
  }
  if (kind.startsWith("social.")) {
    const postId = fields.find((f) => f.key === "postId")?.value;
    return postId ? { to: "social", postId, label: "engageOpenPost" } : null;
  }
  if (kind === "email.reply_suppress" || kind === "crm.sales_order_create_direct" || kind === "crm.order_payment_link_send") {
    const threadId = fields.find(
      (f) => f.key === "conversationId" && UUID_TEXT.test(f.value),
    )?.value;
    if (threadId) return { to: "conversation", threadId, label: "engageOpenThread" };
    return kind === "email.reply_suppress" ? { to: "email", label: "engageOpenEmail" } : null;
  }
  if (kind.startsWith("email."))
    return { to: "email", label: "engageOpenEmail" };
  if (kind.startsWith("ads.")) return { to: "ads", label: "engageOpenAds" };
  if (
    kind.startsWith("crm.booking_") ||
    kind === "crm.event_type_create" ||
    kind === "crm.group_session_waitlist_offer_send"
  )
    return { to: "bookings", label: "engageOpenBookings" };
  return null;
}

// The words the card has for each kind and each field of the payloads (a key outside them shows as it is).
const KIND_KEYS = [
  "kernel_conversation_reply",
  "kernel_conversation_reply_privately",
  "kernel_conversation_hide",
  "kernel_conversation_follow_up",
  "kernel_conversation_request_info",
  "kernel_party_fill_contact",
  "kernel_zalo_broadcast_send",
  "crm_quote_send",
  "crm_quote_accept",
  "crm_event_type_create",
  "crm_booking_create",
  "crm_booking_move",
  "crm_booking_cancel",
  "crm_booking_rebook_invite",
  "crm_booking_deposit_reminder_send",
  "crm_booking_zns_remind",
  "crm_order_zns_notify",
  "crm_whatsapp_template_send",
  "crm_order_shipment_create",
  "crm_sales_order_create_direct",
  "crm_sales_order_confirm",
  "crm_sales_order_deliver",
  "crm_sales_order_cancel",
  "crm_order_payment_link_send",
  "crm_custom_field_fill",
  "crm_retainer_renewal",
  "crm_service_pack_renewal_send",
  "crm_group_session_waitlist_offer_send",
  "crm_gift_card_expiry_reminder_send",
  "crm_affiliate_settlement_notice_send",
  "crm_lifecycle_reminder_send",
  "crm_restock_waitlist_notice_send",
  "social_post_submit",
  "social_variant_schedule",
  "social_occasion_pack_apply",
  "email_campaign_schedule",
  "email_contact_invite",
  "email_reply_suppress",
  "email_sequence_create",
  "email_sequence_pause",
  "email_campaign_pause",
  "ads_launch_stop",
  "ads_pause_all",
  "ads_object_pause",
  "ads_object_archive",
  "ads_budget_lower",
  "ads_schedule_shorten",
  "ads_manage_cancel",
  "ads_conversion_action",
  "finance_einvoice_draft_create",
  "finance_payment_reminder_send",
  "sign_envelope_draft_create",
] as const;
const FIELD_KEYS = [
  "body",
  "conversationId",
  "lastSeenSeq",
  "draftId",
  "savedReplyId",
  "citedItemIds",
  "messageId",
  "hidden",
  "quoteId",
  "version",
  "via",
  "acceptedOn",
  "acceptedVia",
  "to",
  "eventTypeId",
  "partyId",
  "topicId",
  "bookingId",
  "startsAt",
  "note",
  "timeZone",
  "postId",
  "variantIds",
  "at",
  "queue",
  "slotAt",
  "times",
  "launchId",
  "slot",
  "dailyBudget",
  "endOn",
  "changeId",
  "title",
  "assigneePositionId",
  "due",
  "sendAt",
  "orderId",
  "message",
  "lineNo",
  "quantity",
  "deliveredOn",
  "reason",
  "shipmentId",
  "noticeType",
  "idempotencyKey",
  "templateId",
  "sourceEnvelopeId",
  "sourceFileId",
  "sourceKind",
  "sourceId",
  "renewalBrief",
  "relationshipKind",
  "expiresAt",
  "routingMode",
  "allowDelegation",
  "recipients",
  "mergeValues",
  "contractValue",
  "quotedFeeVnd",
  "codAmountVnd",
  "weightGrams",
  "serviceTypeId",
  "recipientName",
  "recipientPhone",
  "recipientAddress",
  "buyerName",
  "buyerPhone",
  "buyerAddress",
  "buyerEmail",
  "orderDate",
  "dealId",
  "currency",
  "lines",
  "citedMessageId",
  "toDistrictId",
  "toWardCode",
  "email",
  "phone",
  "broadcastId",
  "revision",
  "occasion",
  "on",
  "postIds",
  "notes",
  "ideas",
  "slug",
  "durationMin",
  "minNoticeMin",
  "horizonDays",
  "locationKind",
  "locationValue",
  "description",
  "campaignId",
  "sequenceId",
  "detector",
  "name",
  "triggerKind",
  "triggerConfig",
  "stopOnReply",
  "stopOnUnsubscribe",
  "utmEnabled",
  "utmSource",
  "utmMedium",
  "utmCampaign",
  "utmContent",
  "steps",
  "entityType",
  "entityId",
  "values",
  "retainerId",
  "cycleId",
  "renewalDealId",
  "cadence",
  "renewalDate",
  "validUntil",
  "checkinDraft",
  "aiOrigin",
  "packId",
  "registrationId",
  "giftCardId",
  "affiliatePartnerId",
  "statementMonth",
  "expectedNetPayableVnd",
  "kind",
  "cycleKey",
  "dueOn",
  "quotePresetId",
  "sourceOrderId",
  "promoCodeId",
  "checkoutSlug",
  "locale",
  "waitlistId",
  "subject",
  "createQuote",
  "destinationId",
  "action",
  "triggerSalesOrderPaid",
  "triggerDealWon",
  "triggerBookingScheduled",
  "legalEntityId",
  "date",
  "saleDate",
  "lateReason",
  "seriesId",
  "buyer",
  "level",
  "lang",
  "greeting",
  "lead",
  "closing",
  "stage",
  "channel",
  "payToId",
  "invoiceKey",
  "expectedRecipientEmail",
] as const;
// A time the AI wrote as an ISO instant is shown in the reader's own clock beside what was written, so 09:00Z is not read as 09:00 in Vietnam.
const TIME_KEYS = ["startsAt", "at", "slotAt", "due", "sendAt"] as const;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
// The words of the `about` lines (a label outside them cannot arrive: the contract's enum is the same list) and of the states a quote and a launch can be in (a state outside them shows as it is).
const ABOUT_KEYS = [
  "requiresDiscountApproval",
  "channel",
  "contact",
  "customerMessage",
  "guest",
  "guestEmail",
  "eventType",
  "bookingLink",
  "bookingTime",
  "quote",
  "quoteStatus",
  "quoteTotal",
  "party",
  "partyEmail",
  "post",
  "channels",
  "launch",
  "adAccount",
  "launchState",
  "launchBudget",
  "launchEnds",
  "changeKind",
  "changeState",
  "changeTo",
  "assignee",
  "assigneeState",
  "campaign",
  "campaignSubject",
  "campaignState",
  "campaignRevision",
  "campaignAudience",
  "order",
  "carrier",
  "quotedFee",
  "shipmentRecipient",
  "shipmentPhone",
  "shipmentAddress",
  "shipmentCod",
  "shipmentWeight",
  "noticeType",
  "znsConsent",
  "znsCost",
  "whatsappNoticeType",
  "whatsappTemplate",
  "whatsappTemplatePreview",
  "whatsappConsent",
  "whatsappPayment",
  "whatsappCost",
  "campaignTopic",
  "campaignAi",
  "sequenceName",
  "sequenceState",
  "sequenceStepCount",
  "citationState",
  "recipientMismatch",
  "conversationMoved",
  "targetComment",
  "contactEmailTrust",
  "contactPhoneTrust",
  "threadLinkState",
  "fillEvidence",
  "zaloBroadcastText",
  "zaloBroadcastImage",
  "zaloBroadcastButton",
  "zaloBroadcastAudience",
  "zaloBroadcastCost",
  "zaloBroadcastCap",
  "zaloBroadcastCooldown",
  "packPosts",
  "packNotes",
  "packIdeas",
  "shareInfoTitle",
  "shareInfoSubtitle",
  "suppressionDetector",
  "itemFiguresCheck",
  "stockPromiseFlag",
  "orderItems",
  "orderTotal",
  "orderStockLinks",
  "customFieldTarget",
  "customFieldUpdates",
  "paymentStatus",
  "paymentCode",
  "retainerTitle",
  "retainerCadence",
  "renewalDate",
  "renewalDeal",
  "renewalLines",
  "renewalCheckin",
  "servicePack",
  "servicePackRemaining",
  "servicePackExpiresAt",
  "groupSession",
  "groupSessionStartsAt",
  "groupSessionCapacity",
  "giftCard",
  "giftCardBalance",
  "giftCardExpiresAt",
  "affiliatePartner",
  "statementMonth",
  "lifecycleKind",
  "dueOn",
  "product",
  "promoCode",
  "checkoutPath",
  "restockItem",
  "restockPage",
  "restockWaitlistStatus",
  "conversionDestination",
  "conversionPlatform",
  "conversionStatus",
  "conversionFailures",
  "title",
  "template",
  "sourceEnvelope",
  "amount",
  "renewalBrief",
] as const satisfies readonly EngageProposalView["about"][number]["label"][];
// A label the contract adds and this list lacks fails the typecheck here, not on a card.
const ABOUT_KEYS_ARE_ALL: EngageProposalView["about"][number]["label"] extends (typeof ABOUT_KEYS)[number]
  ? true
  : never = true;
void ABOUT_KEYS_ARE_ALL;
const STATE_KEYS = [
  "draft",
  "sent",
  "in_review",
  "pending_approval",
  "approved",
  "scheduled",
  "sending",
  "active",
  "paused",
  "archived",
  "accepted",
  "declined",
  "superseded",
  "queued",
  "launching",
  "live",
  "needs_attention",
  "stopped",
  "failed",
  "cancelled",
  "waiting",
  "notified",
  "erased",
  "applied",
  "unclear",
] as const;
const PACK_POST_STATES = [
  "draft",
  "scheduled",
  "publishing",
  "published",
  "partially_published",
  "failed",
  "cancelled",
  "archived",
] as const;
type PackPostState = (typeof PACK_POST_STATES)[number];
const isPackPostState = (value: string): value is PackPostState =>
  (PACK_POST_STATES as readonly string[]).includes(value);
// Backward compatibility for any packPosts preview line rendered from pre-#8435 Vietnamese state labels.
const LEGACY_PACK_POST_STATES = new Map<string, PackPostState>([
  ["nháp", "draft"],
  ["đã lên lịch", "scheduled"],
  ["đang đăng", "publishing"],
  ["đã đăng", "published"],
  ["đã đăng một phần", "partially_published"],
  ["lỗi", "failed"],
  ["đã hủy", "cancelled"],
  ["đã lưu trữ", "archived"],
]);
const PACK_POST_LINE = /^(• .+) \[([^[\]]+)\]$/;
const CITATION_STATES = [
  "ok",
  "wrong_thread",
  "linked_by_app",
  "before_send",
  "not_customer",
  "missing",
] as const;
const isCitationState = (
  value: string,
): value is (typeof CITATION_STATES)[number] =>
  (CITATION_STATES as readonly string[]).includes(value);
const THREAD_LINK_STATES = [
  "person",
  "grant",
  "unlinked",
  "other_party",
] as const;
const isThreadLinkState = (
  value: string,
): value is (typeof THREAD_LINK_STATES)[number] =>
  (THREAD_LINK_STATES as readonly string[]).includes(value);
const FILL_EVIDENCE_STATES = ["matched", "missing", "thread_missing"] as const;
const isFillEvidenceState = (
  value: string,
): value is (typeof FILL_EVIDENCE_STATES)[number] =>
  (FILL_EVIDENCE_STATES as readonly string[]).includes(value);
const CHANGE_KINDS = [
  "resume",
  "budget_raise",
  "schedule_extend",
  "pause",
  "archive",
  "budget_lower",
  "schedule_shorten",
] as const;
const SLOT_KEYS = ["campaign", "ad_set", "ad_1", "ad_2", "ad_3"] as const;
const isSlotKey = (value: string): value is (typeof SLOT_KEYS)[number] =>
  (SLOT_KEYS as readonly string[]).includes(value);
const isChangeKind = (value: string): value is (typeof CHANGE_KINDS)[number] =>
  (CHANGE_KINDS as readonly string[]).includes(value);
const isStateKey = (value: string): value is (typeof STATE_KEYS)[number] =>
  (STATE_KEYS as readonly string[]).includes(value);
const isKindKey = (key: string): key is (typeof KIND_KEYS)[number] =>
  (KIND_KEYS as readonly string[]).includes(key);
const isFieldKey = (key: string): key is (typeof FIELD_KEYS)[number] =>
  (FIELD_KEYS as readonly string[]).includes(key);

// The primary button of the approval page names the act of each kind (a message, a pickup, a booking), not one verb for all (#8200). A kind without words keeps the generic verb.
// The note of a reply on a thread that has moved on; the disabled approve button points at it (aria-describedby), so a screen reader says why it is off.
export const ENGAGE_MOVED_NOTE_ID = "engage-conversation-moved-note";
// Red-flag note for ungrounded price/stock figures or stock-availability promises (#6821); referenced by aria-describedby on the disabled Approve button.
export const ENGAGE_ITEM_FLAG_NOTE_ID = "engage-item-flag-note";

export function isEngageItemFlagged(
  about: readonly { label: string; value: string }[],
): boolean {
  return about.some(
    (a) =>
      (a.label === "itemFiguresCheck" &&
        (a.value.startsWith("mismatch:") || a.value === "missing_source")) ||
      a.label === "stockPromiseFlag",
  );
}

export const engageApproveKey = (
  kind: string,
): "approveEngage" | `engageApprove.${(typeof KIND_KEYS)[number]}` => {
  const key = kind.replaceAll(".", "_");
  return isKindKey(key) ? `engageApprove.${key}` : "approveEngage";
};

// Amounts, ids and yes/no values the AI sent as text, shown as a person reads them (#8200). The text is still the stored one: only its look changes, never a number (money is formatted from the decimal string, no arithmetic).
const DECIMAL_TEXT = /^-?\d+(\.\d+)?$/;
const UUID_TEXT =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// An amount in the about lines is "<decimal> <ISO currency>" (or a bare decimal, in dong).
// A server-owned quote line may carry the instant it was quoted after the amount: "<decimal> VND (<instant>)"; the instant stays as written.
const ABOUT_AMOUNT = /^(-?\d+(?:\.\d+)?)(?: ([A-Z]{3}))?(?: (\(.*\)))?$/;
const ABOUT_MONEY_LABELS = [
  "quoteTotal",
  "orderTotal",
  "quotedFee",
  "launchBudget",
  "changeTo",
  "shipmentCod",
  "zaloBroadcastCost",
  "zaloBroadcastCap",
  "whatsappCost",
  "giftCardBalance",
  "amount",
] as const;
// Payload fields that hold an amount: the Vietnamese-dong ones by name, and the ads budget in the currency of the launch the about block names.
const DONG_FIELDS = ["quotedFeeVnd", "codAmountVnd", "expectedNetPayableVnd"] as const;
const BOOLEAN_FIELDS = [
  "hidden",
  "queue",
  "stopOnReply",
  "stopOnUnsubscribe",
  "utmEnabled",
  "createQuote",
  "triggerSalesOrderPaid",
  "triggerDealWon",
  "triggerBookingScheduled",
  "confirm",
  "aiLead",
  "aiClosing",
] as const;
// A payload id is not shown when the about block already names the record it points to (by name, number or time); one the about block does not name stays, so the approver never loses what they approve.
const ID_FIELD_ABOUT: Readonly<Record<string, readonly string[]>> = {
  conversationId: ["contact", "channel", "customerMessage"],
  messageId: ["contact", "channel", "customerMessage", "targetComment", "citationState"],
  citedMessageId: ["customerMessage", "citationState"],
  // A draft has no number yet, so the quote line may be missing; its state line is always there.
  quoteId: ["quote", "quoteStatus"],
  bookingId: ["guest", "eventType", "bookingTime"],
  partyId: ["party"],
  topicId: ["campaignTopic"],
  eventTypeId: ["eventType"],
  postId: ["post"],
  launchId: ["launch"],
  changeId: ["changeKind"],
  orderId: ["order"],
  assigneePositionId: ["assignee"],
  broadcastId: ["zaloBroadcastText", "zaloBroadcastCost"],
  campaignId: ["campaign"],
  entityId: ["party", "customFieldTarget"],
  id: ["campaign", "sequenceName"],
  retainerId: ["retainerTitle"],
  cycleId: ["retainerTitle", "renewalDate"],
  renewalDealId: ["renewalDeal"],
  packId: ["servicePack"],
  registrationId: ["guest", "groupSession"],
  giftCardId: ["giftCard"],
  affiliatePartnerId: ["affiliatePartner"],
  waitlistId: ["restockItem"],
  destinationId: ["conversionDestination"],
};
// Opaque references no person reads (a draft, a saved reply): never shown as a UUID.
const OPAQUE_ID_FIELDS = ["draftId", "savedReplyId", "legalEntityId", "seriesId", "payToId"] as const;
const isIdList = (value: string): boolean => {
  try {
    const list: unknown = JSON.parse(value);
    return (
      Array.isArray(list) &&
      list.every((v) => typeof v === "string" && UUID_TEXT.test(v))
    );
  } catch {
    return false;
  }
};
// The `times` of a schedule ask: [{ variantId, at }]; the instants in order, or null when it is not that shape.
const timesOf = (value: string): string[] | null => {
  try {
    const list: unknown = JSON.parse(value);
    if (!Array.isArray(list)) return null;
    const out: string[] = [];
    for (const entry of list) {
      if (
        typeof entry !== "object" ||
        entry === null ||
        typeof (entry as { at?: unknown }).at !== "string"
      )
        return null;
      out.push((entry as { at: string }).at);
    }
    return out;
  } catch {
    return null;
  }
};
const isBooleanText = (value: string): boolean =>
  value === "true" || value === "false";

export type EngageProposalClient = {
  client: string;
  host: string;
  coworker?: ProposalCoworkerKey | null | undefined;
};

type OrderStockLinkEntry =
  | { line: number; status: "ok"; code: string; name: string; unit: string }
  | {
      line: number;
      status: "unit_mismatch";
      code: string;
      name: string;
      unit: string;
      lineUnit: string;
    }
  | { line: number; status: "invalid" };

function parseOrderStockLinks(raw: string | undefined): Map<number, OrderStockLinkEntry> {
  const out = new Map<number, OrderStockLinkEntry>();
  if (!raw) return out;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return out;
    for (const entry of parsed) {
      if (typeof entry !== "object" || entry === null) continue;
      const row = entry as Record<string, unknown>;
      if (typeof row.line !== "number" || !Number.isInteger(row.line) || row.line < 1) continue;
      if (
        row.status === "ok" &&
        typeof row.code === "string" &&
        typeof row.name === "string" &&
        typeof row.unit === "string"
      ) {
        out.set(row.line, {
          line: row.line,
          status: "ok",
          code: row.code,
          name: row.name,
          unit: row.unit,
        });
      } else if (
        row.status === "unit_mismatch" &&
        typeof row.code === "string" &&
        typeof row.name === "string" &&
        typeof row.unit === "string" &&
        typeof row.lineUnit === "string"
      ) {
        out.set(row.line, {
          line: row.line,
          status: "unit_mismatch",
          code: row.code,
          name: row.name,
          unit: row.unit,
          lineUnit: row.lineUnit,
        });
      } else if (row.status === "invalid") {
        out.set(row.line, { line: row.line, status: "invalid" });
      }
    }
  } catch {
    return out;
  }
  return out;
}

export function EngageProposalCard({
  engage,
  kind,
  status,
  superseded = false,
  client,
  slug,
}: {
  engage: EngageProposalView;
  kind: string;
  status: string;
  superseded?: boolean;
  client: EngageProposalClient | null;
  slug: string;
}) {
  const t = useTranslations("inboxDetail");
  const fmt = useFormat();
  const coworker = client?.coworker ?? null;
  const kindKey = kind.replaceAll(".", "_");
  const screen = screenOf(kind, engage.fields);
  const aboutLabels = new Set<string>(engage.about.map((a) => a.label));
  // The currency of an ads budget is the launch's own, from the about block; dong when it names none.
  const budgetCurrency =
    ABOUT_AMOUNT.exec(
      engage.about.find((a) => a.label === "launchBudget")?.value ?? "",
    )?.[2] ?? "VND";
  const orderCurrency =
    ABOUT_AMOUNT.exec(
      engage.about.find((a) => a.label === "orderTotal")?.value ?? "",
    )?.[2] ??
    engage.fields.find((f) => f.key === "currency")?.value ??
    "VND";
  const orderStockLinksByLine = parseOrderStockLinks(
    engage.about.find((a) => a.label === "orderStockLinks")?.value,
  );
  const hasOrderStockLinkIssue = (() => {
    if (kindKey !== "crm_sales_order_create_direct" || status !== "pending") return false;
    for (const link of orderStockLinksByLine.values()) {
      if (link.status !== "ok") return true;
    }
    const linesField = engage.fields.find((f) => f.key === "lines")?.value;
    if (!linesField) return false;
    try {
      const parsed: unknown = JSON.parse(linesField);
      if (!Array.isArray(parsed)) return false;
      for (let i = 0; i < parsed.length; i += 1) {
        const entry = parsed[i];
        if (typeof entry !== "object" || entry === null) continue;
        const stockId = (entry as Record<string, unknown>).stockItemId;
        if (typeof stockId === "string" && stockId.trim() !== "") {
          const link = orderStockLinksByLine.get(i + 1);
          if (!link || link.status !== "ok") return true;
        }
      }
    } catch {
      return false;
    }
    return false;
  })();
  const hiddenId = (f: { key: string; value: string }): boolean => {
    if (f.key === "detector" && aboutLabels.has("suppressionDetector"))
      return true;
    if (
      kindKey === "crm_retainer_renewal" &&
      ((f.key === "cadence" && aboutLabels.has("retainerCadence")) ||
        (f.key === "renewalDate" && aboutLabels.has("renewalDate")) ||
        (f.key === "checkinDraft" && aboutLabels.has("renewalCheckin")))
    )
      return true;
    // Server-resolved customFieldUpdates shows field name, type, [PII] tag, value diff, warnings, and citation;
    // hide raw JSON `values` (with raw field UUIDs) only when customFieldUpdates is present so no write is ever hidden.
    if (
      f.key === "values" &&
      kindKey === "crm_custom_field_fill" &&
      aboutLabels.has("customFieldUpdates")
    )
      return true;
    if (f.key === "citedItemIds" && isIdList(f.value)) return true;
    if ((OPAQUE_ID_FIELDS as readonly string[]).includes(f.key))
      return UUID_TEXT.test(f.value);
    const named = ID_FIELD_ABOUT[f.key];
    if (!named || !named.some((label) => aboutLabels.has(label))) return false;
    return UUID_TEXT.test(f.value);
  };
  const fieldValue = (f: { key: string; value: string }): string => {
    if (f.key === "detector" && (f.value === "keyword" || f.value === "ai"))
      return t(`engageAboutValue.suppression_detector_${f.value}`);
    if (
      f.key === "cadence" &&
      (f.value === "monthly" || f.value === "quarterly" || f.value === "annual")
    )
      return t(`engageAboutValue.retainer_cadence_${f.value}`);
    if (
      f.key === "aiOrigin" &&
      (f.value === "ai" || f.value === "deterministic")
    )
      return f.value === "ai"
        ? t("engageAboutValue.retainer_origin_ai")
        : t("engageAboutValue.retainer_origin_deterministic");
    if (
      f.key === "triggerKind" &&
      (f.value === "topic_subscribed" ||
        f.value === "tag_added" ||
        f.value === "deal_won" ||
        f.value === "deal_lost" ||
        f.value === "manual_api")
    ) {
      return t(`engageAboutValue.sequence_trigger_${f.value}`);
    }
    if (
      (TIME_KEYS as readonly string[]).includes(f.key) &&
      ISO_INSTANT.test(f.value)
    )
      return `${fmt.dateTime(f.value)} (${f.value})`;
    // The channels of a post: a count beside the names the about block lists, so a list the names do not match is seen, never a row of UUIDs.
    if (
      f.key === "variantIds" &&
      aboutLabels.has("channels") &&
      isIdList(f.value)
    )
      return t("engageField.variantCount", {
        count: (JSON.parse(f.value) as unknown[]).length,
      });
    // A shipment quote id says the shipment reuses the fee quote already fetched (a new record otherwise): said in words, not as a UUID.
    if (f.key === "shipmentId" && UUID_TEXT.test(f.value))
      return t("engageField.shipmentReused");
    // A time per channel: the times in the reader's clock, never the variant ids; the channels are the about block's.
    if (f.key === "times") {
      const list = timesOf(f.value);
      if (list)
        return list
          .map((at) =>
            ISO_INSTANT.test(at) ? `${fmt.dateTime(at)} (${at})` : at,
          )
          .join("\n");
    }
    if (f.key === "assigneePositionId" && f.value === "null")
      return t("engageField.rootSeat");
    if (
      (DONG_FIELDS as readonly string[]).includes(f.key) &&
      DECIMAL_TEXT.test(f.value)
    )
      return fmt.money(f.value, "VND");
    if (f.key === "dailyBudget" && DECIMAL_TEXT.test(f.value))
      return fmt.money(f.value, budgetCurrency);
    if (f.key === "buyer" && kindKey === "finance_einvoice_draft_create") {
      try {
        const parsed: unknown = JSON.parse(f.value);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const row = parsed as Record<string, unknown>;
          const parts = [
            typeof row.name === "string" ? row.name.trim() : "",
            typeof row.taxCode === "string" ? row.taxCode.trim() : "",
            typeof row.email === "string" ? row.email.trim() : "",
            typeof row.address === "string" ? row.address.trim() : "",
          ].filter((part) => part.length > 0);
          if (parts.length > 0) return parts.join(" · ");
        }
      } catch {
        // Fall through to raw stored string when payload is not valid JSON.
      }
    }
    if (f.key === "recipients" && kindKey === "sign_envelope_draft_create") {
      try {
        const parsed: unknown = JSON.parse(f.value);
        if (Array.isArray(parsed)) {
          const lines = parsed
            .map((entry) => {
              if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "";
              const r = entry as Record<string, unknown>;
              const role = typeof r.roleLabel === "string" && r.roleLabel.trim()
                ? r.roleLabel.trim()
                : typeof r.roleKey === "string" ? r.roleKey.trim() : "";
              const name = typeof r.name === "string" ? r.name.trim() : "";
              const email = typeof r.email === "string" ? r.email.trim() : "";
              const mode = typeof r.deliveryMode === "string" ? r.deliveryMode.trim() : "";
              return [role, name, email, mode].filter(Boolean).join(" · ");
            })
            .filter(Boolean);
          if (lines.length > 0) return lines.join("\n");
        }
      } catch {
        // Fall through to raw stored string when payload is not valid JSON.
      }
    }
    if (f.key === "mergeValues" && kindKey === "sign_envelope_draft_create") {
      try {
        const parsed: unknown = JSON.parse(f.value);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const lines = Object.entries(parsed as Record<string, unknown>)
            .filter(([, v]) => typeof v === "string")
            .map(([k, v]) => `${k}: ${String(v)}`);
          if (lines.length > 0) return lines.join("\n");
        }
      } catch {
        // Fall through to raw stored string when payload is not valid JSON.
      }
    }
    if (
      f.key === "lines" &&
      (kindKey === "crm_sales_order_create_direct" ||
        kindKey === "crm_retainer_renewal" ||
        kindKey === "finance_einvoice_draft_create")
    ) {
      try {
        const parsed: unknown = JSON.parse(f.value);
        if (Array.isArray(parsed)) {
          return parsed
            .map((entry, idx) => {
              if (typeof entry !== "object" || entry === null) return String(entry);
              const row = entry as Record<string, unknown>;
              const desc = typeof row.description === "string" ? row.description : "";
              if (row.kind === "text") return `• ${desc}`;
              const qty = typeof row.quantity === "string" ? row.quantity : "";
              const unit = typeof row.unit === "string" && row.unit.trim() !== "" ? ` ${row.unit.trim()}` : "";
              const priceRaw = typeof row.unitPrice === "string" ? row.unitPrice : "";
              const price = DECIMAL_TEXT.test(priceRaw) ? fmt.money(priceRaw, orderCurrency) : priceRaw;
              const discount =
                typeof row.discountPercent === "string" &&
                row.discountPercent.trim() !== "" &&
                !/^0+(?:\.0+)?$/.test(row.discountPercent.trim())
                  ? ` (-${row.discountPercent.trim()}%)`
                  : "";
              const vat = typeof row.vatRate === "string" && row.vatRate.trim() !== "" ? ` · ${row.vatRate.trim()}` : "";
              const hasStockId =
                kindKey === "crm_sales_order_create_direct" &&
                typeof row.stockItemId === "string" &&
                row.stockItemId.trim() !== "";
              let stock = "";
              if (hasStockId) {
                const resolved = orderStockLinksByLine.get(idx + 1);
                if (resolved?.status === "ok") {
                  stock = ` · ${t("engageField.stockResolved", { sku: resolved.code, name: resolved.name, unit: resolved.unit })}`;
                } else if (resolved?.status === "unit_mismatch") {
                  stock = ` · ${t("engageField.stockUnitMismatch", { sku: resolved.code, name: resolved.name, stockUnit: resolved.unit, lineUnit: resolved.lineUnit })}`;
                } else {
                  stock = ` · ${t("engageField.stockUnresolved")}`;
                }
              }
              const head = qty ? `${qty}${unit} × ${desc}` : desc;
              return `${head}${price ? ` · ${price}` : ""}${discount}${vat}${stock}`;
            })
            .join("\n");
        }
      } catch {
        // Fall through to raw stored string when payload is not valid JSON.
      }
    }
    if (
      (BOOLEAN_FIELDS as readonly string[]).includes(f.key) &&
      isBooleanText(f.value)
    )
      return f.key === "hidden"
        ? t(`engageAboutValue.hidden_${f.value as "true" | "false"}`)
        : t(
            f.value === "true" ? "engageAboutValue.yes" : "engageAboutValue.no",
          );
    return f.value;
  };
  const mismatch = aboutLabels.has("recipientMismatch");
  const discountAbove = engage.about.find(
    (a) => a.label === "requiresDiscountApproval",
  )?.value;
  const unverifiedEmail = engage.about.some(
    (a) => a.label === "contactEmailTrust" && a.value === "unverified",
  );
  const unverifiedPhone = engage.about.some(
    (a) => a.label === "contactPhoneTrust" && a.value === "unverified",
  );
  // Only a proposal still waiting can be refused for it: once sent, rejected or closed the thread has moved on by design (the reply itself is the newer message).
  const moved = status === "pending" && aboutLabels.has("conversationMoved");
  const itemCheckEntry = engage.about.find(
    (a) => a.label === "itemFiguresCheck",
  );
  const itemMismatchTokens = itemCheckEntry?.value.startsWith("mismatch:")
    ? itemCheckEntry.value.slice("mismatch:".length).trim()
    : null;
  const itemMissingSource = itemCheckEntry?.value === "missing_source";
  const stockPromisePhrase =
    engage.about.find((a) => a.label === "stockPromiseFlag")?.value ?? null;
  const itemFlagged =
    status === "pending" &&
    (itemMismatchTokens !== null ||
      itemMissingSource ||
      stockPromisePhrase !== null);
  const threadId = engage.fields.find(
    (f) => f.key === "conversationId" && UUID_TEXT.test(f.value),
  )?.value;
  const shownFields = engage.fields.filter((f) => !hiddenId(f));
  const shownAbout = engage.about.filter(
    (a) =>
      a.label !== "recipientMismatch" &&
      a.label !== "requiresDiscountApproval" &&
      a.label !== "conversationMoved" &&
      a.label !== "contactEmailTrust" &&
      a.label !== "contactPhoneTrust" &&
      a.label !== "stockPromiseFlag" &&
      a.label !== "orderStockLinks" &&
      !(
        a.label === "itemFiguresCheck" &&
        (a.value.startsWith("mismatch:") || a.value === "missing_source")
      ) &&
      (ABOUT_KEYS as readonly string[]).includes(a.label),
  );
  // A booking's current time is shown in the reader's own clock beside the instant, like the proposed time below; a state in words.
  const aboutValue = (a: { label: string; value: string }): string => {
    if ((ABOUT_MONEY_LABELS as readonly string[]).includes(a.label)) {
      const amount = ABOUT_AMOUNT.exec(a.value);
      if (amount)
        return [fmt.money(amount[1], amount[2] ?? "VND"), amount[3]]
          .filter(Boolean)
          .join(" ");
    }
    if (
      (a.label === "bookingTime" || a.label === "zaloBroadcastCooldown") &&
      ISO_INSTANT.test(a.value)
    )
      return `${fmt.dateTime(a.value)} (${a.value})`;
    if (
      (a.label === "quoteStatus" ||
        a.label === "launchState" ||
        a.label === "changeState" ||
        a.label === "campaignState" ||
        a.label === "sequenceState" ||
        a.label === "restockWaitlistStatus") &&
      isStateKey(a.value)
    )
      return t(`engageAboutValue.${a.value}`);
    // A resume sets no number or day: the part of the ad it would start again, in words.
    if (a.label === "citationState" && isCitationState(a.value))
      return t(`engageAboutValue.citation_${a.value}`);
    if (a.label === "threadLinkState" && isThreadLinkState(a.value))
      return t(`engageAboutValue.thread_link_${a.value}`);
    if (a.label === "fillEvidence" && isFillEvidenceState(a.value))
      return t(`engageAboutValue.fill_evidence_${a.value}`);
    if (a.label === "campaignAi" && a.value === "yes")
      return t("engageAboutValue.yes");
    if (a.label === "changeTo" && isSlotKey(a.value))
      return t(`engageAboutValue.slot_${a.value}`);
    if (a.label === "changeKind" && isChangeKind(a.value))
      return t(`engageAboutValue.change_${a.value}`);
    // An archived or paused seat: its state in words, so the approver sees the task cannot be given to it.
    if (
      a.label === "assigneeState" &&
      (a.value === "archived" || a.value === "paused")
    )
      return t(`engageAboutValue.seat_${a.value}`);
    if (
      a.label === "noticeType" &&
      (a.value === "order_confirmed" ||
        a.value === "order_shipped" ||
        a.value === "order_delivered")
    ) {
      return t(`engageAboutValue.zns_${a.value}`);
    }
    if (a.label === "znsConsent") {
      if (a.value.startsWith("proven:"))
        return t("engageAboutValue.zns_consent_proven", {
          phone: a.value.slice("proven:".length),
        });
      if (a.value === "unproven")
        return t("engageAboutValue.zns_consent_unproven");
      if (a.value === "invalid_phone")
        return t("engageAboutValue.zns_consent_invalid_phone");
    }
    if (
      a.label === "whatsappNoticeType" &&
      (a.value === "booking_confirmation" ||
        a.value === "booking_reminder" ||
        a.value === "order_confirmation" ||
        a.value === "payment_receipt")
    ) {
      return t(`engageAboutValue.whatsapp_${a.value}`);
    }
    if (a.label === "whatsappConsent") {
      if (a.value.startsWith("proven:"))
        return t("engageAboutValue.whatsapp_consent_proven", {
          phone: a.value.slice("proven:".length),
        });
      if (a.value === "revoked")
        return t("engageAboutValue.whatsapp_consent_revoked");
      if (a.value === "unproven")
        return t("engageAboutValue.whatsapp_consent_unproven");
      if (a.value === "invalid_phone")
        return t("engageAboutValue.whatsapp_consent_invalid_phone");
    }
    if (a.label === "whatsappPayment") {
      if (a.value === "unrecorded")
        return t("engageAboutValue.whatsapp_payment_unrecorded");
    }
    if (
      a.label === "retainerCadence" &&
      (a.value === "monthly" || a.value === "quarterly" || a.value === "annual")
    ) {
      return t(`engageAboutValue.retainer_cadence_${a.value}`);
    }
    if (
      a.label === "suppressionDetector" &&
      (a.value === "keyword" || a.value === "ai")
    ) {
      return t(`engageAboutValue.suppression_detector_${a.value}`);
    }
    if (a.label === "itemFiguresCheck" && a.value.startsWith("verified:")) {
      const rest = a.value.slice("verified:".length);
      const sep = rest.indexOf(":");
      const count = Number(sep === -1 ? rest : rest.slice(0, sep));
      const items = sep === -1 ? "" : rest.slice(sep + 1).trim();
      if (Number.isInteger(count) && count > 0) {
        return items !== ""
          ? t("engageAboutValue.itemFiguresVerifiedWithItems", {
              count: String(count),
              items,
            })
          : t("engageAboutValue.itemFiguresVerified", { count: String(count) });
      }
      return items !== ""
        ? t("engageAboutValue.itemFiguresNoFiguresWithItems", { items })
        : t("engageAboutValue.itemFiguresNoFigures");
    }
    if (a.label === "itemFiguresCheck" && a.value.startsWith("no_figures:")) {
      const items = a.value.slice("no_figures:".length).trim();
      return items !== ""
        ? t("engageAboutValue.itemFiguresNoFiguresWithItems", { items })
        : t("engageAboutValue.itemFiguresNoFigures");
    }
    if (a.label === "packPosts") {
      return a.value
        .split("\n")
        .map((line) => {
          const match = PACK_POST_LINE.exec(line);
          const prefix = match?.[1];
          const raw = match?.[2];
          if (!prefix || !raw) return line;
          const key = isPackPostState(raw)
            ? raw
            : LEGACY_PACK_POST_STATES.get(raw);
          return key
            ? `${prefix} [${t(`engageAboutValue.pack_post_${key}`)}]`
            : line;
        })
        .join("\n");
    }
    return a.value;
  };
  return (
    <Card className="block space-y-3 p-4" data-testid="engage-change">
      <p className="text-sm font-medium text-muted-foreground">
        {t("engageChange")}
      </p>
      <p className="break-words text-base font-semibold text-foreground">
        {isKindKey(kindKey) ? t(`engageKinds.${kindKey}`) : kind}
      </p>
      {coworker && client ? (
        <>
          <CoworkerAttribution
            coworker={coworker}
            badgeLabel={
              status === "pending" ? t("engageCoworkerBadge") : undefined
            }
            source={t("engageCoworkerWhoAsked", {
              client: client.client,
              host: client.host,
            })}
            tag="ai"
          />
          <p
            className="text-sm text-muted-foreground"
            data-testid="engage-coworker-tainted"
          >
            {t("engageCoworkerTainted")}
          </p>
        </>
      ) : kind === "email.reply_suppress" ? (
        <>
          <CoworkerAttribution
            coworker="marketing"
            badgeLabel={
              status === "pending" ? t("engageCoworkerBadge") : undefined
            }
            tag={
              engage.about.some(
                (a) => a.label === "suppressionDetector" && a.value === "ai",
              )
                ? "ai"
                : "rule"
            }
          />
          <p
            className="text-sm text-muted-foreground"
            data-testid="engage-coworker-tainted"
          >
            {t("engageSuppressionNote")}
          </p>
        </>
      ) : kind === "crm.retainer_renewal" ? (
        <>
          <CoworkerAttribution
            coworker="sales"
            badgeLabel={
              status === "pending" ? t("engageCoworkerBadge") : undefined
            }
            tag={
              engage.fields.some(
                (f) => f.key === "aiOrigin" && f.value === "ai",
              )
                ? "ai"
                : "rule"
            }
          />
          <p
            className="text-sm text-muted-foreground"
            data-testid="engage-coworker-tainted"
          >
            {t("engageRetainerRenewalNote")}
          </p>
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="proposal">{t("engageBadge")}</Badge>
          </div>
          <p className="text-sm text-muted-foreground">{t("engageTainted")}</p>
        </>
      )}
      {shownAbout.length > 0 && (
        <dl
          className="space-y-2 rounded-md border border-border p-3"
          data-testid="engage-about"
        >
          {shownAbout.map((a) => (
            <div key={a.label}>
              <dt className="text-sm text-muted-foreground">
                {t(`engageAbout.${a.label}`)}
              </dt>
              <dd
                className="whitespace-pre-wrap break-words text-base text-foreground"
                data-testid={`engage-about-${a.label}`}
              >
                {aboutValue(a)}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {unverifiedEmail && (
        // The contact's email on file was filled by an AI app and nobody has confirmed it yet (#8311).
        <p
          role="note"
          className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground"
          data-testid="engage-contact-email-unverified"
        >
          <strong className="font-semibold">{t("engageWarning")}: </strong>
          {t("engageAboutValue.contactEmailUnverified")}
        </p>
      )}
      {unverifiedPhone && (
        // The contact's phone number on file was filled by an AI app and nobody has confirmed it yet (#8311).
        <p
          role="note"
          className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground"
          data-testid="engage-contact-phone-unverified"
        >
          <strong className="font-semibold">{t("engageWarning")}: </strong>
          {t("engageAboutValue.contactPhoneUnverified")}
        </p>
      )}
      {mismatch && (
        // The address the AI would send to is not the customer's own on file: said in words, not left for the approver to notice.
        <p
          role="note"
          className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground"
          data-testid="engage-recipient-mismatch"
        >
          <strong className="font-semibold">{t("engageWarning")}: </strong>
          {t("engageAboutValue.recipientMismatch")}
        </p>
      )}
      {hasOrderStockLinkIssue && (
        // One or more proposed lines reference an invalid, inactive, cross-entity, or unit-mismatched stock item (#12121).
        <p
          role="alert"
          className="rounded-md border border-destructive/60 bg-destructive/10 p-3 text-sm text-foreground"
          data-testid="engage-stock-link-warning"
        >
          <strong className="font-semibold text-destructive">
            {t("engageRedFlag")}:{" "}
          </strong>
          {t("engageAboutValue.stockLinkWarning")}
        </p>
      )}
      {discountAbove !== undefined && (
        // The quote's discount is above the threshold the org set (#11936): approving sends it, so the approver reads the percent first.
        <p
          role="note"
          className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground"
          data-testid="engage-discount-above"
        >
          <strong className="font-semibold">{t("engageWarning")}: </strong>
          {t("engageAboutValue.requiresDiscountApproval", {
            value: discountAbove,
          })}
        </p>
      )}
      {itemFlagged && (
        // Deterministic price/stock figure mismatch or stock-availability promise (#6821): visible red flag blocking one-click approval.
        <div
          id={ENGAGE_ITEM_FLAG_NOTE_ID}
          role="alert"
          className="space-y-1 rounded-md border border-destructive/60 bg-destructive/10 p-3 text-sm text-foreground"
          data-testid="engage-item-red-flag"
        >
          {itemMismatchTokens !== null && (
            <p data-testid="engage-item-mismatch-flag">
              <strong className="font-semibold text-destructive">
                {t("engageRedFlag")}:{" "}
              </strong>
              {t("engageAboutValue.itemFiguresMismatch", {
                tokens: itemMismatchTokens,
              })}
            </p>
          )}
          {itemMissingSource && (
            <p data-testid="engage-item-missing-source-flag">
              <strong className="font-semibold text-destructive">
                {t("engageRedFlag")}:{" "}
              </strong>
              {t("engageAboutValue.itemFiguresMissingSource")}
            </p>
          )}
          {stockPromisePhrase !== null && (
            <p data-testid="engage-stock-promise-flag">
              <strong className="font-semibold text-destructive">
                {t("engageRedFlag")}:{" "}
              </strong>
              {t("engageAboutValue.stockPromiseFlag", {
                phrase: stockPromisePhrase,
              })}
            </p>
          )}
          {threadId && (
            <Link
              to="/$slug/social/inbox"
              params={{ slug }}
              search={{ c: threadId }}
              className="inline-flex min-h-11 items-center text-link hover:underline"
              data-testid="engage-open-thread"
            >
              {t("engageOpenThread")}
            </Link>
          )}
        </div>
      )}
      {moved && (
        // A newer message arrived after the one the AI read: approving is refused, so the card says so, links the thread and the AI writes a new reply.
        <div
          id={ENGAGE_MOVED_NOTE_ID}
          role="note"
          className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground"
          data-testid="engage-conversation-moved"
        >
          <p>
            <strong className="font-semibold">{t("engageWarning")}: </strong>
            {t("engageAboutValue.conversationMoved")}
          </p>
          {threadId && (
            <Link
              to="/$slug/social/inbox"
              params={{ slug }}
              search={{ c: threadId }}
              className="inline-flex min-h-11 items-center text-link hover:underline"
              data-testid="engage-open-thread"
            >
              {t("engageOpenThread")}
            </Link>
          )}
        </div>
      )}
      {shownFields.length > 0 && (
        <dl className="space-y-2" data-testid="engage-fields">
          {shownFields.map((f) => (
            <div key={f.key}>
              <dt className="text-sm text-muted-foreground">
                {f.key === "startsAt" && kindKey === "crm_booking_create"
                  ? t("engageField.bookingStartsAt")
                  : f.key === "title" && kindKey === "crm_event_type_create"
                    ? t("engageField.eventTypeTitle")
                    : f.key === "id" &&
                        (kindKey === "email_campaign_schedule" ||
                          kindKey === "email_campaign_pause")
                      ? t("engageField.campaignId")
                      : f.key === "id" && kindKey === "email_sequence_pause"
                        ? t("engageField.sequenceId")
                        : isFieldKey(f.key)
                          ? t(`engageField.${f.key}`)
                          : f.key}
              </dt>
              {f.long ? (
                // The text a customer will read: whole, in its own block, with its line breaks, as plain text.
                <dd
                  className="mt-1 whitespace-pre-wrap break-words rounded-md border border-border bg-muted/40 p-3 text-base text-foreground"
                  data-testid={`engage-field-${f.key}`}
                >
                  {fieldValue(f)}
                </dd>
              ) : (
                <dd
                  className="whitespace-pre-line break-words text-base text-foreground"
                  data-testid={`engage-field-${f.key}`}
                >
                  {fieldValue(f)}
                </dd>
              )}
            </div>
          ))}
        </dl>
      )}
      {kindKey === "kernel_conversation_follow_up" && (
        // A task is read by every member, and the title is the AI's text: the approver is told before approving, since the title may carry what the customer wrote in a thread other members cannot read (#4370).
        <p
          className="text-sm text-muted-foreground"
          data-testid="engage-followup-visible"
        >
          {t("engageFollowUpVisible")}
        </p>
      )}
      {kindKey === "email_campaign_schedule" && (
        // A send reaches real people and cannot be taken back: the approver is told what approving does and, when the AI named no time, that it goes out as soon as they approve.
        <div
          className="space-y-1 text-sm text-muted-foreground"
          data-testid="engage-email-send"
        >
          <p>{t("engageEmailSends")}</p>
          {!engage.fields.some((f) => f.key === "sendAt") && (
            <p data-testid="engage-email-now">{t("engageEmailNow")}</p>
          )}
        </div>
      )}
      {kindKey === "crm_sales_order_deliver" &&
        !engage.fields.some((f) => f.key === "quantity") && (
          <p
            className="text-sm text-muted-foreground"
            data-testid="engage-deliver-full-remaining"
          >
            {t("engageDeliverFullRemaining")}
          </p>
        )}
      {client && !coworker && (
        <p className="text-sm text-muted-foreground">
          {t("engageWhoAsked", { client: client.client, host: client.host })}
        </p>
      )}
      {/* What is true now: nothing yet while it waits; once decided, what was decided. */}
      <p
        role="note"
        className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground"
      >
        {status === "pending"
          ? t("engageNothingYet")
          : status === "executed"
            ? t("engageDone")
            : status === "rejected"
              ? t("engageRejected")
              : status === "expired" && superseded
                ? t(
                    kind === "kernel.conversation_reply"
                      ? "engageSupersededReply"
                      : "engageSuperseded",
                  )
                : t("engageClosed")}
      </p>
      {screen?.to === "social" && screen.postId && (
        <Link
          to="/$slug/social/$id"
          params={{ slug, id: screen.postId }}
          className="inline-flex min-h-11 items-center text-sm text-link hover:underline"
        >
          {t(screen.label)}
        </Link>
      )}
      {screen?.to === "ads" && (
        <Link
          to="/$slug/ads"
          params={{ slug }}
          className="inline-flex min-h-11 items-center text-sm text-link hover:underline"
        >
          {t(screen.label)}
        </Link>
      )}
      {screen?.to === "email" && (
        <Link
          to="/$slug/email"
          params={{ slug }}
          className="inline-flex min-h-11 items-center text-sm text-link hover:underline"
        >
          {t(screen.label)}
        </Link>
      )}
      {screen?.to === "conversation" && screen.threadId && (
        <Link
          to="/$slug/social/inbox"
          params={{ slug }}
          search={{ c: screen.threadId }}
          className="inline-flex min-h-11 items-center text-sm text-link hover:underline"
          data-testid="engage-open-thread"
        >
          {t(screen.label)}
        </Link>
      )}
      {screen?.to === "bookings" && (
        <Link
          to="/$slug/bookings"
          params={{ slug }}
          className="inline-flex min-h-11 items-center text-sm text-link hover:underline"
        >
          {t(screen.label)}
        </Link>
      )}
      {screen?.to === "deal" && screen.dealId && (
        <Link
          to="/$slug/deals/$dealId"
          params={{ slug, dealId: screen.dealId }}
          search={{}}
          className="inline-flex min-h-11 items-center text-sm text-link hover:underline"
          data-testid="engage-open-deal"
        >
          {t(screen.label)}
        </Link>
      )}
    </Card>
  );
}

// What a member or a viewer sees where an owner or an admin sees the card (L4 of #4160): the kernel gives them no `engage` view (the text an AI app proposed may hold a customer's words and numbers), so the
// page shows this plain card instead of falling back to the invoice layout. It says what it is, who asked, that only owners and admins see and decide it, and what is true now. It reads nothing of the payload.
export function EngageProposalHiddenCard({
  status,
  superseded = false,
  client,
}: {
  status: string;
  superseded?: boolean;
  client: EngageProposalClient | null;
}) {
  const t = useTranslations("inboxDetail");
  return (
    <Card className="block space-y-3 p-4" data-testid="engage-change-hidden">
      <p className="text-sm font-medium text-muted-foreground">
        {t("engageChange")}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="proposal">{t("engageBadge")}</Badge>
      </div>
      <p className="text-base text-foreground">{t("engageDetailsHidden")}</p>
      {client && (
        <p className="text-sm text-muted-foreground">
          {t("engageWhoAsked", { client: client.client, host: client.host })}
        </p>
      )}
      <p
        role="note"
        className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground"
      >
        {status === "pending"
          ? t("engageHiddenPending")
          : status === "executed"
            ? t("engageHiddenDone")
            : status === "rejected"
              ? t("engageRejected")
              : status === "expired" && superseded
                ? t("engageSuperseded")
                : t("engageClosed")}
      </p>
    </Card>
  );
}
