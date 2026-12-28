// SPDX-License-Identifier: AGPL-3.0-only
import { oc } from '@orpc/contract';
import { z } from 'zod';
import {
  SOCIAL_REVIEW_CHECKS_MAX,
  zSocialBulkAddChannel,
  zSocialBulkArchive,
  zSocialPostArchive,
  zSocialPostArchived,
  zSocialBulkAddChannelResult,
  zSocialBulkAssign,
  zSocialBulkLabels,
  zSocialBulkReplace,
  zSocialBulkReplacePreview,
  zSocialBulkResult,
  channelsOrSet,
  zSocialDraftsFromMediaFields,
  zSocialDraftsFromMediaResult,
  zSocialPostDuplicate,
  zSocialPostDuplicateResult,
  zSocialDecide,
  zSocialPost,
  zSocialRecurrence,
  zSocialTextVariations,
  zSocialReviewDiff,
  zSocialPreReview,
  zSocialPostVersions,
  zSocialPostCreate,
  zSocialPostUpdate,
  zSocialQueue,
  zSocialSharedQueue,
  zSocialQueueOpenSlots,
  zSocialQueueOpenSlotsInput,
  SOCIAL_POST_METRICS_MAX,
  zSocialMetricsRow,
  zSocialPostPerformance,
  zSocialExternalPost,
  zSocialPlanRow,
  zSocialMediaResolve,
  zSocialMediaInput,
  zSocialMediaResolved,
  zSocialMediaFetchUrls,
  zSocialMediaFetched,
  zSocialTeamReport,
  zSocialWindowTotals,
  zSocialChannelInsights,
  zSocialBioPage,
  zSocialBioSave,
  zSocialFeed,
  zSocialIdea,
  zSocialIdeaCreate,
  zSocialIdeaUpdate,
  zSocialLibraryItem,
  zSocialLibraryUse,
  zSocialMediaArchive,
  zSocialMediaTagCount,
  zSocialStockResults,
  zSocialStockSave,
  zSocialStockSaved,
  zSocialStockSearch,
  zSocialReportLink,
  zSocialReportLinkLive,
  zSocialReportSchedule,
  zSocialReportScheduleSave,
  zSocialReportLinkCreate,
  zSocialGoals,
  zSocialGoalSet,
  zSocialLinkPreview,
  zSocialChannelOptions,
  zSocialNotificationKind,
  zSocialNotifications,
  zSocialAccountTrend,
  zSocialSnippet,
  zSocialSnippetCreate,
  zSocialBannedWord,
  zSocialBannedWordAdd,
  zSocialReviewCheck,
  zSocialReviewChecklistSet,
  zSocialChannelAccess,
  zSocialChannelAccessSet,
  zSocialSnippetUpdate,
  zSocialReportBrand,
  zSocialReportBrandingSave,
  zSocialLabel,
  zSocialLabelCreate,
  zSocialLabelUpdate,
  zSocialReviewLinks,
  zSocialReviewLinkLive,
  zSocialReviewReply,
  zSocialReviewReplyInput,
  zSocialReviewResolveResult,
  zSocialReviewPlanCreate,
  zSocialReviewPlanLink,
  zSocialActivityItem,
  zSocialCommentResolved,
  zSocialCommentPin,
  zSocialSuggestion,
  zSocialSuggestionDecided,
  zSocialQueueSet,
  zSocialQueueShuffle,
  zSocialQueueMoveToFront,
  zSocialQueueReorder,
  zSocialSchedule,
  zSocialVariantUpdate,
  zSocialChannelInput,
  SOCIAL_LABEL_COLORS,
  SOCIAL_WATERMARK_CORNERS,
  SOCIAL_CHAT_ALERT_KINDS,
  SOCIAL_CHAT_ALERT_TARGETS,
  SOCIAL_POST_STATUSES,
  SOCIAL_VARIANT_STATUSES,
  zId,
  zSocialMemberFilter,
  zSocialSavedView,
  zSocialSavedViewSave,
} from './schemas.ts';
import { SOCIAL_PACK_OCCASIONS, zEngageWakeOccasions, zSocialPackOccasion } from './engage-wake.ts';
import { socialCampaignQrContract } from './social-campaign-qr.ts';
import { socialCampaignsContract } from './social-campaigns.ts';
import { socialApiKeysContract } from './social-api-keys.ts';
import { socialLandingPagesContract } from './social-landing-pages.ts';
import { socialListeningContract } from './social-listening.ts';

export const AI_DRAFT_IMAGES_MAX = 4;
export const AI_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

