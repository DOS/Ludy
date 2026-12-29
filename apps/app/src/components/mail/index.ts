// SPDX-License-Identifier: AGPL-3.0-only
// Public exports for Ludy Mail 3-pane webmail UI components (Slice 3a).
export {
  MailComposer,
  type MailComposerLabels,
  type MailComposerProps,
} from './mail-composer.tsx';
export {
  applyPlainTextList,
  computeMinimalTextDiff,
  extractDroppedFiles,
  hasDraggedFiles,
  insertPlainTextLink,
  partitionDroppedFilesBySize,
  validateMailLinkUrl,
  type MailLinkValidationError,
  type MailLinkValidationResult,
  type TextEditResult,
} from './mail-composer-format.ts';
export { MailFolderRail, type MailFolderRailProps } from './mail-folder-rail.tsx';
export { MailMessageFrame, type MailMessageFrameProps } from './mail-message-frame.tsx';
export { MailThreadList, type MailThreadListLabels, type MailThreadListProps } from './mail-thread-list.tsx';
export {
  MailThreadPrintDialog,
  type MailThreadPrintDialogProps,
  type MailThreadPrintLabels,
} from './mail-thread-print-dialog.tsx';
export { MailThreadReader, type MailThreadReaderLabels, type MailThreadReaderProps } from './mail-thread-reader.tsx';
export { MailWorkspace, type MailWorkspaceProps } from './mail-workspace.tsx';
export {
  buildEmlFilename,
  buildMessageEml,
  buildThreadEml,
  downloadEmlFile,
  encodeBase64MimeBody,
  encodeRfc2047Header,
  formatRfc5322Date,
  formatRfc5322Mailbox,
  formatRfc5322MailboxList,
  sanitizeMessageIdHeader,
  sanitizeRfc5322HeaderValue,
} from './mail-export.ts';
export {
  composeMailServerSearchQuery,
  composeMailServerSenderQuery,
  foldMailSearchText,
  hasParsedMailSearchFilters,
  insertMailSearchToken,
  parseMailSearchQuery,
  removeMailSearchToken,
  threadMatchesFilterFlags,
  threadMatchesFromTerms,
  threadMatchesParsedSearch,
  type MailSearchFilterFlags,
  type MailSearchToken,
  type MailSearchTokenKind,
  type ParsedMailSearchQuery,
} from './mail-search-filters.ts';
export {
  MAIL_ACCOUNT_STATUS_LABELS,
  MAIL_AI_CATEGORY_LABELS,
  MAIL_FOLDER_LABELS,
  MAIL_MAX_RECIPIENTS,
  MAIL_SANDBOX_POLICY,
  MAIL_SHORTCUTS,
  differentReplyTo,
  formatAttachmentSize,
  formatMailAddress,
  formatMailTimestamp,
  formatParticipantLabel,
  isEditableKeyboardTarget,
  isSafePreviewUrl,
  isValidEmailAddress,
  normalizeEmailAddress,
  parseEmailInputList,
  resolvePreviewUrl,
  sanitizeAttachmentFilename,
} from './mail-utils.ts';
export type {
  MailAccountStatus,
  MailAccountView,
  MailAddress,
  MailAiActionItem,
  MailAiCategory,
  MailAiReplyDraftProposal,
  MailAttachmentView,
  MailComposerAttachment,
  MailComposerDraft,
  MailComposerMode,
  MailComposerSendPayload,
  MailDraftConflict,
  MailDraftVisibility,
  MailFolderKind,
  MailFolderView,
  MailMemberRole,
  MailMessageStatus,
  MailMessageView,
  MailMobilePane,
  MailProvider,
  MailQuickFilter,
  MailScope,
  MailSignatureOption,
  MailSyncStatus,
  MailThreadDetailView,
  MailThreadSummaryView,
} from './types.ts';