// Ludy Social (Social plan §3.3), when the deployment runs the social module.
export const socialContract = {
  posts: {
    list: oc
      .input(
        z.object({
          from: z.iso.datetime({ offset: true }).optional(),
          to: z.iso.datetime({ offset: true }).optional(),
          status: z.enum(SOCIAL_POST_STATUSES).optional(),
          // The Social home's lists: a channel in review; drafts with none in review; went out or stopped.
          stage: z.enum(['review', 'drafts', 'done', 'attention']).optional(),
          connectionId: zId.optional(),
          // Posts with this label (#639).
          labelId: zId.optional(),
          // Posts carrying all of these campaign/content labels (#10271, AND semantics, max 5).
          labelIds: z.array(zId).max(5).optional(),
          // Posts assigned to the viewer (#640) or to a member (#1300).
          assignee: zSocialMemberFilter.optional(),
          // Posts written by the viewer or a member (#1300).
          author: zSocialMemberFilter.optional(),
          // Drafts with no planned time and no channel time (#1145), for the calendar's side list.
          undated: z.literal(true).optional(),
          // Archived posts only (#1299); without it, the lists leave them out.
          archived: z.literal(true).optional(),
          search: z.string().trim().min(1).max(200).optional(),
          // The last post of the previous page (newest change first).
          before: z.strictObject({ updatedAt: z.iso.datetime({ offset: true }), postId: zId }).optional(),
          limit: z.number().int().min(1).max(200).optional(),
        }),
      )
      .output(z.array(zSocialPost)),
    get: oc.input(z.object({ postId: zId })).output(zSocialPost),
    // Per channel, the content of its last review decision next to its content now (#944), for the review panel's diff.
    reviewDiff: oc.input(z.strictObject({ postId: zId })).output(zSocialReviewDiff),
    // What the automatic checks found on the channels waiting for review (#1193), as the content agent reads it.
    preReview: oc.input(z.strictObject({ postId: zId })).output(zSocialPreReview),
    // The post's saved versions, newest first (#1021), at most 50.
    versions: oc.input(z.strictObject({ postId: zId })).output(zSocialPostVersions),
    // Saves a version again as a new edit (#1021): changed channels go back to draft; channels that are history keep
    // their content (kept), and a post with no channel left to edit is refused.
    restoreVersion: oc
      .input(
        z.strictObject({
          postId: zId,
          versionId: zId,
          revision: z.number().int().positive(),
          // Each channel's revision as the page shows it; a channel edited since refuses the restore.
          variantRevisions: z.record(zId, z.number().int().positive()).optional(),
        }),
      )
      .output(z.object({ postId: zId, revision: z.number().int(), changedVariants: z.array(zId), kept: z.array(zId) })),
    // Who should move the post along and by when (#640): owners, admins and the author; null clears.
    assign: oc
      .input(z.strictObject({ postId: zId, assigneeUserId: zId.nullable(), dueAt: z.iso.datetime({ offset: true }).nullable() }))
      .output(z.object({ postId: zId, assigneeUserId: zId.nullable(), dueAt: z.string().nullable() })),
    // A retry with the same idempotencyKey returns the first result instead of a second post.
    create: oc
      .input(zSocialPostCreate.extend({ idempotencyKey: zId }))
      .output(z.object({ postId: zId, revision: z.number().int(), variants: z.array(z.object({ variantId: zId, connectionId: zId })) })),
    update: oc.input(zSocialPostUpdate).output(z.object({ postId: zId, revision: z.number().int(), changedVariants: z.array(zId) })),
    addChannels: oc
      .input(z.strictObject({ postId: zId, channels: z.array(zSocialChannelInput).min(1).max(20) }))
      .output(z.object({ postId: zId, variants: z.array(z.object({ variantId: zId, connectionId: zId })) })),
    submit: oc.input(z.strictObject({ postId: zId, variantIds: z.array(zId).min(1).max(20).optional() })).output(z.object({ postId: zId, submitted: z.array(zId) })),
    // A new post with the content of a published one, for the channels it went out on (S9); it is reviewed as usual.
    repost: oc.input(z.strictObject({ postId: zId })).output(z.object({ postId: zId })),
    // Drafts from a sheet (#586), up to 200 rows; with submit, the channels that fit their rules go to review.
    import: oc
      .input(
        z.strictObject({
          posts: z
            .array(
              z.strictObject({
                body: zSocialPostCreate.shape.body,
                title: zSocialPostCreate.shape.title,
                linkUrl: zSocialPostCreate.shape.linkUrl,
                scheduledAt: zSocialPostCreate.shape.scheduledAt,
                timeZone: zSocialPostCreate.shape.timeZone,
                connectionIds: z.array(zId).min(1).max(20),
                // Library files with their alt texts, labels by name and a first comment (#1258).
                media: zSocialMediaInput.max(10).optional(),
                labels: z.array(z.string().trim().min(1).max(50)).max(10).optional(),
                firstComment: z.string().trim().max(10_000).optional(),
              }),
            )
            .min(1)
            .max(200),
          submit: z.boolean().optional(),
          // One key per import: a retry after a lost answer returns the first result.
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ posts: z.array(z.object({ postId: zId, submitted: z.number().int() })) })),
    // Internal comments (#582): never published; the author may fix one for 15 minutes.
    // pin (#1180): a spot on one of its images or a moment in one of its videos.
    comment: oc.input(z.strictObject({ postId: zId, variantId: zId.optional(), body: z.string().trim().min(1).max(4000), pin: zSocialCommentPin.optional() })).output(z.object({ commentId: zId })),
    editComment: oc.input(z.strictObject({ commentId: zId, body: z.string().trim().min(1).max(4000) })).output(z.object({ commentId: zId, postId: zId })),
    // Marks a comment as dealt with, or open again (#1168); the text stays.
    resolveComment: oc.input(z.strictObject({ commentId: zId })).output(zSocialCommentResolved),
    reopenComment: oc.input(z.strictObject({ commentId: zId })).output(zSocialCommentResolved),
    // Suggested edits (#1236): words of the post's text or a channel's own text and the words suggested instead, as a
    // comment with an optional note; accepted through the ordinary edit (revision: of the text the member saw) or
    // skipped.
    suggest: oc
      .input(z.strictObject({ postId: zId, variantId: zId.optional(), body: z.string().trim().max(4000).optional(), suggestion: zSocialSuggestion }))
      .output(z.object({ commentId: zId })),
    acceptSuggestion: oc.input(z.strictObject({ commentId: zId, revision: z.number().int().positive() })).output(zSocialSuggestionDecided),
    skipSuggestion: oc.input(z.strictObject({ commentId: zId })).output(zSocialSuggestionDecided),
    // The post's timeline, newest first: comments, decisions and what happened to it and its channels.
    activity: oc.input(z.object({ postId: zId })).output(z.object({ items: z.array(zSocialActivityItem), more: z.boolean() })),
    // The post's labels become exactly these (#639); its content and revision stay as they are.
    setLabels: oc
      .input(z.strictObject({ postId: zId, labelIds: z.array(zId).max(10) }))
      .output(z.object({ postId: zId, labelIds: z.array(zId) })),
    // Labels added to and taken off up to 100 posts at once (#1057); the answer names each post left out and why.
    bulkLabels: oc.input(zSocialBulkLabels).output(zSocialBulkResult),
    // The assignee, and optionally the due date, of up to 100 posts at once (#1057), with the same answer.
    bulkAssign: oc.input(zSocialBulkAssign).output(zSocialBulkResult),
    // Find and replace across up to 50 posts (#1144): the preview lists each post's matches and why a post would be
    // left out; the replace changes each post through its single edits and answers as the bulk edits do.
    bulkReplacePreview: oc.input(zSocialBulkReplace).output(zSocialBulkReplacePreview),
    bulkReplace: oc.input(zSocialBulkReplace).output(zSocialBulkResult),
    // One channel added to up to 100 posts (#1178), each through the single add; the answer names each post left out
    // and why, and what each added channel still lacks for its rules.
    bulkAddChannel: oc.input(zSocialBulkAddChannel).output(zSocialBulkAddChannelResult),
    // Archives a post, or brings an archived one back unchanged (#1299): members their own posts, owners and admins
    // any. Refused while a channel is scheduled, going out, paused, waiting for a person or being taken down.
    archive: oc.input(zSocialPostArchive).output(zSocialPostArchived),
    restore: oc.input(zSocialPostArchive).output(zSocialPostArchived),
    // The same for up to 100 posts at once; the answer names each post left out and why.
    bulkArchive: oc.input(zSocialBulkArchive).output(zSocialBulkResult),
    bulkRestore: oc.input(zSocialBulkArchive).output(zSocialBulkResult),
    // One draft per library file (#1080), all or none: every file is checked against every channel first, and a file
    // that does not fit one is reported with nothing saved. A retry with the same idempotencyKey returns the first answer.
    createFromMedia: oc.input(zSocialDraftsFromMediaFields.extend({ idempotencyKey: zId }).refine(channelsOrSet, 'channels or a channel set')).output(zSocialDraftsFromMediaResult),
    // A copy of any post as a new draft, for the channels still connected that the caller may use (#575, #1081),
    // with its labels; planned for scheduledAt when given (in the future), else undated (#1192). The bulk bar sends
    // one per post.
    duplicate: oc.input(zSocialPostDuplicate).output(zSocialPostDuplicateResult),
    // Repost a published post every N days (7 to 365), each repost sent to review; null stops it.
    setEvergreen: oc.input(z.strictObject({ postId: zId, days: z.number().int().min(7).max(365).nullable() })).output(z.object({ postId: zId, evergreenDays: z.number().int().nullable() })),
    // Repeat a post on fixed weekdays at a local time (#979): after each publish the worker makes the next copy, planned
    // for its occurrence and sent to review. Setting it makes the post a series; clearing it ends the series.
    setRecurrence: oc.input(z.strictObject({ postId: zId, recurrence: zSocialRecurrence })).output(z.object({ postId: zId, recurrence: zSocialRecurrence })),
    clearRecurrence: oc.input(z.strictObject({ postId: zId })).output(z.object({ postId: zId })),
    // The text variations of an evergreen or series post (#1260), replacing the list; the next copy's stays on the same
    // text when it is kept.
    setTextVariations: oc
      .input(z.strictObject({ postId: zId, variations: zSocialTextVariations }))
      .output(z.object({ postId: zId, variations: z.array(z.object({ text: z.string(), ai: z.boolean() })), next: z.number().int() })),
    // Whether this server writes AI drafts from photos (#1191, #1196): an AI model that takes images (AI_VISION).
    aiPhotos: oc.input(z.object({})).output(z.object({ enabled: z.boolean() })),
    // AI drafting (Social plan §3.7): the server asks the deployment's model for a draft from the brief and saves it as
    // a new post with origin 'ai' (tainted), one variant per channel. Each call drafts anew: a draft whose answer was
    // lost is only an extra draft, which publishes nothing until a person approves it. fileIds (#1191): photos of the
    // org's Social library the draft is written from, when the model takes images; the post carries them, in order,
    // and the brief may then be empty.
    draftWithAi: oc
      .input(
        z.strictObject({
          brief: z.string().trim().max(4000),
          connectionIds: z.array(zId).min(1).max(20),
          tone: z.string().trim().max(300).optional(),
          language: z.enum(['vi', 'en']).optional(),
          // A page to write about (#769): read through its link preview, and the post links to it.
          sourceUrl: z
            .url({ protocol: /^https?$/ })
            .max(2000)
            .refine((u) => !/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(u), 'a link without a user name or password')
            .optional(),
          fileIds: z
            .array(zId)
            .min(1)
            .max(AI_DRAFT_IMAGES_MAX)
            .refine((ids) => new Set(ids).size === ids.length, 'each photo once')
            .optional(),
          // A mail forwarded to the org's inbound address (#779): its subject and text are read as tainted data.
          inboundMessageId: zId.optional(),
        })
        .refine((v) => v.brief.length > 0 || v.sourceUrl !== undefined || v.fileIds !== undefined || v.inboundMessageId !== undefined, {
          message: 'a brief, a source page, photos or a mail',
          path: ['brief'],
        }),
      )
      .output(z.object({ postId: zId })),
    // A rewrite of one text, as a proposal the member accepts or discards (#583); nothing is saved. With a channel,
    // the rewrite is told its limits. proofread (#1167): spelling, diacritics, spacing and punctuation only; the
    // text comes back unchanged when there is nothing to fix, and an answer that changed a link, hashtag, mention,
    // number or price, or emoji is refused with AI_PROOFREAD_CHANGED. variation (#1260): another wording of the text, for
    // the post's text variations; it only fills the form until a person saves it.
    rewriteWithAi: oc
      .input(
        z.strictObject({
          text: z.string().trim().min(1).max(20_000),
          title: z.string().trim().max(500).nullable().optional(),
          action: z.enum(['shorten', 'formal', 'casual', 'translate_en', 'translate_vi', 'proofread', 'variation']),
          connectionId: zId.optional(),
        }),
      )
      .output(z.object({ text: z.string(), title: z.string().nullable() })),
    // Hashtags the writer suggests for a text (#824), tainted like every AI text; the same budget as drafts.
    // An image's alt text the writer suggests (#817, #1121), when the model takes images; the same budget as drafts.
    // fileId: a Social upload of the org; connectionIds: the channels it goes to, whose strictest alt-text limit the
    // suggestion keeps within. Nothing is saved.
    describeImage: oc
      .input(z.strictObject({ fileId: zId, language: z.enum(['vi', 'en']), connectionIds: z.array(zId).max(20).optional() }))
      .output(z.object({ altText: z.string() })),
    suggestHashtags: oc
      .input(z.strictObject({ text: z.string().trim().min(1).max(20_000), connectionId: zId.optional(), language: z.enum(['vi', 'en']), exclude: z.array(z.string().max(100)).max(50) }))
      .output(z.object({ hashtags: z.array(z.string()) })),
    // Existing org labels Uy suggests for a draft or saved post (#10318), tainted like every AI suggestion and metered
    // through AI_FEATURES['social.label_suggest']. Never mutates post labels; the user accepts explicitly with one click.
    suggestLabels: oc
      .input(
        z
          .strictObject({
            postId: zId.optional(),
            text: z.string().trim().max(20_000).optional(),
            title: z.string().trim().max(500).nullable().optional(),
            excludeIds: z.array(zId).max(10).optional(),
            language: z.enum(['vi', 'en']).optional(),
          })
          .refine((v) => v.postId !== undefined || (v.text ?? '').length > 0 || (v.title ?? '').length > 0, {
            message: 'postId or non-empty text/title required',
            path: ['text'],
          }),
      )
      .output(z.object({ suggestions: z.array(z.object({ labelId: zId, reason: z.string().nullable() })).max(3) })),
  },
  // How published posts did (S8): the latest capture of each variant published in the last days days (30 by default).
  metrics: {
    // postId: that post's published channels, whenever they went out.
    // labelId: only posts with that label (#639).
    summary: oc.input(z.object({ days: z.number().int().min(1).max(365).optional(), postId: zId.optional(), labelId: zId.optional() })).output(z.array(zSocialMetricsRow)),
    // Batched latest metrics and short-link clicks for up to 200 posts (#10272), strictly scoped to org_id and channelScope.
    forPosts: oc.input(z.strictObject({ postIds: z.array(zId).min(1).max(SOCIAL_POST_METRICS_MAX) })).output(z.array(zSocialPostPerformance)),
    // The window's totals over every published channel (#397), summed by the server, and per channel; previous: the
    // same for the window of the same length just before (#947).
    // includeExternal (#1054): with the posts each channel published outside Ludy (none under a label filter).
    totals: oc
      .input(z.object({ days: z.number().int().min(1).max(365).optional(), labelId: zId.optional(), includeExternal: z.boolean().optional() }))
      .output(zSocialWindowTotals.extend({ previous: zSocialWindowTotals })),
    // The posts the channels published outside Ludy in the window (#1054), newest first, with their latest counts.
    external: oc.input(z.object({ days: z.number().int().min(1).max(365).optional() })).output(z.array(zSocialExternalPost)),
    // What works (#705): each channel's posts against its own median, by label, format, weekday, hour and hashtag.
    insights: oc
      .input(z.object({ days: z.number().int().min(1).max(365), labelId: zId.optional(), timeZone: z.string().min(1).max(64) }))
      .output(z.object({ channels: z.array(zSocialChannelInsights), truncated: z.boolean() })),
    // An AI summary of a period (#1237) for the tab or a client report's note: the Metrics tab's window (days) or a
    // report's period (periodStart, periodEnd), on the chosen channels, a label or with outside posts as the totals
    // take them. Written from the period's figures only: a summary citing any other number is refused with
    // AI_SUMMARY_FIGURE_INVENTED. Members and above, the same budget as AI drafting; nothing is saved (the note is
    // saved with the report link).
    writeSummary: oc
      .input(
        z
          .strictObject({
            days: z.number().int().min(1).max(365).optional(),
            periodStart: z.iso.datetime({ offset: true }).optional(),
            periodEnd: z.iso.datetime({ offset: true }).optional(),
            connectionIds: z.array(zId).max(50).optional(),
            labelId: zId.optional(),
            includeExternal: z.boolean().optional(),
            timeZone: z.string().min(1).max(64).optional(),
            language: z.enum(['vi', 'en']).optional(),
          })
          .refine((i) => (i.days !== undefined) !== (i.periodStart !== undefined || i.periodEnd !== undefined) && (i.periodStart === undefined) === (i.periodEnd === undefined), 'days, or periodStart and periodEnd'),
      )
      .output(z.object({ text: z.string() })),
    // The window as a CSV file (UTF-8 with a byte order mark); every export is audited.
    export: oc
      .input(z.strictObject({ days: z.number().int().min(1).max(365), labelId: zId.optional() }))
      .output(z.object({ filename: z.string(), csv: z.string(), truncated: z.boolean() })),
  },
  // The content plan for a client (#978): the channel posts of [from, to), at most 92 days, as a CSV file whose first
  // columns re-import as drafts (format csv) or as rows for the print layout (format print), at most 500 of them.
  // Members and above; every export is audited.
  plan: {
    export: oc
      .input(
        z.strictObject({
          from: z.iso.datetime({ offset: true }),
          to: z.iso.datetime({ offset: true }),
          timeZone: z.string().min(1).max(64),
          connectionIds: z.array(zId).min(1).max(50).optional(),
          labelIds: z.array(zId).min(1).max(20).optional(),
          format: z.enum(['csv', 'print']).optional(),
        }),
      )
      .output(z.object({ filename: z.string(), csv: z.string().nullable(), rows: z.array(zSocialPlanRow).nullable(), truncated: z.boolean() })),
  },
  // The team report (#1058), owners and admins only, over [from, to) of at most 366 days: per member, posts created,
  // sent to review, approved, published, assigned with a due date and overdue, and review decisions with the median
  // time from submission to decision; for client review links, the median time to the client's answer.
  team: {
    report: oc.input(z.strictObject({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }) })).output(zSocialTeamReport),
  },
  // Labels for posts (#639): members create them and put them on posts; owners and admins rename and delete them.
  labels: {
    list: oc.input(z.object({})).output(z.array(zSocialLabel)),
    create: oc.input(zSocialLabelCreate).output(z.object({ labelId: zId })),
    update: oc.input(zSocialLabelUpdate).output(z.object({ labelId: zId })),
    remove: oc.input(z.strictObject({ labelId: zId })).output(z.object({ labelId: zId })),
  },
  // The ideas board (#701): members add, change and move ideas; a draft made from one names it (posts.create ideaId).
  ideas: {
    list: oc.input(z.object({ archived: z.boolean().optional(), labelId: zId.optional() })).output(z.object({ ideas: z.array(zSocialIdea), truncated: z.boolean() })),
    get: oc.input(z.object({ ideaId: zId })).output(zSocialIdea),
    create: oc.input(zSocialIdeaCreate).output(z.object({ ideaId: zId })),
    update: oc.input(zSocialIdeaUpdate).output(z.object({ ideaId: zId })),
    // Post ideas the writer suggests from a theme (#1181), in the brand voice (a channel's when connectionId names
    // one), for a label or occasion; the same role gate and budget as AI drafting. Nothing is saved: the member keeps
    // the ones they want with create and origin 'ai'.
    suggest: oc
      .input(
        z.strictObject({
          theme: z.string().trim().min(1).max(2000),
          occasion: z.string().trim().max(200).optional(),
          count: z.number().int().min(3).max(10),
          language: z.enum(['vi', 'en']).optional(),
          connectionId: zId.optional(),
        }),
      )
      .output(z.object({ ideas: z.array(z.object({ title: z.string(), note: z.string().nullable() })) })),
    move: oc.input(z.strictObject({ ideaId: zId, stage: z.enum(['new', 'planned', 'archived']) })).output(z.object({ ideaId: zId, stage: z.string() })),
  },
  // The org's link-in-bio page (#707): everyone reads it and its clicks; owners and admins save it.
  bio: {
    get: oc.input(z.object({})).output(zSocialBioPage.nullable()),
    save: oc.input(zSocialBioSave).output(z.object({ pageId: zId, slug: z.string() })),
  },
  // Blog feeds that become drafts (#708): owners and admins add, change, pause and remove them; everyone reads them.
  feeds: {
    list: oc.input(z.object({})).output(z.array(zSocialFeed)),
    add: oc.input(z.strictObject({ url: z.url({ protocol: /^https?$/ }).max(2000), connectionIds: z.array(zId).min(1).max(20) })).output(z.object({ feedId: zId })),
    update: oc.input(z.strictObject({ feedId: zId, connectionIds: z.array(zId).min(1).max(20).optional(), paused: z.boolean().optional() })).output(z.object({ feedId: zId })),
    remove: oc.input(z.strictObject({ feedId: zId })).output(z.object({ feedId: zId })),
  },
  // Saved views of the posts (#1300): named filters, private or shared with the org, at most 20 per member. Members
  // see their own and the shared ones; the owner changes and deletes a view, and owners and admins a shared one.
  savedViews: {
    list: oc.input(z.object({})).output(z.array(zSocialSavedView)),
    save: oc.input(zSocialSavedViewSave).output(z.object({ viewId: zId })),
    remove: oc.input(z.strictObject({ viewId: zId })).output(z.object({ viewId: zId })),
  },
  // Saved snippets (#584): members create them and change their own; owners and admins any.
  snippets: {
    list: oc.input(z.object({ provider: z.string().max(32).optional() })).output(z.array(zSocialSnippet)),
    create: oc.input(zSocialSnippetCreate).output(z.object({ snippetId: zId })),
    update: oc.input(zSocialSnippetUpdate).output(z.object({ snippetId: zId })),
    remove: oc.input(z.strictObject({ snippetId: zId })).output(z.object({ snippetId: zId })),
  },
  // Banned and sensitive words (#1055): every member reads the list; owners and admins add and remove words.
  bannedWords: {
    list: oc.input(z.object({})).output(z.array(zSocialBannedWord)),
    add: oc.input(zSocialBannedWordAdd).output(z.object({ wordId: zId })),
    remove: oc.input(z.strictObject({ wordId: zId })).output(z.object({ wordId: zId })),
  },
  // The review checklist (#1105): every member reads it (a limited member, the org-wide items and their channels');
  // owners and admins replace it whole.
  reviewChecklist: {
    list: oc.input(z.object({})).output(z.object({ items: z.array(zSocialReviewCheck) })),
    set: oc.input(zSocialReviewChecklistSet).output(z.object({ items: z.array(zSocialReviewCheck) })),
  },
  // Channels a member may use (#1081): owners and admins read every member's list and replace one (an empty list
  // lifts the limit; owners and admins are never limited); every member reads their own.
  channelAccess: {
    list: oc.input(z.object({})).output(z.array(zSocialChannelAccess)),
    mine: oc.input(z.object({})).output(z.object({ limited: z.boolean(), connectionIds: z.array(zId) })),
    set: oc.input(zSocialChannelAccessSet).output(z.object({ userId: zId, limited: z.boolean(), connectionIds: z.array(zId) })),
  },
  // Client report links (#643): owners and admins make and revoke them; the token is in the create answer only.
  // Monthly goals (#1056): every member sees the month's progress; owners and admins set and remove goals.
  goals: {
    progress: oc.input(z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() })).output(zSocialGoals),
    set: oc.input(zSocialGoalSet).output(z.object({ goalId: zId.nullable() })),
    remove: oc.input(z.strictObject({ connectionId: zId.nullable() })).output(z.object({ goalId: zId })),
  },
  reportLinks: {
    list: oc.input(z.object({})).output(z.array(zSocialReportLink)),
    live: oc.input(z.object({})).output(z.array(zSocialReportLinkLive)),
    create: oc.input(zSocialReportLinkCreate).output(z.object({ linkId: zId, token: z.string(), expiresAt: z.string() })),
    revoke: oc.input(z.strictObject({ linkId: zId })).output(z.object({ linkId: zId })),
  },
  // Saved sets of channels for the composer (#774): owners and admins save and remove them; everyone reads.
  channelSets: {
    list: oc
      .input(z.object({}))
      .output(
        z.array(
          z.object({
            id: zId,
            name: z.string(),
            connectionIds: z.array(zId),
            updatedAt: z.string(),
            // The set's shared posting queue (#9256), and its channels whose queue follows it.
            queue: zSocialSharedQueue.nullable().optional(),
            following: z.array(zId).optional(),
          }),
        ),
      ),
    save: oc.input(z.strictObject({ setId: zId.optional(), name: z.string().trim().min(1).max(80), connectionIds: z.array(zId).min(1).max(20) })).output(z.object({ setId: zId })),
    remove: oc.input(z.strictObject({ setId: zId })).output(z.object({ setId: zId, removed: z.boolean() })),
    // Sets (or, with null, clears) the shared queue (#9256), owners and admins: members without slots of their own follow it.
    setQueue: oc
      .input(z.strictObject({ setId: zId, queue: zSocialSharedQueue.extend({ slots: zSocialSharedQueue.shape.slots.min(1) }).nullable() }))
      .output(z.object({ setId: zId, following: z.array(zId), own: z.array(zId) })),
  },
  // The posting calendar feed (#862): owners and admins make (replacing the live one) and revoke it; the token is in
  // the create answer only. Everyone sees whether there is one.
  calendarFeed: {
    get: oc.input(z.object({})).output(z.object({ createdAt: z.string(), createdBy: zId }).nullable()),
    create: oc.input(z.strictObject({})).output(z.object({ token: z.string() })),
    revoke: oc.input(z.strictObject({})).output(z.object({ revoked: z.boolean() })),
  },
  // Notes on calendar dates (#794): owners, admins and members save and remove them; everyone reads the ones that
  // overlap the days shown.
  calendarNotes: {
    list: oc
      .input(z.strictObject({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }))
      .output(z.array(z.object({ id: zId, startsOn: z.string(), endsOn: z.string(), title: z.string(), color: z.enum(SOCIAL_LABEL_COLORS), updatedBy: zId, updatedAt: z.string() }))),
    save: oc
      .input(
        z.strictObject({
          noteId: zId.optional(),
          startsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          endsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          title: z.string().trim().min(1).max(120),
          color: z.enum(SOCIAL_LABEL_COLORS).optional(),
        }),
      )
      .output(z.object({ noteId: zId })),
    remove: oc.input(z.strictObject({ noteId: zId })).output(z.object({ noteId: zId, removed: z.boolean() })),
  },
  // The occasion campaign pack's button (#8177): the label, the calendar mark and three draft outlines for one occasion, with no AI.
  occasionPack: {
    create: oc
      .input(z.strictObject({ occasion: z.enum(SOCIAL_PACK_OCCASIONS), on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }))
      .output(z.object({ labelId: zId, noteId: zId, postIds: z.array(zId), labelName: z.string() })),
  },
  // The saved brand voice for AI drafts (#741): the org's and each channel's.
  brandVoices: {
    list: oc.input(z.object({})).output(z.array(z.object({ connectionId: zId.nullable(), description: z.string(), useWords: z.array(z.string()), avoidWords: z.array(z.string()), emoji: z.boolean(), updatedAt: z.string() }))),
    save: oc
      .input(z.strictObject({ connectionId: zId.nullable().optional(), description: z.string().trim().min(1).max(600), useWords: z.array(z.string().trim().min(1).max(40)).max(20), avoidWords: z.array(z.string().trim().min(1).max(40)).max(20), emoji: z.boolean() }))
      .output(z.object({ connectionId: zId.nullable() })),
    remove: oc.input(z.strictObject({ connectionId: zId.nullable().optional() })).output(z.object({ connectionId: zId.nullable(), removed: z.boolean() })),
  },
  // The org's logo watermark for post images (#834): the composer draws it on a copy of an image.
  watermark: {
    get: oc.input(z.object({})).output(z.object({ fileId: zId, mime: z.string(), corner: z.enum(SOCIAL_WATERMARK_CORNERS), scalePercent: z.number().int(), opacityPercent: z.number().int(), updatedAt: z.string() }).nullable()),
    save: oc
      .input(z.strictObject({ fileId: zId, corner: z.enum(SOCIAL_WATERMARK_CORNERS), scalePercent: z.number().int().min(5).max(50), opacityPercent: z.number().int().min(10).max(100) }))
      .output(z.object({ saved: z.boolean() })),
    remove: oc.input(z.strictObject({})).output(z.object({ removed: z.boolean() })),
  },
  // White-label client reports (#1053): every member reads the org's report branding; owners and admins save and
  // remove it. The logo is a data URL the browser made; the command checks its type, magic number and size.
  reportBranding: {
    get: oc.input(z.object({})).output(zSocialReportBrand.extend({ updatedAt: z.string() }).nullable()),
    save: oc.input(zSocialReportBrandingSave).output(z.object({ saved: z.boolean() })),
    remove: oc.input(z.strictObject({})).output(z.object({ removed: z.boolean() })),
  },
  // A hold on all of the org's publishing (#946), for a crisis or a mourning day: owners and admins put it on with a
  // reason and take it off; every member reads who put it on, when and why.
  publishing: {
    get: oc
      .input(z.object({}))
      .output(z.object({ held: z.boolean(), hold: z.object({ id: zId, reason: z.string(), heldBy: zId, heldByName: z.string().nullable(), heldAt: z.string() }).nullable() })),
    hold: oc.input(z.strictObject({ reason: z.string().trim().min(1).max(500) })).output(z.object({ holdId: zId, heldAt: z.string(), created: z.boolean() })),
    release: oc.input(z.strictObject({})).output(z.object({ released: z.boolean(), heldTooLong: z.number().int() })),
  },
  // The org's team chat for Social alerts (#863): a Telegram chat (bot token and chat) or a Discord webhook, and the
  // kinds of alert it gets. The server checks the target with the platform and seals it; no answer carries it back.
  chatAlert: {
    get: oc
      .input(z.object({}))
      .output(
        z
          .object({
            kind: z.enum(SOCIAL_CHAT_ALERT_TARGETS),
            events: z.array(z.enum(SOCIAL_CHAT_ALERT_KINDS)),
            label: z.string().nullable(),
            updatedAt: z.string(),
            // The last test line: when the worker tried it, and the code of why it did not go out (null: it did).
            lastTestAt: z.string().nullable(),
            lastTestCode: z.string().nullable(),
          })
          .nullable(),
      ),
    save: oc
      .input(
        z.discriminatedUnion('kind', [
          z.strictObject({ kind: z.literal('telegram'), botToken: z.string().trim().min(1).max(100), chatId: z.string().trim().min(1).max(100), events: z.array(z.enum(SOCIAL_CHAT_ALERT_KINDS)).min(1).max(4) }),
          z.strictObject({ kind: z.literal('discord'), webhookUrl: z.string().trim().min(1).max(300), events: z.array(z.enum(SOCIAL_CHAT_ALERT_KINDS)).min(1).max(4) }),
        ]),
      )
      .output(z.object({ saved: z.boolean() })),
    remove: oc.input(z.strictObject({})).output(z.object({ removed: z.boolean() })),
    // Asks the worker for one test line to the saved chat now; its outcome shows in get (lastTestAt, lastTestCode).
    test: oc.input(z.strictObject({})).output(z.object({ queued: z.boolean() })),
  },
  // Scheduled client report mail (#704): owners and admins set, pause, test and remove schedules.
  reportSchedules: {
    list: oc.input(z.object({})).output(z.array(zSocialReportSchedule)),
    save: oc.input(zSocialReportScheduleSave).output(z.object({ scheduleId: zId, nextRunAt: z.string() })),
    remove: oc.input(z.strictObject({ scheduleId: zId })).output(z.object({ scheduleId: zId })),
    test: oc.input(z.strictObject({ scheduleId: zId })).output(z.object({ runId: zId, mails: z.number().int(), suppressed: z.number().int() })),
  },
  // Link preview cards (#641): what a link's page says, read by the worker; shown in Ludy only.
  linkPreviews: {
    request: oc.input(z.strictObject({ url: z.string().min(1).max(2048) })).output(zSocialLinkPreview),
    get: oc.input(z.object({ url: z.string().min(1).max(2048) })).output(zSocialLinkPreview.nullable()),
  },
  // A channel's options for the composer (#1120): a Pinterest board's sections, read by the worker with the
  // channel's token; shown in Ludy only.
  channelOptions: {
    request: oc.input(z.strictObject({ connectionId: zId })).output(zSocialChannelOptions),
    get: oc.input(z.strictObject({ connectionId: zId })).output(zSocialChannelOptions.nullable()),
  },
  // In-app notifications (#637): each member reads, marks and turns off only their own.
  notifications: {
    list: oc.input(z.object({})).output(zSocialNotifications),
    read: oc.input(z.union([z.strictObject({ ids: z.array(zId).min(1).max(100) }), z.strictObject({ all: z.literal(true) })])).output(z.object({ read: z.number().int() })),
    mute: oc.input(z.strictObject({ kind: zSocialNotificationKind, muted: z.boolean() })).output(z.object({ kind: zSocialNotificationKind, muted: z.boolean() })),
    // The viewer's Social emails on or off (#579).
    mail: oc.input(z.strictObject({ enabled: z.boolean() })).output(z.object({ enabled: z.boolean() })),
  },
  // Per-org switch per campaign pack occasion (#8318): default ON, owners and admins toggle in Social settings.
  occasions: {
    off: oc.input(z.object({})).output(zEngageWakeOccasions),
    set: oc
      .input(z.strictObject({ occasion: zSocialPackOccasion, enabled: z.boolean() }))
      .output(z.strictObject({ occasion: zSocialPackOccasion, enabled: z.boolean() })),
  },
  // Account growth (#645): each channel's daily followers and reach over the last days.
  accounts: {
    trends: oc.input(z.object({ days: z.number().int().min(1).max(366) })).output(z.array(zSocialAccountTrend)),
  },
  // Posts waiting for the viewer's review (#749), for the kernel inbox: empty for members and viewers.
  reviewInbox: oc.input(z.object({})).output(
    z.object({
      items: z.array(
        z.object({
          postId: zId,
          title: z.string().nullable(),
          excerpt: z.string(),
          channels: z.array(z.object({ variantId: zId, provider: z.string(), displayName: z.string() })),
          at: z.string().nullable(),
          submittedAt: z.string(),
        }),
      ),
      total: z.number().int().min(0),
    }),
  ),
  // Channels and posts that need a person (#771), for the kernel inbox: empty for members and viewers.
  attentionInbox: oc.input(z.object({})).output(
    z.object({
      channels: z.array(z.object({ connectionId: zId, provider: z.string(), displayName: z.string(), status: z.enum(['expired', 'error']) })),
      posts: z.array(
        z.object({
          postId: zId,
          excerpt: z.string(),
          channels: z.array(z.object({ variantId: zId, provider: z.string(), displayName: z.string(), status: z.string(), errorCode: z.string().nullable() })),
          updatedAt: z.string(),
        }),
      ),
      total: z.number().int().min(0),
    }),
  ),
  // Client review links (#589): owners and admins make and revoke them; the token is in the create answer only.
  reviewLinks: {
    list: oc.input(z.object({ postId: zId })).output(zSocialReviewLinks),
    live: oc.input(z.object({})).output(z.array(zSocialReviewLinkLive)),
    create: oc.input(z.strictObject({ postId: zId, days: z.number().int().min(1).max(30).optional() })).output(z.object({ linkId: zId, token: z.string(), expiresAt: z.string() })),
    // A plan link (#902): one link for several posts, answered one by one; the token is in this answer only.
    createPlan: oc.input(zSocialReviewPlanCreate).output(z.object({ linkId: zId, token: z.string(), expiresAt: z.string(), posts: z.number().int().min(1) })),
    plans: oc.input(z.object({})).output(z.array(zSocialReviewPlanLink)),
    // postId is null for a plan link.
    revoke: oc.input(z.strictObject({ linkId: zId })).output(z.object({ linkId: zId, postId: zId.nullable() })),
    // The team's reply under a client's answer (#1301), members and above; null or empty text clears it.
    reply: oc.input(zSocialReviewReplyInput).output(z.object({ feedbackId: zId, postId: zId, reply: zSocialReviewReply.nullable() })),
    // Mark a client review feedback comment resolved or reopen it (#9796), editors+ (members and above).
    resolve: oc.input(z.strictObject({ feedbackId: zId })).output(zSocialReviewResolveResult),
    reopen: oc.input(z.strictObject({ feedbackId: zId })).output(zSocialReviewResolveResult),
  },
  // The media library (S9): the org's post images, newest first, and the posts that show one. Members tag files and
  // the list filters by one tag, whatever its case (#904); tags lists the org's tags for the filter.
  media: {
    list: oc
      .input(
        z.object({
          search: z.string().trim().max(200).optional(),
          tag: z.string().max(200).optional(),
          before: z.strictObject({ createdAt: z.iso.datetime({ offset: true }), fileId: zId }).optional(),
          limit: z.number().int().min(1).max(100).optional(),
          // Only files the caller may use (#1196): a member limited to some channels gets no other channel's own media.
          // Never archived files (#1302).
          usable: z.boolean().optional(),
          // The archived files alone (#1302); without it the list leaves them out.
          archived: z.boolean().optional(),
        }),
      )
      .output(z.object({ items: z.array(zSocialLibraryItem), more: z.boolean() })),
    // The CSV import's media (#1258): files by name or id, and image URLs fetched into the library by the API (members
    // and above; the URLs within a per-member and per-org budget, never from the browser).
    resolve: oc.input(zSocialMediaResolve).output(zSocialMediaResolved),
    fetchUrls: oc.input(zSocialMediaFetchUrls).output(zSocialMediaFetched),
    usage: oc.input(z.object({ fileId: zId })).output(z.array(zSocialLibraryUse)),
    tags: oc.input(z.object({})).output(z.array(zSocialMediaTagCount)),
    tag: oc.input(z.strictObject({ fileId: zId, tags: z.array(z.string().max(200)).min(1).max(20) })).output(z.object({ fileId: zId, tags: z.array(z.string()) })),
    untag: oc.input(z.strictObject({ fileId: zId, tags: z.array(z.string().max(200)).min(1).max(20) })).output(z.object({ fileId: zId, tags: z.array(z.string()) })),
    // Take files out of the library and its pickers, or bring them back (#1302), members and above, on files they may
    // use; posts that already use an archived file keep it. Each lists the files it changed.
    archive: oc.input(zSocialMediaArchive).output(z.object({ archived: z.array(zId) })),
    restore: oc.input(zSocialMediaArchive).output(z.object({ restored: z.array(zId) })),
  },
  // Stock photos from Pexels (#1106), when the deployment set MEDIA_PEXELS_API_KEY: status says whether they are
  // offered; search and save are for members and above, and answer STOCK_PHOTOS_DISABLED without the key. The key
  // stays on the server, and so does every request to Pexels: thumbnails come back as data: URLs.
  stockPhotos: {
    status: oc.input(z.object({})).output(z.object({ enabled: z.boolean(), provider: z.literal('pexels') })),
    search: oc.input(zSocialStockSearch).output(zSocialStockResults),
    save: oc.input(zSocialStockSave).output(zSocialStockSaved),
  },
  variants: {
    update: oc.input(zSocialVariantUpdate).output(z.object({ variantId: zId, revision: z.number().int(), changed: z.boolean() })),
    // waiting: variants approved by this reviewer that still need another person's approval (their channel's policy).
    decide: oc.input(zSocialDecide).output(z.object({ postId: zId, decision: z.string(), variants: z.array(zId), waiting: z.array(zId) })),
    schedule: oc.input(zSocialSchedule).output(z.object({ postId: zId, scheduled: z.array(z.object({ variantId: zId, at: z.string() })) })),
    unschedule: oc.input(z.strictObject({ variantIds: z.array(zId).min(1).max(20) })).output(z.object({ postId: zId, variants: z.array(zId) })),
    // Post a published channel's first comment again (#587), after a failure or an unclear answer.
    retryComment: oc.input(z.strictObject({ variantId: zId })).output(z.object({ variantId: zId })),
    // Post the rest of a published channel's thread (#742), from the first part not out.
    retryThread: oc.input(z.strictObject({ variantId: zId })).output(z.object({ variantId: zId })),
    // A scheduled variant at another time, its approvals kept (#580).
    reschedule: oc.input(z.strictObject({ variantId: zId, at: z.iso.datetime({ offset: true }), expectedAt: z.iso.datetime({ offset: true }).optional() })).output(z.object({ postId: zId, variantId: zId, at: z.string() })),
    cancel: oc.input(z.strictObject({ variantIds: z.array(zId).min(1).max(20) })).output(z.object({ postId: zId, variants: z.array(zId) })),
    // Publish failed or needs_attention variants again now (a new attempt).
    retry: oc.input(z.strictObject({ variantIds: z.array(zId).min(1).max(20) })).output(z.object({ postId: zId, variants: z.array(zId) })),
    // Take a published channel down from its platform (#860), owners and admins, with an optional reason. The worker
    // makes the call; queued false: an earlier ask is still on its way, or it is removed already.
    remove: oc
      .input(z.strictObject({ variantId: zId, reason: z.string().trim().max(500).optional() }))
      .output(z.object({ postId: zId, variantId: zId, status: z.enum(SOCIAL_VARIANT_STATUSES), queued: z.boolean() })),
    // Correct a published channel's text on its platform (#1223), owners and admins: the channel's new own text (its
    // signature is appended as at publish), the revision they saw and the review checklist items they ticked. The
    // worker makes the call; the variant changes once the platform confirms it.
    editPublished: oc
      .input(z.strictObject({ variantId: zId, revision: z.number().int().positive(), body: z.string().max(100_000), checks: z.array(zId).max(SOCIAL_REVIEW_CHECKS_MAX).optional() }))
      .output(z.object({ postId: zId, variantId: zId, revision: z.number().int(), queued: z.boolean() })),
    // Settle needs_attention variants: on the platform after all, or dropped.
    resolve: oc
      .input(z.strictObject({ variantIds: z.array(zId).min(1).max(20), outcome: z.enum(['published', 'dropped']), url: z.url({ protocol: /^https?$/ }).max(2000).nullable().optional() }))
      .output(z.object({ postId: zId, variants: z.array(zId), outcome: z.enum(['published', 'dropped']) })),
  },
  // Review policy per channel (S9): how many different people approve a variant before it may be scheduled.
  policies: {
    list: oc.input(z.object({})).output(z.array(z.object({ connectionId: zId, approvalsRequired: z.number().int(), reviewReminders: z.boolean(), shortLinks: z.boolean(), fourEyes: z.boolean(), clientApproval: z.boolean(), signature: z.string().nullable(), updatedBy: zId, updatedAt: z.string() }))),
    set: oc
      .input(z.strictObject({ connectionId: zId, approvalsRequired: z.number().int().min(1).max(3) }))
      .output(z.object({ connectionId: zId, approvalsRequired: z.number().int(), approved: z.array(zId) })),
    // Whether the channel's reviewers are reminded of posts waiting for review (#703).
    setReminders: oc.input(z.strictObject({ connectionId: zId, reviewReminders: z.boolean() })).output(z.object({ connectionId: zId, reviewReminders: z.boolean() })),
    // Whether the channel's links go through Ludy's short links, to count clicks (#706).
    setShortLinks: oc.input(z.strictObject({ connectionId: zId, shortLinks: z.boolean() })).output(z.object({ connectionId: zId, shortLinks: z.boolean() })),
    // Four-eyes (#740): owners only.
    setFourEyes: oc.input(z.strictObject({ connectionId: zId, fourEyes: z.boolean() })).output(z.object({ connectionId: zId, fourEyes: z.boolean() })),
    // The client's approval on a review link as a review step (#770): owners only.
    setClientApproval: oc.input(z.strictObject({ connectionId: zId, clientApproval: z.boolean() })).output(z.object({ connectionId: zId, clientApproval: z.boolean(), approved: z.array(zId) })),
    // The channel's signature (#1190), copied into the posts it is added to from now on; null clears it.
    setSignature: oc.input(z.strictObject({ connectionId: zId, signature: z.string().max(2000).nullable() })).output(z.object({ connectionId: zId, signature: z.string().nullable() })),
  },
  // Variants waiting paused on each channel (expired or disconnected), for the channels screen.
  channels: {
    waiting: oc.input(z.object({})).output(z.array(z.object({ connectionId: zId, paused: z.number().int() }))),
    // Synced real channel profile avatars (#9013), scoped to the caller's allowed channels.
    avatars: oc
      .input(z.object({}))
      .output(z.array(z.object({ connectionId: zId, avatarDataUrl: z.string().nullable(), avatarSyncedAt: z.string().nullable() }))),
    // Queues a background worker sync for connected channel avatars (#9013, owners and admins).
    syncAvatars: oc
      .input(z.strictObject({ connectionIds: z.array(zId).max(50).optional() }))
      .output(z.object({ queued: z.boolean(), channels: z.number().int().min(0) })),
  },
  queues: {
    get: oc.input(z.object({ connectionId: zId })).output(zSocialQueue),
    // The open slots in a range, for the calendar (#1158).
    openSlots: oc.input(zSocialQueueOpenSlotsInput).output(zSocialQueueOpenSlots),
    set: oc.input(zSocialQueueSet).output(z.object({ queueId: zId, moved: z.array(z.object({ variantId: zId, at: z.string().nullable() })) })),
    // Reordering (#1020), owners and admins: only queued posts that may move trade their slot times.
    shuffle: oc.input(zSocialQueueShuffle).output(zSocialQueueReorder),
    moveToFront: oc.input(zSocialQueueMoveToFront).output(zSocialQueueReorder),
    // "Dùng lịch theo nhóm" (#9256), owners and admins: the channel follows the shared queue of a set holding it, or
    // (setId null) keeps its slots as its own.
    followSet: oc
      .input(z.strictObject({ connectionId: zId, setId: zId.nullable() }))
      .output(z.object({ setId: zId.nullable(), queueId: zId, moved: z.array(z.object({ variantId: zId, at: z.string().nullable() })) })),
  },
  // BYO social listening & review connector (#9894).
  listening: socialListeningContract,
  // Campaign landing pages & lead forms (/p/<slug>) feeding CRM pipelines (#12123).
  landingPages: socialLandingPagesContract,
  // Offline-to-online campaign QR studio & printable counter/packaging cards (/q/<code>) (#12630).
  campaignQr: socialCampaignQrContract,
  // Unified multi-channel campaign workspace & combined ROI board (#12848, Wave I4).
  campaigns: socialCampaignsContract,
  // Scoped organization API keys for /api/v1/social/* external REST publishing (#13453).
  apiKeys: socialApiKeysContract,
};
