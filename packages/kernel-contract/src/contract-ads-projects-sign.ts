// SPDX-License-Identifier: AGPL-3.0-only
import { oc } from '@orpc/contract';
import { z } from 'zod';
import {
  zId,
} from './schemas.ts';
import {
  zProjectCommsAttachmentDeleteInput,
  zProjectCommsAttachmentDeleteResult,
  zProjectCommsAttachmentListInput,
  zProjectCommsAttachmentListResult,
  zProjectCommsBookmarkAddInput,
  zProjectCommsBookmarkMutateResult,
  zProjectCommsBookmarkRemoveInput,
  zProjectCommsBookmarksListInput,
  zProjectCommsBookmarksListResult,
  zProjectCommsChannelCreateInput,
  zProjectCommsChannelListInput,
  zProjectCommsChannelListResult,
  zProjectCommsChannelMutateResult,
  zProjectCommsChannelUpdateInput,
  zProjectCommsCheckinBlockerSummaryInput,
  zProjectCommsCheckinBlockerSummaryResult,
  zProjectCommsCheckinCreateInput,
  zProjectCommsCheckinCreateResult,
  zProjectCommsCheckinListInput,
  zProjectCommsCheckinListResult,
  zProjectCommsDecisionNoteDraftInput,
  zProjectCommsDecisionNoteDraftResult,
  zProjectCommsInboxListInput,
  zProjectCommsInboxListResult,
  zProjectCommsMessageConvertToTaskInput,
  zProjectCommsMessageConvertToTaskResult,
  zProjectCommsMessageCreateInput,
  zProjectCommsMessageCreateResult,
  zProjectCommsMessageMutateResult,
  zProjectCommsMessageOriginForTaskInput,
  zProjectCommsMessageOriginForTaskResult,
  zProjectCommsMessageReactInput,
  zProjectCommsMessageUpdateInput,
  zProjectCommsPollCloseInput,
  zProjectCommsPollCreateInput,
  zProjectCommsPollCreateResult,
  zProjectCommsPollMutateResult,
  zProjectCommsPollVoteInput,
  zProjectCommsScheduledCancelInput,
  zProjectCommsScheduledCancelResult,
  zProjectCommsScheduledListInput,
  zProjectCommsScheduledListResult,
  zProjectCommsScheduledUpdateInput,
  zProjectCommsScheduledUpdateResult,
  zProjectCommsSearchInput,
  zProjectCommsSearchResult,
  zProjectCommsThreadCreateInput,
  zProjectCommsThreadCreateResult,
  zProjectCommsThreadDigestInput,
  zProjectCommsThreadDigestResult,
  zProjectCommsThreadGetInput,
  zProjectCommsThreadGetResult,
  zProjectCommsThreadListInput,
  zProjectCommsThreadListResult,
  zProjectCommsThreadMarkReadInput,
  zProjectCommsThreadMarkReadResult,
  zProjectCommsThreadMutateResult,
  zProjectCommsThreadUpdateInput,
} from './projects-comms.ts';
import {
  zNoteWritten,
} from './notes.ts';
import {
  COLUMN_CREATE_PLACEMENT_ISSUE,
  DELETE_SAME_FALLBACK_COLUMN_ISSUE,
  REORDER_SAME_COLUMN_ISSUE,
  TASK_MOVE_COLUMN_PLACEMENT_ISSUE,
  distinctDeleteFallbackColumn,
  distinctColumnReorderTargets,
  validColumnCreatePlacement,
  validTaskMoveColumnPlacement,
  zProjectArchive,
  zProjectBoard,
  zProjectBoardInput,
  zProjectCandidateTask,
  zProjectColumnCreateFields,
  zProjectColumnDeleteFields,
  zProjectColumnDeleteResult,
  zProjectColumnInitDefaultsInput,
  zProjectColumnInitDefaultsResult,
  zProjectColumnMutateResult,
  zProjectColumnReorderFields,
  zProjectColumnReorderResult,
  zProjectColumnUpdateInput,
  zProjectCreate,
  zProjectCreateFromTemplateFields,
  zProjectCreateFromTemplateResult,
  zProjectDetail,
  zProjectListInput,
  zProjectListResult,
  zProjectPortfolioExecutiveBriefInput,
  zProjectPortfolioExecutiveBriefResult,
  zProjectPortfolioOverviewInput,
  zProjectPortfolioOverviewResult,
  zProjectMemberMutate,
  zProjectSetOwner,
  zProjectSetStatus,
  zProjectStatus,
  zProjectTaskCreate,
  zProjectTaskMoveColumnFields,
  zProjectTaskMoveColumnResult,
  zProjectTaskMutate,
  zProjectTaskProjectEntry,
  zProjectTaskProjectsInput,
  zProjectTaskRecurrenceClearInput,
  zProjectTaskRecurrenceClearResult,
  zProjectTaskRecurrenceGetInput,
  zProjectTaskRecurrenceSetInput,
  zProjectTaskRecurrenceView,
  zProjectTaskSetDatesInput,
  zProjectTaskSetDatesResult,
  zProjectTimeline,
  zProjectTimelineInput,
  zProjectDependencyAddInput,
  zProjectDependencyAddResult,
  zProjectDependencyListInput,
  zProjectDependencyListResult,
  zProjectDependencyRemoveInput,
  zProjectDependencyRemoveResult,
  zProjectTaskReorderFields,
  zProjectTaskReorderResult,
  zProjectCycleCompleteInput,
  zProjectCycleCompleteResult,
  zProjectCycleCreateInput,
  zProjectCycleDeleteInput,
  zProjectCycleDeleteResult,
  zProjectCycleListInput,
  zProjectCycleListResult,
  zProjectCycleMetrics,
  zProjectCycleMetricsInput,
  zProjectCycleMutateResult,
  zProjectCycleStartInput,
  zProjectCycleSummary,
  zProjectCycleSummaryInput,
  zProjectCycleUpdateInput,
  zProjectTaskSetCycleInput,
  zProjectTaskSetCycleResult,
  zProjectTaskSetEstimateInput,
  zProjectTaskSetEstimateResult,
  zProjectTaskSetPointsInput,
  zProjectTaskSetPointsResult,
  zProjectCapacityUpsertInput,
  zProjectCapacityUpsertResult,
  zProjectWorkloadExportCsvInput,
  zProjectWorkloadExportCsvResult,
  zProjectWorkloadRebalanceAssistInput,
  zProjectWorkloadRebalanceAssistResult,
  zProjectWorkloadRebalanceFields,
  zProjectWorkloadRebalanceResult,
  zProjectWorkloadSummary,
  zProjectWorkloadSummaryInput,
  validWorkloadRebalanceInput,
  PROJECT_WORKLOAD_REBALANCE_ISSUE,
  distinctReorderTargets,
  REORDER_SAME_TASK_ISSUE,
  validTemplateCreateFromSource,
  validTemplateCreateSource,
  TEMPLATE_CREATE_FROM_SOURCE_ISSUE,
  TEMPLATE_CREATE_SOURCE_ISSUE,
  zProjectTasksFromNoteConfirmInput,
  zProjectTasksFromNoteConfirmResult,
  zProjectTasksFromNoteInput,
  zProjectTasksFromSourceConfirmInput,
  zProjectTasksFromSourceConfirmResult,
  zProjectTasksFromSourceInput,
  zProjectTasksFromSourceResult,
  zProjectTasksFromNoteResult,
  zProjectTasksFromNoteStatus,
  zProjectTemplateArchiveInput,
  zProjectTemplateArchiveResult,
  zProjectTemplateCreateFields,
  zProjectTemplateCreateResult,
  zProjectTemplateListInput,
  zProjectTemplateListResult,
  zProjectTimeDeleteInput,
  zProjectTimeDeleteResult,
  zProjectTimeExportCsvInput,
  zProjectTimeExportCsvResult,
  zProjectTimeInvoiceHandoffInput,
  zProjectTimeInvoiceHandoffResult,
  zProjectTimeLogFields,
  zProjectTimeMarkBilledInput,
  zProjectTimeMarkBilledResult,
  zProjectTimeMutateResult,
  zProjectTimeStartInput,
  zProjectTimeStartResult,
  zProjectTimeStopInput,
  zProjectTimeStopResult,
  zProjectTimeSummaryInput,
  zProjectTimeSummaryResult,
  zProjectTimeUnmarkBilledInput,
  zProjectTimeUnmarkBilledResult,
  zProjectRetainerRolloverInput,
  zProjectRetainerRolloverResult,
  zProjectBudgetHealthBriefInput,
  zProjectBudgetHealthBriefResult,
  zProjectTimeUpdateFields,
  validTimeLogRange,
  validTimeUpdateRange,
  PROJECT_TIME_LOG_RANGE_ISSUE,
  PROJECT_TIME_UPDATE_RANGE_ISSUE,
  PROJECT_LABEL_UPDATE_ISSUE,
  PROJECT_MILESTONE_UPDATE_ISSUE,
  PROJECT_TASK_SET_METADATA_ISSUE,
  validLabelUpdateInput,
  validMilestoneUpdateInput,
  validTaskSetMetadataInput,
  zProjectLabelCreateInput,
  zProjectLabelDeleteInput,
  zProjectLabelDeleteResult,
  zProjectLabelMutateResult,
  zProjectLabelUpdateFields,
  zProjectLabelsListInput,
  zProjectLabelsListResult,
  zProjectMilestoneCreateInput,
  zProjectMilestoneDeleteInput,
  zProjectMilestoneDeleteResult,
  zProjectMilestoneMutateResult,
  zProjectMilestoneUpdateFields,
  zProjectMilestonesListInput,
  zProjectMilestonesListResult,
  zProjectTaskSetMetadataFields,
  zProjectTaskSetMetadataResult,
  validIssueTemplateUpdateInput,
  PROJECT_ISSUE_TEMPLATE_UPDATE_ISSUE,
  PROJECT_TASK_BULK_UPDATE_ISSUE,
  PROJECT_TASK_BULK_UPDATE_UNIQUE_CUSTOM_FIELDS_ISSUE,
  PROJECT_TASK_BULK_UPDATE_UNIQUE_IDS_ISSUE,
  uniqueBulkCustomFieldIds,
  uniqueBulkTaskIds,
  validProjectTaskBulkUpdateInput,
  zProjectIssueTemplatesListInput,
  zProjectSavedViewDeleteInput,
  zProjectSavedViewDeleteResult,
  zProjectSavedViewListInput,
  zProjectSavedViewListResult,
  zProjectSavedViewRenameInput,
  zProjectSavedViewRenameResult,
  zProjectSavedViewSaveNewInput,
  zProjectSavedViewSaveResult,
  zProjectSavedViewSaveUpdateInput,
  zProjectSavedViewSetSharedInput,
  zProjectSavedViewSetSharedResult,
  zProjectGoalCheckinInput,
  zProjectGoalCheckinsInput,
  zProjectGoalCheckinsResult,
  zProjectGoalCreateInput,
  zProjectGoalDeleteInput,
  zProjectGoalDeleteResult,
  zProjectGoalDraftCheckinInput,
  zProjectGoalDraftCheckinOutput,
  zProjectGoalLinkFields,
  validProjectGoalLinkTarget,
  PROJECT_GOAL_LINK_TARGET_ISSUE,
  zProjectGoalLinkResult,
  zProjectGoalListInput,
  zProjectGoalListResult,
  zProjectGoalMutateResult,
  zProjectGoalUnlinkByIdInput,
  zProjectGoalUnlinkByTupleFields,
  zProjectGoalUnlinkResult,
  zProjectGoalUpdateFields,
  validProjectGoalUpdateInput,
  PROJECT_GOAL_UPDATE_ISSUE,
  zProjectGoalsToggleInput,
  zProjectSettingsGetInput,
  zProjectSettingsResult,
  zProjectTaskBulkUpdateFields,
  zProjectTaskBulkUpdateResult,
  zProjectIssueTemplatesListResult,
  zProjectIssueTemplateCreateInput,
  zProjectIssueTemplateUpdateFields,
  zProjectIssueTemplateMutateResult,
  zProjectIssueTemplateDeleteInput,
  zProjectIssueTemplateDeleteResult,
  validProjectIssueTriageSuggestInput,
  PROJECT_ISSUE_TRIAGE_SUGGEST_SOURCE_ISSUE,
  zProjectIssueTriageSuggestFields,
  zProjectIssueTriageSuggestResult,
  zProjectDeliveryAnalyticsInput,
  zProjectDeliveryAnalytics,
  zProjectDeliveryInsightsInput,
  zProjectDeliveryInsightsResult,
  zProjectTaskListSubIssuesInput,
  zProjectTaskListSubIssuesResult,
  zProjectTaskCreateSubIssueInput,
  zProjectTaskCreateSubIssueResult,
  zProjectTaskSetParentInput,
  zProjectTaskSetParentResult,
  zProjectTaskAttachmentListInput,
  zProjectTaskAttachmentListResult,
  zProjectTaskAttachmentDeleteInput,
  zProjectTaskAttachmentDeleteResult,
  zProjectAttachmentSetPortalCuratedInput,
  zProjectAttachmentSetPortalCuratedResult,
  zProjectUpdate,
  zProjectWeeklyStatus,
  zProjectWeeklyStatusInput,
  zProjectWeeklyStatusSendMailInput,
  zProjectWeeklyStatusSendMailResult,
  zProjectWeeklyStatusShareNoteInput,
} from './projects.ts';
import {
  PROJECT_CUSTOM_FIELD_OPTIONS_ISSUE,
  PROJECT_CUSTOM_FIELD_REORDER_DUPLICATE_ISSUE,
  PROJECT_CUSTOM_FIELD_UPDATE_ISSUE,
  uniqueCustomFieldReorderIds,
  validCustomFieldCreateOptions,
  validCustomFieldUpdateInput,
  zProjectCustomFieldArchiveInput,
  zProjectCustomFieldArchiveResult,
  zProjectCustomFieldCreateFields,
  zProjectCustomFieldMutateResult,
  zProjectCustomFieldReorderFields,
  zProjectCustomFieldReorderResult,
  zProjectCustomFieldsListInput,
  zProjectCustomFieldsListResult,
  zProjectCustomFieldsSuggestFillInput,
  zProjectCustomFieldsSuggestFillResult,
  zProjectCustomFieldsSuggestSchemaInput,
  zProjectCustomFieldsSuggestSchemaResult,
  zProjectCustomFieldUpdateFields,
  zProjectTaskSetCustomFieldInput,
  zProjectTaskSetCustomFieldResult,
} from './projects-custom-fields.ts';
import {
  zProjectAutomationDraftRuleInput,
  zProjectAutomationDraftRuleResult,
  zProjectAutomationProposal,
  zProjectAutomationProposalApproveResult,
  zProjectAutomationProposalCreateInput,
  zProjectAutomationProposalDecideInput,
  zProjectAutomationProposalHydrateVyInput,
  zProjectAutomationProposalHydrateVyOutput,
  zProjectAutomationProposalsListInput,
  zProjectAutomationProposalsListResult,
  zProjectAutomationProposalUpdateDraftInput,
  zProjectAutomationRecommendationsInput,
  zProjectAutomationRecommendationsResult,
  zProjectAutomationRule,
  zProjectAutomationRuleCreateInput,
  zProjectAutomationRuleDeleteInput,
  zProjectAutomationRulesListInput,
  zProjectAutomationRulesListResult,
  zProjectAutomationRuleUpdateInput,
  zProjectAutomationRunRetryInput,
  zProjectAutomationRunRetryResult,
  zProjectAutomationRunsListInput,
  zProjectAutomationRunsListResult,
  zProjectAutomationSimulateInput,
  zProjectAutomationSimulateResult,
  zProjectAutomationSlaSummaryInput,
  zProjectAutomationSlaSummaryResult,
  zProjectAutomationVySuggestInput,
  zProjectAutomationVySuggestResult,
} from './projects-automations.ts';
import {
  zProjectIntakeFormCreateInput,
  zProjectIntakeFormCreateResult,
  zProjectIntakeFormListInput,
  zProjectIntakeFormListResult,
  zProjectIntakeFormMutateResult,
  zProjectIntakeFormRevokeInput,
  zProjectIntakeFormUpdateResult,
  zProjectIntakeFormUpdateRpcInput,
  zProjectPortalFeedbackConvertToTaskInput,
  zProjectPortalFeedbackConvertToTaskResult,
  zProjectPortalFeedbackDigestInput,
  zProjectPortalFeedbackDigestResult,
  zProjectPortalFeedbackListInput,
  zProjectPortalFeedbackListResult,
  zProjectPortalFeedbackReplyInput,
  zProjectPortalFeedbackReplyResult,
  zProjectPortalFeedbackShareToCommsInput,
  zProjectPortalFeedbackShareToCommsResult,
  zProjectPortalLinkCreateInput,
  zProjectPortalLinkCreateResult,
  zProjectPortalLinkListInput,
  zProjectPortalLinkListResult,
  zProjectPortalLinkMutateResult,
  zProjectPortalLinkRevokeInput,
  zProjectPortalLinkRotateInput,
  zProjectPortalLinkUpdateInput,
  zProjectPortalTaskAddInput,
  zProjectPortalTaskMutateResult,
  zProjectPortalTaskRemoveInput,
  zProjectPortalTaskRemoveResult,
  zProjectPortalTaskReorderInput,
  zProjectPortalTaskReorderResult,
  zProjectPortalTaskUpdateInput,
  zProjectPortalUpdateDeleteInput,
  zProjectPortalUpdateDeleteResult,
  zProjectPortalUpdateDraftWithVyInput,
  zProjectPortalUpdateDraftWithVyResult,
  zProjectPortalUpdateMutateResult,
  zProjectPortalUpdatePublishInput,
  zProjectPortalUpdateSaveDraftInput,
} from './projects-portal.ts';
import {
  zRoadmapAdminItem,
  zRoadmapAnnouncement,
  zRoadmapAnnouncementCreateInput,
  zRoadmapAnnouncementDeleteInput,
  zRoadmapAnnouncementPublishInput,
  zRoadmapAnnouncementSendNotificationsInput,
  zRoadmapAnnouncementSendNotificationsResult,
  zRoadmapAnnouncementUpdateInput,
  zRoadmapBoardCreateInput,
  zRoadmapBoardDetailInput,
  zRoadmapBoardDetailResult,
  zRoadmapBoardListResult,
  zRoadmapBoardSummary,
  zRoadmapBoardUpdateInput,
  zRoadmapChangelogDraftInput,
  zRoadmapChangelogDraftResult,
  zRoadmapDedupeInput,
  zRoadmapDedupeResult,
  zRoadmapItemConvertToTaskInput,
  zRoadmapItemCreateInput,
  zRoadmapItemMergeInput,
  zRoadmapItemModerateInput,
  zRoadmapItemSyncStageInput,
  zRoadmapSignalCreateInput,
  zRoadmapSignalCreateResult,
  zRoadmapSignalDeleteInput,
  zRoadmapSignalDeleteResult,
  zRoadmapSignalListInput,
  zRoadmapSignalListResult,
  zRoadmapSignalMatchInput,
  zRoadmapSignalMatchResult,
  zRoadmapSignalRollupInput,
  zRoadmapSignalRollupResult,
} from './projects-roadmap.ts';
import {
  PROJECT_TRIAGE_SOURCE_PAIR_ISSUE,
  validProjectTriageSourcePair,
  zProjectIntakeReplyDraftInput,
  zProjectIntakeReplyDraftResult,
  zProjectTriageAcceptInput,
  zProjectTriageAcceptResult,
  zProjectTriageAssistInput,
  zProjectTriageAssistResult,
  zProjectTriageCreateFields,
  zProjectTriageDeclineInput,
  zProjectTriageIntakeAssistInput,
  zProjectTriageIntakeAssistResult,
  zProjectTriageListInput,
  zProjectTriageListResult,
  zProjectTriageMergeInput,
  zProjectTriageMutateResult,
  zProjectTriageReopenInput,
  zProjectTriageSnoozeInput,
} from './projects-triage.ts';
import {
  zGithubAppOAuthStartRpcInput,
  zGithubAppOAuthStartRpcResult,
  zGithubBindingGetInput,
  zGithubBindingGetResult,
  zGithubBindingSaveInput,
  zGithubBindingSaveResult,
  zGithubConnectAppRpcInput,
  zGithubConnectAppRpcResult,
  zBitbucketConnectRpcInput,
  zGithubConnectPatRpcInput,
  zGithubConnectPatRpcResult,
  zGitlabConnectRpcInput,
  zGithubListAvailableReposRpcInput,
  zGithubListAvailableReposRpcResult,
  zGithubProjectBindingView,
  zGithubRepoBindInput,
  zGithubRepoUnbindInput,
  zGithubRotatePatHookRpcInput,
  zGithubRotatePatHookRpcResult,
  zGithubSyncLogQueryInput,
  zGithubSyncLogQueryResult,
  zGithubPrSummaryRpcInput,
  zGithubPrSummaryRpcResult,
  zGithubIssueMatchRpcInput,
  zGithubIssueMatchRpcResult,
  zGithubCreateIssueRpcInput,
  zGithubCreateIssueResult,
  zGithubTaskLinkAddRpcInput,
  zGithubTaskLinkAddRpcResult,
  zGithubTaskLinkRemoveInput,
  zGithubTaskLinksQueryInput,
  zGithubTaskLinksQueryResult,
} from './projects-github.ts';
import {
  ADS_SANDBOX_CURRENCIES,
  zAdAccountLiveView,
  zAdAccountView,
  zAdsFlag,
  zAdsAccountConfigure,
  zAdsAccountDeleteHistory,
  zAdsCapLowerCall,
  zAdsCommitted,
  zAdsCommittedInput,
  zAdsChangeRequest,
  zAdsFlagSettingCall,
  zAdsFlagSettings,
  zAdsProposalView,
  zAdInvoiceView,
  zAdsInvoicesListInput,
  zAdsSummary,
  zAdsSummaryInput,
  zAdsManagedSpendInput,
  zAdsManagedSpendSummary,
  zAdsSyncRunView,
  zAdsWeeklyNote,
  zAdsWriteState,
} from './ads.ts';
import {
  zAdsBoostDraftCall,
  zAdsBoostDrafted,
  zAdsBoostOptions,
  zAdsBoostStatesInput,
  zAdsBoostStateView,
} from './ads-boost.ts';
import {
  zAdsBudgetLowerCall,
  zAdsManageCancelCall,
  zAdsManageChanged,
  zAdsManageStateView,
  zAdsManageSuggestion,
  zAdsObjectCall,
  zAdsScheduleShortenCall,
} from './ads-manage.ts';
import {
  zAdsCampaignDraftDiscardCall,
  zAdsCampaignDraftSaveCall,
  zAdsCampaignDraftView,
  zAdsCampaignRequestAsked,
  zAdsCampaignRequestCall,
  zAdsCampaignRequestView,
  zAdsFlightView,
  zAdsFlightsInput,
  zAdsLaunchCancelCall,
  zAdsLaunchLiveView,
  zAdsLaunchRetryCall,
  zAdsLaunchStopCall,
} from './ads-campaign.ts';
import {
  zEmailAudience,
  zEmailAudienceCreateCall,
  zEmailAudienceDetail,
  zEmailAudienceGetInput,
  zEmailAudienceList,
  zEmailAudienceListInput,
  zEmailAudienceMembersAddResult,
  zEmailAudienceMembersMutateCall,
  zEmailAudienceMembersRemoveResult,
  zEmailAudienceUpdateCall,
  zEmailCampaign,
  zEmailCampaignAnalytics,
  zEmailCampaignAiDraftCall,
  zEmailCampaignAiDraftResult,
  zEmailCampaignAiRewriteCall,
  zEmailCampaignAiRewriteResult,
  zEmailCampaignCreateCall,
  zEmailCampaignDecideCall,
  zEmailCampaignDetail,
  zEmailCampaignGetInput,
  zEmailCampaignList,
  zEmailCampaignListInput,
  zEmailCampaignRefCall,
  zEmailCampaignScheduleCall,
  zEmailCampaignTestSendCall,
  zEmailCampaignTestSendResult,
  zEmailCampaignUpdateCall,
  zEmailConsentHistory,
  zEmailConsentHistoryQuery,
  zEmailContact,
  zEmailContactCreateCall,
  zEmailContactList,
  zEmailContactListQuery,
  zEmailFrom,
  zEmailFromInput,
  zEmailGuardResumeCall,
  zEmailImportCommitCall,
  zEmailImportCommitResult,
  zEmailImportPreviewCall,
  zEmailImportPreviewResult,
  zEmailLintInput,
  zEmailLintResult,
  zEmailMarketingSetting,
  zEmailMarketingSettingUpdateCall,
  zEmailMarketingStatus,
  zEmailMessageListInput,
  zEmailMessageListResult,
  zEmailSenderDomain,
  zEmailSenderDomainAddCall,
  zEmailSenderDomainList,
  zEmailSenderDomainRefCall,
  zEmailSignupForm,
  zEmailSignupFormCreateCall,
  zEmailSignupFormList,
  zEmailSignupFormUpdateCall,
  zEmailSubscriptionChangeCall,
  zEmailSubscriptionSummary,
  zEmailTemplateCreateCall,
  zEmailTemplateDetail,
  zEmailTemplateGetInput,
  zEmailTemplateList,
  zEmailTemplatePublishResult,
  zEmailTemplateRefCall,
  zEmailTemplateSummary,
  zEmailTemplateUpdateCall,
  zEmailTopic,
  zEmailTopicCreateCall,
  zEmailTopicList,
  zEmailContactInviteCall,
  zEmailContactInviteResult,
  zEmailContactOptOutCall,
  zEmailContactOptOutResult,
  zEmailTopicUpdateCall,
  zEmailUnsubscribeTokenRevokeCall,
  zEmailUnsubscribeTokenRevokeResult,
} from './email.ts';
import {
  zSignApprovalBriefInput,
  zSignApprovalBriefResult,
  zSignEnvelopeApprovalConfigureInput,
  zSignEnvelopeApprovalDecideInput,
  zSignEnvelopeApprovalListInput,
  zSignEnvelopeApprovalReopenInput,
  zSignEnvelopeApprovalRequestInput,
  zSignEnvelopeApprovalStateResult,
  zSignEnvelopeApprovalWithdrawInput,
  zSignTemplateApproversSetInput,
  zSignTemplateApproversSetResult,
} from './sign-approval.ts';
import {
  zSignAcceptanceDraftInput,
  zSignAcceptanceDraftResult,
  zSignAuditReadinessAiInput,
  zSignAuditReadinessAiResult,
  zSignAiAnalysisRecord,
  zSignAiAnalyzeInput,
  zSignAiAnalyzeResult,
  zSignAiSuggestLogicInput,
  zSignAiSuggestLogicResult,
  zSignPostSealDraftInput,
  zSignPostSealDraftResult,
  zSignCaConnectionDisableInput,
  zSignCaConnectionRecord,
  zSignCaConnectionSaveInput,
  zSignCaConnectionTestInput,
  zSignCaRequestInitiateInput,
  zSignCaRequestListResult,
  zSignCaSettingsResult,
  zSignCaSigningRequestRecord,
  zSignCommentDraftReplyInput,
  zSignCommentDraftReplyResult,
  zSignCommentListInput,
  zSignCommentListResult,
  zSignCommentReplyInput,
  zSignCommentReplyResult,
  zSignCommentResolveInput,
  zSignCommentResolveResult,
  zSignDepositProfile,
  zSignDepositProfileClearInput,
  zSignDepositProfileClearResult,
  zSignDepositProfileGetResult,
  zSignDepositProfileUpsertInput,
  zSignDiffCompareInput,
  zSignEnvelopeDepositClearInput,
  zSignEnvelopeDepositClearResult,
  zSignEnvelopeDepositRecord,
  zSignEnvelopeDepositSetInput,
  zSignDiffCompareResult,
  zSignDossierFilterInput,
  zSignDossierReadinessResult,
  zSignDrafterPrefillFromBriefInput,
  zSignDrafterPrefillFromBriefResult,
  zSignDrafterProposeInput,
  zSignDrafterProposeResult,
  zSignDrafterRenderPdfInput,
  zSignDrafterRenderPdfResult,
  zSignFollowupDraftAiInput,
  zSignFollowupDraftAiResult,
  zSignFollowupRenderPdfInput,
  zSignEnvelopeBySourceInput,
  zSignEnvelopeBySourceResult,
  zSignEnvelopeAcknowledgeDeclineInput,
  zSignEnvelopeAcknowledgeDeclineResult,
  zSignEnvelopeArchiveExternalInput,
  zSignEnvelopeArchiveExternalResult,
  zSignEnvelopeCreateInput,
  zSignEnvelopeCreateFollowupInput,
  zSignEnvelopeCreateResult,
  zSignEnvelopeCreateRevisionInput,
  zSignEnvelopeCreateRevisionResult,
  zSignEnvelopeDuplicateInput,
  zSignEnvelopeDuplicateResult,
  zSignSignerDirectoryInput,
  zSignSignerDirectoryResult,
  zSignEnvelopeDetail,
  zSignEnvelopeEventsResult,
  zSignEnvelopeLineageResult,
  zSignEnvelopeListInput,
  zSignEnvelopeListResult,
  zSignEnvelopePulseInput,
  zSignEnvelopePulseResult,
  zSignAnalyticsSummaryInput,
  zSignAnalyticsSummaryResult,
  zSignEnvelopeSignerProgressInput,
  zSignEnvelopeSignerProgressResult,
  zSignEnvelopeFieldResponsesInput,
  zSignEnvelopeFieldResponsesResult,
  zSignPipelinePulseBriefInput,
  zSignPipelinePulseBriefResult,
  zSignEnvelopeRemindInput,
  zSignEnvelopeRemindResult,
  zSignEnvelopeReminderScheduleSetInput,
  zSignEnvelopeReminderScheduleSetResult,
  zSignEnvelopeScheduleSendInput,
  zSignEnvelopeScheduleSendResult,
  zSignEnvelopeCancelScheduledSendInput,
  zSignEnvelopeCancelScheduledSendResult,
  zSignEnvelopeSendInput,
  zSignEnvelopeSendResult,
  zSignEnvelopeSharedSummarySetInput,
  zSignEnvelopeSharedSummarySetResult,
  zSignEnvelopeUpdateInput,
  zSignEnvelopeUpdateResult,
  zSignEnvelopeVerifyResult,
  zSignEnvelopeVoidInput,
  zSignEnvelopeVoidResult,
  zSignFieldSetInput,
  zSignFieldSetResult,
  zSignMemberSignatureDeleteInput,
  zSignMemberSignatureDeleteResult,
  zSignMemberSignatureListInput,
  zSignMemberSignatureListResult,
  zSignMemberSignatureUpsertInput,
  zSignMemberSignatureUpsertResult,
  zSignOrgStampArchiveInput,
  zSignOrgStampArchiveResult,
  zSignOrgStampCreateInput,
  zSignOrgStampCreateResult,
  zSignOrgStampListInput,
  zSignOrgStampListResult,
  zSignWebhookCreateInput,
  zSignWebhookDeleteInput,
  zSignWebhookDeleteResult,
  zSignWebhookDeliveriesInput,
  zSignWebhookDeliveriesResult,
  zSignWebhookListInput,
  zSignWebhookListResult,
  zSignWebhookPingInput,
  zSignWebhookPingResult,
  zSignWebhookRecord,
  zSignWebhookRotateSecretInput,
  zSignWebhookUpdateInput,
  zSignWebhookWithSecretResult,
  zSignEnvelopePlaybookCheckRecord,
  zSignPlaybookEvaluateInput,
  zSignPlaybookEvaluateResult,
  zSignPlaybookGetResult,
  zSignPlaybookOverrideFindingInput,
  zSignPlaybookRuleDeleteInput,
  zSignPlaybookRuleDeleteResult,
  zSignPlaybookRuleRecord,
  zSignPlaybookRulesListInput,
  zSignPlaybookRulesListResult,
  zSignPlaybookRuleUpsertInput,
  zSignPlaybookSeedDefaultsInput,
  zSignSignerAddInput,
  zSignSignerAddResult,
  zSignSignerCorrectRecipientInput,
  zSignSignerCorrectRecipientResult,
  zSignSignerCreateLinkInput,
  zSignSignerCreateLinkResult,
  zSignInPersonStatusInput,
  zSignInPersonStatusOutput,
  zSignSignerStartInPersonInput,
  zSignSignerStartInPersonResult,
  zSignSignerStartSelfSignInput,
  zSignSignerStartSelfSignResult,
  zSignSignerRemoveInput,
  zSignSignerRemoveResult,
  zSignSignerReorderInput,
  zSignSignerReorderResult,
  zSignStarterCatalogResult,
  zSignTemplateArchiveInput,
  zSignTemplateArchiveResult,
  zSignTemplateCreateInput,
  zSignTemplateCreateResult,
  zSignTemplateDetail,
  zSignTemplateDirectLinkResult,
  zSignTemplateDirectLinkRotateInput,
  zSignTemplateDirectLinkSetInput,
  zSignTemplateFieldsSetInput,
  zSignTemplateFieldsSetResult,
  zSignTemplateInstallStarterInput,
  zSignTemplateInstallStarterResult,
  zSignTemplateInstantiateInput,
  zSignTemplateInstantiateResult,
  zSignTemplateListInput,
  zSignTemplateListResult,
  zSignTemplatePrefillInput,
  zSignTemplatePrefillResult,
  zSignTemplateRolesSetInput,
  zSignTemplateRolesSetResult,
  zSignTemplateSharedSummarySetInput,
  zSignTemplateSharedSummarySetResult,
  zSignTemplateUpdateInput,
  zSignTemplateUpdateResult,
  zSignEnvelopeObligationRecord,
  zSignObligationCompleteItemInput,
  zSignObligationDismissInput,
  zSignObligationDismissResult,
  zSignObligationExtractInput,
  zSignObligationExtractResult,
  zSignObligationGetResult,
  zSignObligationRenewalsListInput,
  zSignObligationRenewalsListResult,
  zSignObligationUpsertInput,
  zSignRenewalBriefInput,
  zSignRenewalBriefResult,
  zSignTemplateSuggestFieldsInput,
  zSignTemplateSuggestFieldsResult,
  zSignSignatureKitCheckInput,
  zSignSignatureKitCheckResult,
  zSignKycAnalyzeInput,
  zSignKycAnalyzeResult,
  zSignKycCheckRecord,
  zSignKycConfirmInput,
  zSignKycListResult,
  zSignKycRunDeterministicInput,
  zSignVaultAskInput,
  zSignVaultAskResult,
  zSignVaultPortfolioSummaryInput,
  zSignVaultPortfolioSummaryResult,
  zSignVaultSearchInput,
  zSignVaultSearchResult,
  zSignApiKeyCreateInput,
  zSignApiKeyCreateResult,
  zSignApiKeyListInput,
  zSignApiKeyListResult,
  zSignApiKeyRecord,
  zSignApiKeyRevokeInput,
  zSignEnvelopeDocumentAddInput,
  zSignEnvelopeDocumentAddResult,
  zSignEnvelopeDocumentRemoveInput,
  zSignEnvelopeDocumentRemoveResult,
  zSignEnvelopeDocumentReorderInput,
  zSignEnvelopeDocumentReorderResult,
  zSignPacketConsistencyCheckInput,
  zSignPacketConsistencyCheckResult,
  zSignTemplateDocumentAddInput,
  zSignTemplateDocumentAddResult,
  zSignTemplateDocumentRemoveInput,
  zSignTemplateDocumentRemoveResult,
  zSignTemplateDocumentReorderInput,
  zSignTemplateDocumentReorderResult,
  zSignBrandingGetResult,
  zSignBrandingResetInput,
  zSignBrandingResetResult,
  zSignBrandingSaveInput,
  zSignBrandingSaveResult,
  zSignInviteDraftInput,
  zSignInviteDraftResult,
  zSignIntakeCheckInput,
  zSignIntakeCheckResult,
  zSignInstallmentExtractInput,
  zSignInstallmentExtractResult,
  zSignInstallmentReminderDraftInput,
  zSignInstallmentReminderDraftResult,
  zSignInstallmentListInput,
  zSignInstallmentListResult,
  zSignInstallmentPortfolioListInput,
  zSignInstallmentPortfolioListResult,
  zSignInstallmentMarkPaidInput,
  zSignInstallmentReplaceInput,
  zSignInstallmentSetAutoRemindInput,
  zSignInstallmentSendReminderInput,
  zSignInstallmentSendReminderResult,
  zSignInstallmentWaiveInput,
  zSignEnvelopeInstallmentRecord,
  zSignFolderSuggestInput,
  zSignFolderSuggestResult,
  zSignAttachmentChecklistCheckInput,
  zSignAttachmentChecklistCheckResult,
  zSignEnvelopeExtendExpiryInput,
  zSignEnvelopeExtendExpiryResult,
  zSignEnvelopeFolderSetInput,
  zSignEnvelopeFolderSetResult,
  zSignEnvelopeStarSetInput,
  zSignEnvelopeStarSetResult,
  zSignClauseSnippetDeleteInput,
  zSignClauseSnippetDeleteResult,
  zSignClauseSnippetListInput,
  zSignClauseSnippetListResult,
  zSignClauseSnippetRecord,
  zSignClauseSnippetSeedDefaultsInput,
  zSignClauseSnippetSeedDefaultsResult,
  zSignClauseSnippetUpsertInput,
  zSignFolderCreateInput,
  zSignFolderCreateResult,
  zSignFolderDeleteInput,
  zSignFolderDeleteResult,
  zSignFolderListResult,
  zSignFolderRenameInput,
  zSignFolderRenameResult,
  zSignReminderSettingsGetResult,
  zSignReminderSettingsResetInput,
  zSignReminderSettingsResetResult,
  zSignReminderSettingsSaveInput,
  zSignReminderSettingsSaveResult,
  zSignCounterpartyLineageInput,
  zSignCounterpartyLineageResult,
} from './sign.ts';
import {
  zSignBulkCancelInput,
  zSignBulkCancelResult,
  zSignBulkCheckListInput,
  zSignBulkCheckListResult,
  zSignBulkCreateInput,
  zSignBulkCreateResult,
  zSignBulkGetInput,
  zSignBulkGetResult,
  zSignBulkListInput,
  zSignBulkListResult,
  zSignBulkMintLinkInput,
  zSignBulkMintLinkResult,
  zSignBulkRetryFailedInput,
  zSignBulkRetryFailedResult,
} from './sign-bulk-send.ts';

  // Email (#540, email plan section 3.4): the sender domains an org sends from. Owners and admins read, add, recheck and remove them; every member
  // reads the From a mail of a stream may carry.
export const emailContract = {
  domains: oc.output(zEmailSenderDomainList),
  addDomain: oc.input(zEmailSenderDomainAddCall).output(zEmailSenderDomain),
  checkDomain: oc.input(zEmailSenderDomainRefCall).output(z.strictObject({ queued: z.literal(true) })),
  removeDomain: oc.input(zEmailSenderDomainRefCall).output(z.strictObject({ removed: z.literal(true) })),
  from: oc.input(zEmailFromInput).output(zEmailFrom),
  topics: oc.output(zEmailTopicList),
  createTopic: oc.input(zEmailTopicCreateCall).output(zEmailTopic),
  updateTopic: oc.input(zEmailTopicUpdateCall).output(zEmailTopic),
  contacts: oc.input(zEmailContactListQuery).output(zEmailContactList),
  createContact: oc.input(zEmailContactCreateCall).output(zEmailContact),
  consentHistory: oc.input(zEmailConsentHistoryQuery).output(zEmailConsentHistory),
  changeSubscription: oc.input(zEmailSubscriptionChangeCall).output(zEmailSubscriptionSummary),
  contactOptOut: oc.input(zEmailContactOptOutCall).output(zEmailContactOptOutResult),
  contactInvite: oc.input(zEmailContactInviteCall).output(zEmailContactInviteResult),
  signupForms: oc.output(zEmailSignupFormList),
  createSignupForm: oc.input(zEmailSignupFormCreateCall).output(zEmailSignupForm),
  updateSignupForm: oc.input(zEmailSignupFormUpdateCall).output(zEmailSignupForm),
  previewImport: oc.input(zEmailImportPreviewCall).output(zEmailImportPreviewResult),
  commitImport: oc.input(zEmailImportCommitCall).output(zEmailImportCommitResult),
  templates: oc.output(zEmailTemplateList),
  template: oc.input(zEmailTemplateGetInput).output(zEmailTemplateDetail),
  createTemplate: oc.input(zEmailTemplateCreateCall).output(zEmailTemplateSummary),
  updateTemplate: oc.input(zEmailTemplateUpdateCall).output(zEmailTemplateSummary),
  publishTemplate: oc.input(zEmailTemplateRefCall).output(zEmailTemplatePublishResult),
  archiveTemplate: oc.input(zEmailTemplateRefCall).output(zEmailTemplateSummary),
  deleteTemplate: oc.input(zEmailTemplateRefCall).output(z.strictObject({ deleted: z.literal(true) })),
  messages: oc.input(zEmailMessageListInput).output(zEmailMessageListResult),
  revokeUnsubscribeToken: oc.input(zEmailUnsubscribeTokenRevokeCall).output(zEmailUnsubscribeTokenRevokeResult),
  audiences: oc.input(zEmailAudienceListInput).output(zEmailAudienceList),
  audience: oc.input(zEmailAudienceGetInput).output(zEmailAudienceDetail),
  createAudience: oc.input(zEmailAudienceCreateCall).output(zEmailAudience),
  updateAudience: oc.input(zEmailAudienceUpdateCall).output(zEmailAudience),
  addAudienceMembers: oc.input(zEmailAudienceMembersMutateCall).output(zEmailAudienceMembersAddResult),
  removeAudienceMembers: oc.input(zEmailAudienceMembersMutateCall).output(zEmailAudienceMembersRemoveResult),
  campaigns: oc.input(zEmailCampaignListInput).output(zEmailCampaignList),
  campaign: oc.input(zEmailCampaignGetInput).output(zEmailCampaignDetail),
  campaignAnalytics: oc.input(zEmailCampaignGetInput).output(zEmailCampaignAnalytics),
  createCampaign: oc.input(zEmailCampaignCreateCall).output(zEmailCampaign),
  updateCampaign: oc.input(zEmailCampaignUpdateCall).output(zEmailCampaign),
  submitCampaign: oc.input(zEmailCampaignRefCall).output(zEmailCampaign),
  decideCampaign: oc.input(zEmailCampaignDecideCall).output(zEmailCampaignDetail),
  scheduleCampaign: oc.input(zEmailCampaignScheduleCall).output(zEmailCampaign),
  pauseCampaign: oc.input(zEmailCampaignRefCall).output(zEmailCampaign),
  resumeCampaign: oc.input(zEmailCampaignRefCall).output(zEmailCampaign),
  cancelCampaign: oc.input(zEmailCampaignRefCall).output(zEmailCampaign),
  testSendCampaign: oc.input(zEmailCampaignTestSendCall).output(zEmailCampaignTestSendResult),
  marketingStatus: oc.output(zEmailMarketingStatus),
  updateMarketingSetting: oc.input(zEmailMarketingSettingUpdateCall).output(zEmailMarketingSetting),
  resumeMarketingGuard: oc.input(zEmailGuardResumeCall).output(zEmailMarketingStatus),
  lint: oc.input(zEmailLintInput).output(zEmailLintResult),
  draftCampaignWithAi: oc.input(zEmailCampaignAiDraftCall).output(zEmailCampaignAiDraftResult),
  rewriteCampaignWithAi: oc.input(zEmailCampaignAiRewriteCall).output(zEmailCampaignAiRewriteResult),
};

  // Ads (ADR-0040, #2217): the org's ad accounts and the daily spend and results their platforms report, read only. Every
  // member lists the accounts of the entities they read; owners and admins connect and configure. The sandbox ad platform
  // is the offline one (ADS_SANDBOX); the real platforms connect through the channel layer's OAuth later (A2).
export const adsContract = {
  accounts: oc.output(z.array(zAdAccountView)),
  liveAccounts: oc.output(z.array(zAdAccountLiveView)),
  liveLaunches: oc.output(z.array(zAdsLaunchLiveView)),
  connectSandbox: oc
    .input(z.object({ displayName: z.string().trim().min(1).max(200), currency: z.enum(ADS_SANDBOX_CURRENCIES).optional(), legalEntityId: zId.optional(), idempotencyKey: zId }))
    .output(z.object({ connectionId: zId, adAccountId: zId })),
  // The offline write connection of a sandbox account (the owner, while the org's switch is on): its own sealed token, with the scope
  // that can change campaigns, attached to the account the read connection linked (W0b).
  connectSandboxWrite: oc.input(z.object({ adAccountId: zId, idempotencyKey: zId })).output(z.object({ connectionId: zId, adAccountId: zId })),
  // Closes the read connection of an account and its write connection, dropping both sealed tokens (owners and admins).
  disconnectAccount: oc.input(z.object({ adAccountId: zId, idempotencyKey: zId })).output(z.object({ adAccountId: zId, closed: z.number() })),
  configure: oc.input(zAdsAccountConfigure.extend({ idempotencyKey: zId })).output(z.object({ adAccountId: zId })),
  // Asks for a refresh of one account, at most one a minute.
  requestSync: oc.input(z.object({ adAccountId: zId, idempotencyKey: zId })).output(z.object({ adAccountId: zId })),
  // Deletes an account's stored figures and sync log (owners and admins): a connected account reads its 13 months again, one
  // whose connection is closed also loses its row (#2219).
  deleteHistory: oc.input(zAdsAccountDeleteHistory.extend({ idempotencyKey: zId })).output(z.object({ adAccountId: zId, days: z.number(), runs: z.number(), removed: z.boolean() })),
  // Running ads (ADR-0043, #2294): the switches, the spend caps, the stops and the requests. Owners and admins read the state
  // and stop everything with pauseAll; the owner switches writing off, an account's flag off and lowers a cap. What opens the
  // way to spend (the org switch, an account's flag, a cap set or raised, launches opened again) is asked for with
  // requestChange: a proposal approved in the Inbox (P10, P11), never a direct change. Nothing here calls a platform yet.
  writeState: oc.output(zAdsWriteState),
  // The committed spend of one account's month next to the caps and the room left (#3297): owners and admins, read only.
  committed: oc.input(zAdsCommittedInput).output(zAdsCommitted),
  // The deterministic spend-pace and cost-per-result flags (#2378): owners and admins, read only.
  flags: oc.output(z.array(zAdsFlag)),
  // The deterministic 7-day side-by-side comparison note across connected platforms (#2220): every member who reads Ads, read only.
  weeklyNote: oc.output(z.array(zAdsWeeklyNote)),
  // The thresholds of those flags: owners and admins read them and set them (nothing spends or changes by it).
  flagSettings: oc.output(zAdsFlagSettings),
  setFlagSettings: oc.input(zAdsFlagSettingCall).output(zAdsFlagSettings),
  requestChange: oc.input(zAdsChangeRequest).output(z.object({ proposalId: zId })),
  // Campaign drafts (W1, #2295): one campaign with its ad set and ad, built and checked here; nothing leaves Ludy. Owners, admins and members
  // draft (a member limited to some legal entities sees those entities' accounts only); submitting a draft for approval is requestChange
  // with change campaign_launch, owners and admins.
  campaignDrafts: oc.input(z.strictObject({ adAccountId: zId.optional() })).output(z.array(zAdsCampaignDraftView)),
  campaignDraft: oc.input(z.strictObject({ draftId: zId })).output(zAdsCampaignDraftView),
  // The ad flights (drafts, requests waiting for approval, launches going or running) that overlap a range of days, for the Social calendar (W5, #6491). Read only; members read it as they read the drafts.
  flights: oc.input(zAdsFlightsInput).output(z.array(zAdsFlightView)),
  saveCampaignDraft: oc.input(zAdsCampaignDraftSaveCall).output(zAdsCampaignDraftView),
  discardCampaignDraft: oc.input(zAdsCampaignDraftDiscardCall).output(z.object({ draftId: zId })),
  // Boost a published Social post (W3, #3834): the options (is it possible, with which accounts), the newest boost of each of some posts, and drafting one from a
  // post. Drafting makes the same draft W1 builds; asking for approval is requestChange (campaign_launch), the same approval and launch as any plan.
  boostOptions: oc.output(zAdsBoostOptions),
  boostStates: oc.input(zAdsBoostStatesInput).output(z.array(zAdsBoostStateView)),
  draftBoost: oc.input(zAdsBoostDraftCall).output(zAdsBoostDrafted),
  // Cancels a launch that has not started (W2-2): an approved plan's commitment against the caps is released. Owners and admins.
  cancelLaunch: oc.input(zAdsLaunchCancelCall).output(z.object({ launchId: zId, released: z.string() })),
  // Stops a launch that has started (W2-4a): owners and admins. It keeps the launch's commitment against the caps to at least today in the account's time zone (a person's
  // stop never releases spend that ran or is in flight), and the objects it made at the platform are paused from the queue after the commit.
  stopLaunch: oc.input(zAdsLaunchStopCall).output(z.object({ launchId: zId, state: z.literal('stopped'), commitUntil: z.string().nullable() })),
  // Runs a launch that needs attention again (W2-4b): owners and admins. The request is stamped and the launch job takes it, with the next attempt: it first looks at what the
  // earlier attempts left unsettled at the platform, then creates what is missing, then switches the objects on if the approved launch is still in force.
  retryLaunch: oc.input(zAdsLaunchRetryCall).output(z.object({ launchId: zId, requested: z.boolean() })),
  // Managing a running ad (W4, #3835): owners and admins. A pause, an archive, a lower budget and a shorter schedule only reduce spend, so they are their own commands; each is
  // queued and the platform is called afterwards, from the queue (never in this request). A resume, a raise and an extension are proposals (requestChange). Members read the state.
  pauseObject: oc.input(zAdsObjectCall).output(zAdsManageChanged),
  archiveObject: oc.input(zAdsObjectCall).output(zAdsManageChanged),
  lowerBudget: oc.input(zAdsBudgetLowerCall).output(zAdsManageChanged),
  shortenSchedule: oc.input(zAdsScheduleShortenCall).output(zAdsManageChanged),
  cancelChange: oc.input(zAdsManageCancelCall).output(z.object({ changeId: zId, cancelled: z.literal(true) })),
  manageState: oc.input(z.strictObject({ launchId: zId })).output(zAdsManageStateView),
  // What the AI coworker suggests for a campaign that spends with poor results: a pause or a lower budget for a person to apply, never a raise (owners and admins).
  manageSuggestions: oc.input(z.strictObject({ adAccountId: zId.optional() })).output(z.array(zAdsManageSuggestion)),
  // Asking the AI coworker for a draft (W1b, #2295): a request the worker answers with a draft or a visible reason why there is none; the model call
  // is rationed by the member's draft budget (RATE_LIMITED over it) and the org's AI budget (the job records AI_BUDGET), and the core works with AI off.
  campaignRequests: oc.input(z.strictObject({ adAccountId: zId.optional() })).output(z.array(zAdsCampaignRequestView)),
  requestCampaignDraft: oc.input(zAdsCampaignRequestCall).output(zAdsCampaignRequestAsked),
  // What an Inbox item of an ads kind changes (owners and admins), for the approval card.
  proposal: oc.input(z.object({ id: zId })).output(zAdsProposalView),
  lowerCap: oc.input(zAdsCapLowerCall).output(z.object({ capId: zId, previous: z.string() })),
  writeDisable: oc.input(z.object({ idempotencyKey: zId })).output(z.object({ writeEnabled: z.literal(false), accountsDisabled: z.number(), connectionsClosed: z.number(), readConnectionsClosed: z.number() })),
  disableAccountWrite: oc.input(z.object({ adAccountId: zId, idempotencyKey: zId })).output(z.object({ adAccountId: zId, writeEnabled: z.literal(false), connectionsClosed: z.number() })),
  pauseAll: oc.input(z.object({ idempotencyKey: zId })).output(z.object({ launchesBlocked: z.literal(true), paused: z.number() })),
  summary: oc.input(zAdsSummaryInput).output(zAdsSummary),
  managedSpend: oc.input(zAdsManagedSpendInput).output(zAdsManagedSpendSummary),
  syncRuns: oc.input(z.object({ adAccountId: zId })).output(z.array(zAdsSyncRunView)),
  invoices: oc.input(zAdsInvoicesListInput).output(z.array(zAdInvoiceView)),
};

  // Projects and a task board on kernel tasks (#2591, ADR-0048). Off-switchable via LUDY_MODULES.
export const projectsContract = {
  list: oc.input(zProjectListInput).output(zProjectListResult),
  portfolioOverview: oc.input(zProjectPortfolioOverviewInput).output(zProjectPortfolioOverviewResult),
  portfolioExecutiveBrief: oc.input(zProjectPortfolioExecutiveBriefInput).output(zProjectPortfolioExecutiveBriefResult),
  get: oc.input(z.strictObject({ id: zId })).output(zProjectDetail),
  board: oc.input(zProjectBoardInput).output(zProjectBoard),
  weeklyStatus: oc.input(zProjectWeeklyStatusInput).output(zProjectWeeklyStatus),
  weeklyStatusShareNote: oc.input(zProjectWeeklyStatusShareNoteInput.extend({ idempotencyKey: zId })).output(zNoteWritten),
  weeklyStatusSendMail: oc.input(zProjectWeeklyStatusSendMailInput.extend({ idempotencyKey: zId })).output(zProjectWeeklyStatusSendMailResult),
  unassignedTasks: oc.input(z.strictObject({})).output(z.array(zProjectCandidateTask)),
  taskProjects: oc.input(zProjectTaskProjectsInput).output(z.array(zProjectTaskProjectEntry)),
  create: oc.input(zProjectCreate.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId })),
  update: oc.input(zProjectUpdate.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId })),
  setStatus: oc.input(zProjectSetStatus.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId, status: zProjectStatus })),
  archive: oc.input(zProjectArchive.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId, status: z.literal('archived') })),
  setOwner: oc.input(zProjectSetOwner.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId, ownerUserId: zId })),
  addMember: oc.input(zProjectMemberMutate.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId, userId: zId, added: z.boolean() })),
  removeMember: oc.input(zProjectMemberMutate.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId, userId: zId, removed: z.boolean() })),
  addTask: oc.input(zProjectTaskMutate.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId, taskId: zId, added: z.boolean() })),
  removeTask: oc.input(zProjectTaskMutate.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId, taskId: zId, removed: z.boolean() })),
  reorderTask: oc
    .input(zProjectTaskReorderFields.extend({ idempotencyKey: zId }).refine(distinctReorderTargets, REORDER_SAME_TASK_ISSUE))
    .output(zProjectTaskReorderResult),
  createTask: oc.input(zProjectTaskCreate.extend({ idempotencyKey: zId })).output(z.object({ projectId: zId, taskId: zId })),
  tasksFromNoteStatus: oc.input(z.strictObject({})).output(zProjectTasksFromNoteStatus),
  proposeTasksFromNote: oc.input(zProjectTasksFromNoteInput).output(zProjectTasksFromNoteResult),
  confirmTasksFromNote: oc
    .input(zProjectTasksFromNoteConfirmInput.extend({ idempotencyKey: zId }))
    .output(zProjectTasksFromNoteConfirmResult),
  tasksFromSourceStatus: oc.input(z.strictObject({})).output(zProjectTasksFromNoteStatus),
  proposeTasksFromSource: oc.input(zProjectTasksFromSourceInput).output(zProjectTasksFromSourceResult),
  confirmTasksFromSource: oc
    .input(zProjectTasksFromSourceConfirmInput.extend({ idempotencyKey: zId }))
    .output(zProjectTasksFromSourceConfirmResult),
  listTemplates: oc.input(zProjectTemplateListInput).output(zProjectTemplateListResult),
  createTemplate: oc
    .input(zProjectTemplateCreateFields.extend({ idempotencyKey: zId }).refine(validTemplateCreateSource, TEMPLATE_CREATE_SOURCE_ISSUE))
    .output(zProjectTemplateCreateResult),
  archiveTemplate: oc
    .input(zProjectTemplateArchiveInput.extend({ idempotencyKey: zId }))
    .output(zProjectTemplateArchiveResult),
  createFromTemplate: oc
    .input(
      zProjectCreateFromTemplateFields
        .extend({ idempotencyKey: zId })
        .refine(validTemplateCreateFromSource, TEMPLATE_CREATE_FROM_SOURCE_ISSUE),
    )
    .output(zProjectCreateFromTemplateResult),
  getTaskRecurrence: oc.input(zProjectTaskRecurrenceGetInput).output(zProjectTaskRecurrenceView.nullable()),
  setTaskRecurrence: oc
    .input(zProjectTaskRecurrenceSetInput.extend({ idempotencyKey: zId }))
    .output(zProjectTaskRecurrenceView),
  clearTaskRecurrence: oc
    .input(zProjectTaskRecurrenceClearInput.extend({ idempotencyKey: zId }))
    .output(zProjectTaskRecurrenceClearResult),
  listDependencies: oc.input(zProjectDependencyListInput).output(zProjectDependencyListResult),
  addDependency: oc
    .input(zProjectDependencyAddInput.extend({ idempotencyKey: zId }))
    .output(zProjectDependencyAddResult),
  removeDependency: oc
    .input(zProjectDependencyRemoveInput.extend({ idempotencyKey: zId }))
    .output(zProjectDependencyRemoveResult),
  initDefaultColumns: oc
    .input(zProjectColumnInitDefaultsInput.extend({ idempotencyKey: zId }))
    .output(zProjectColumnInitDefaultsResult),
  createColumn: oc
    .input(zProjectColumnCreateFields.extend({ idempotencyKey: zId }).refine(validColumnCreatePlacement, COLUMN_CREATE_PLACEMENT_ISSUE))
    .output(zProjectColumnMutateResult),
  updateColumn: oc
    .input(zProjectColumnUpdateInput.extend({ idempotencyKey: zId }))
    .output(zProjectColumnMutateResult),
  reorderColumn: oc
    .input(zProjectColumnReorderFields.extend({ idempotencyKey: zId }).refine(distinctColumnReorderTargets, REORDER_SAME_COLUMN_ISSUE))
    .output(zProjectColumnReorderResult),
  deleteColumn: oc
    .input(zProjectColumnDeleteFields.extend({ idempotencyKey: zId }).refine(distinctDeleteFallbackColumn, DELETE_SAME_FALLBACK_COLUMN_ISSUE))
    .output(zProjectColumnDeleteResult),
  moveTaskColumn: oc
    .input(zProjectTaskMoveColumnFields.extend({ idempotencyKey: zId }).refine(validTaskMoveColumnPlacement, TASK_MOVE_COLUMN_PLACEMENT_ISSUE))
    .output(zProjectTaskMoveColumnResult),
  timeline: oc.input(zProjectTimelineInput).output(zProjectTimeline),
  setTaskDates: oc
    .input(zProjectTaskSetDatesInput.extend({ idempotencyKey: zId }))
    .output(zProjectTaskSetDatesResult),
  listCycles: oc.input(zProjectCycleListInput).output(zProjectCycleListResult),
  cycleMetrics: oc.input(zProjectCycleMetricsInput).output(zProjectCycleMetrics),
  cycleSummary: oc.input(zProjectCycleSummaryInput).output(zProjectCycleSummary),
  createCycle: oc.input(zProjectCycleCreateInput.extend({ idempotencyKey: zId })).output(zProjectCycleMutateResult),
  updateCycle: oc.input(zProjectCycleUpdateInput.extend({ idempotencyKey: zId })).output(zProjectCycleMutateResult),
  deleteCycle: oc.input(zProjectCycleDeleteInput.extend({ idempotencyKey: zId })).output(zProjectCycleDeleteResult),
  startCycle: oc.input(zProjectCycleStartInput.extend({ idempotencyKey: zId })).output(zProjectCycleMutateResult),
  completeCycle: oc.input(zProjectCycleCompleteInput.extend({ idempotencyKey: zId })).output(zProjectCycleCompleteResult),
  setTaskCycle: oc.input(zProjectTaskSetCycleInput.extend({ idempotencyKey: zId })).output(zProjectTaskSetCycleResult),
  setTaskPoints: oc.input(zProjectTaskSetPointsInput.extend({ idempotencyKey: zId })).output(zProjectTaskSetPointsResult),
  setTaskEstimate: oc.input(zProjectTaskSetEstimateInput.extend({ idempotencyKey: zId })).output(zProjectTaskSetEstimateResult),
  workloadSummary: oc.input(zProjectWorkloadSummaryInput).output(zProjectWorkloadSummary),
  upsertCapacity: oc.input(zProjectCapacityUpsertInput.extend({ idempotencyKey: zId })).output(zProjectCapacityUpsertResult),
  rebalanceTask: oc
    .input(zProjectWorkloadRebalanceFields.extend({ idempotencyKey: zId }).refine(validWorkloadRebalanceInput, PROJECT_WORKLOAD_REBALANCE_ISSUE))
    .output(zProjectWorkloadRebalanceResult),
  workloadRebalanceAssist: oc.input(zProjectWorkloadRebalanceAssistInput).output(zProjectWorkloadRebalanceAssistResult),
  exportWorkloadCsv: oc.input(zProjectWorkloadExportCsvInput).output(zProjectWorkloadExportCsvResult),
  task: {
    setMetadata: oc
      .input(
        zProjectTaskSetMetadataFields
          .extend({ idempotencyKey: zId })
          .refine(validTaskSetMetadataInput, PROJECT_TASK_SET_METADATA_ISSUE),
      )
      .output(zProjectTaskSetMetadataResult),
    bulkUpdate: oc
      .input(
        zProjectTaskBulkUpdateFields
          .extend({ idempotencyKey: zId })
          .refine(uniqueBulkTaskIds, PROJECT_TASK_BULK_UPDATE_UNIQUE_IDS_ISSUE)
          .refine(uniqueBulkCustomFieldIds, PROJECT_TASK_BULK_UPDATE_UNIQUE_CUSTOM_FIELDS_ISSUE)
          .refine(validProjectTaskBulkUpdateInput, PROJECT_TASK_BULK_UPDATE_ISSUE),
      )
      .output(zProjectTaskBulkUpdateResult),
    setCustomField: oc
      .input(zProjectTaskSetCustomFieldInput.extend({ idempotencyKey: zId }))
      .output(zProjectTaskSetCustomFieldResult),
    listSubIssues: oc.input(zProjectTaskListSubIssuesInput).output(zProjectTaskListSubIssuesResult),
    createSubIssue: oc
      .input(zProjectTaskCreateSubIssueInput.extend({ idempotencyKey: zId }))
      .output(zProjectTaskCreateSubIssueResult),
    setParent: oc
      .input(zProjectTaskSetParentInput.extend({ idempotencyKey: zId }))
      .output(zProjectTaskSetParentResult),
    attachmentsList: oc.input(zProjectTaskAttachmentListInput).output(zProjectTaskAttachmentListResult),
    attachmentsDelete: oc
      .input(zProjectTaskAttachmentDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectTaskAttachmentDeleteResult),
    attachmentsSetPortalCurated: oc
      .input(zProjectAttachmentSetPortalCuratedInput.extend({ idempotencyKey: zId }))
      .output(zProjectAttachmentSetPortalCuratedResult),
  },
  issue: {
    triageSuggest: oc
      .input(zProjectIssueTriageSuggestFields.refine(validProjectIssueTriageSuggestInput, PROJECT_ISSUE_TRIAGE_SUGGEST_SOURCE_ISSUE))
      .output(zProjectIssueTriageSuggestResult),
  },
  issueTemplates: {
    list: oc.input(zProjectIssueTemplatesListInput).output(zProjectIssueTemplatesListResult),
    create: oc.input(zProjectIssueTemplateCreateInput.extend({ idempotencyKey: zId })).output(zProjectIssueTemplateMutateResult),
    update: oc
      .input(
        zProjectIssueTemplateUpdateFields
          .extend({ idempotencyKey: zId })
          .refine(validIssueTemplateUpdateInput, PROJECT_ISSUE_TEMPLATE_UPDATE_ISSUE),
      )
      .output(zProjectIssueTemplateMutateResult),
    delete: oc.input(zProjectIssueTemplateDeleteInput.extend({ idempotencyKey: zId })).output(zProjectIssueTemplateDeleteResult),
  },
  labels: {
    list: oc.input(zProjectLabelsListInput).output(zProjectLabelsListResult),
    create: oc.input(zProjectLabelCreateInput.extend({ idempotencyKey: zId })).output(zProjectLabelMutateResult),
    update: oc
      .input(
        zProjectLabelUpdateFields
          .extend({ idempotencyKey: zId })
          .refine(validLabelUpdateInput, PROJECT_LABEL_UPDATE_ISSUE),
      )
      .output(zProjectLabelMutateResult),
    delete: oc.input(zProjectLabelDeleteInput.extend({ idempotencyKey: zId })).output(zProjectLabelDeleteResult),
  },
  comms: {
    channels: {
      list: oc.input(zProjectCommsChannelListInput).output(zProjectCommsChannelListResult),
      create: oc.input(zProjectCommsChannelCreateInput.extend({ idempotencyKey: zId })).output(zProjectCommsChannelMutateResult),
      update: oc.input(zProjectCommsChannelUpdateInput.extend({ idempotencyKey: zId })).output(zProjectCommsChannelMutateResult),
    },
    threads: {
      list: oc.input(zProjectCommsThreadListInput).output(zProjectCommsThreadListResult),
      get: oc.input(zProjectCommsThreadGetInput).output(zProjectCommsThreadGetResult),
      create: oc.input(zProjectCommsThreadCreateInput.extend({ idempotencyKey: zId })).output(zProjectCommsThreadCreateResult),
      update: oc.input(zProjectCommsThreadUpdateInput.extend({ idempotencyKey: zId })).output(zProjectCommsThreadMutateResult),
      markRead: oc.input(zProjectCommsThreadMarkReadInput.extend({ idempotencyKey: zId })).output(zProjectCommsThreadMarkReadResult),
      digest: oc.input(zProjectCommsThreadDigestInput).output(zProjectCommsThreadDigestResult),
      decisionNoteDraft: oc.input(zProjectCommsDecisionNoteDraftInput).output(zProjectCommsDecisionNoteDraftResult),
    },
    messages: {
      create: oc.input(zProjectCommsMessageCreateInput.extend({ idempotencyKey: zId })).output(zProjectCommsMessageCreateResult),
      update: oc.input(zProjectCommsMessageUpdateInput.extend({ idempotencyKey: zId })).output(zProjectCommsMessageMutateResult),
      react: oc.input(zProjectCommsMessageReactInput.extend({ idempotencyKey: zId })).output(zProjectCommsMessageMutateResult),
      convertToTask: oc.input(zProjectCommsMessageConvertToTaskInput.extend({ idempotencyKey: zId })).output(zProjectCommsMessageConvertToTaskResult),
      originForTask: oc.input(zProjectCommsMessageOriginForTaskInput).output(zProjectCommsMessageOriginForTaskResult),
    },
    inbox: {
      list: oc.input(zProjectCommsInboxListInput).output(zProjectCommsInboxListResult),
    },
    search: oc.input(zProjectCommsSearchInput).output(zProjectCommsSearchResult),
    scheduled: {
      list: oc.input(zProjectCommsScheduledListInput).output(zProjectCommsScheduledListResult),
      update: oc
        .input(zProjectCommsScheduledUpdateInput.extend({ idempotencyKey: zId }))
        .output(zProjectCommsScheduledUpdateResult),
      cancel: oc
        .input(zProjectCommsScheduledCancelInput.extend({ idempotencyKey: zId }))
        .output(zProjectCommsScheduledCancelResult),
    },
    bookmarks: {
      list: oc.input(zProjectCommsBookmarksListInput).output(zProjectCommsBookmarksListResult),
      add: oc
        .input(zProjectCommsBookmarkAddInput.extend({ idempotencyKey: zId }))
        .output(zProjectCommsBookmarkMutateResult),
      remove: oc
        .input(zProjectCommsBookmarkRemoveInput.extend({ idempotencyKey: zId }))
        .output(zProjectCommsBookmarkMutateResult),
    },
    attachments: {
      list: oc.input(zProjectCommsAttachmentListInput).output(zProjectCommsAttachmentListResult),
      delete: oc
        .input(zProjectCommsAttachmentDeleteInput.extend({ idempotencyKey: zId }))
        .output(zProjectCommsAttachmentDeleteResult),
    },
    polls: {
      create: oc
        .input(zProjectCommsPollCreateInput.extend({ idempotencyKey: zId }))
        .output(zProjectCommsPollCreateResult),
      vote: oc
        .input(zProjectCommsPollVoteInput.extend({ idempotencyKey: zId }))
        .output(zProjectCommsPollMutateResult),
      close: oc
        .input(zProjectCommsPollCloseInput.extend({ idempotencyKey: zId }))
        .output(zProjectCommsPollMutateResult),
    },
    checkins: {
      create: oc
        .input(zProjectCommsCheckinCreateInput.extend({ idempotencyKey: zId }))
        .output(zProjectCommsCheckinCreateResult),
      list: oc.input(zProjectCommsCheckinListInput).output(zProjectCommsCheckinListResult),
      blockerSummary: oc
        .input(zProjectCommsCheckinBlockerSummaryInput)
        .output(zProjectCommsCheckinBlockerSummaryResult),
    },
  },
  savedView: {
    list: oc.input(zProjectSavedViewListInput).output(zProjectSavedViewListResult),
    save: oc
      .input(
        z.union([
          zProjectSavedViewSaveNewInput.extend({ idempotencyKey: zId }),
          zProjectSavedViewSaveUpdateInput.extend({ idempotencyKey: zId }),
        ]),
      )
      .output(zProjectSavedViewSaveResult),
    rename: oc.input(zProjectSavedViewRenameInput.extend({ idempotencyKey: zId })).output(zProjectSavedViewRenameResult),
    setShared: oc.input(zProjectSavedViewSetSharedInput.extend({ idempotencyKey: zId })).output(zProjectSavedViewSetSharedResult),
    delete: oc.input(zProjectSavedViewDeleteInput.extend({ idempotencyKey: zId })).output(zProjectSavedViewDeleteResult),
  },
  customFields: {
    list: oc.input(zProjectCustomFieldsListInput).output(zProjectCustomFieldsListResult),
    create: oc
      .input(
        zProjectCustomFieldCreateFields
          .extend({ idempotencyKey: zId })
          .refine(validCustomFieldCreateOptions, PROJECT_CUSTOM_FIELD_OPTIONS_ISSUE),
      )
      .output(zProjectCustomFieldMutateResult),
    update: oc
      .input(
        zProjectCustomFieldUpdateFields
          .extend({ idempotencyKey: zId })
          .refine(validCustomFieldUpdateInput, PROJECT_CUSTOM_FIELD_UPDATE_ISSUE),
      )
      .output(zProjectCustomFieldMutateResult),
    archive: oc
      .input(zProjectCustomFieldArchiveInput.extend({ idempotencyKey: zId }))
      .output(zProjectCustomFieldArchiveResult),
    reorder: oc
      .input(
        zProjectCustomFieldReorderFields
          .extend({ idempotencyKey: zId })
          .refine(uniqueCustomFieldReorderIds, PROJECT_CUSTOM_FIELD_REORDER_DUPLICATE_ISSUE),
      )
      .output(zProjectCustomFieldReorderResult),
    suggestSchema: oc
      .input(zProjectCustomFieldsSuggestSchemaInput)
      .output(zProjectCustomFieldsSuggestSchemaResult),
    suggestFill: oc
      .input(zProjectCustomFieldsSuggestFillInput)
      .output(zProjectCustomFieldsSuggestFillResult),
  },
  settings: {
    get: oc.input(zProjectSettingsGetInput).output(zProjectSettingsResult),
    goalsToggle: oc.input(zProjectGoalsToggleInput.extend({ idempotencyKey: zId })).output(zProjectSettingsResult),
  },
  goal: {
    list: oc.input(zProjectGoalListInput).output(zProjectGoalListResult),
    create: oc.input(zProjectGoalCreateInput.extend({ idempotencyKey: zId })).output(zProjectGoalMutateResult),
    update: oc
      .input(
        zProjectGoalUpdateFields
          .extend({ idempotencyKey: zId })
          .refine(validProjectGoalUpdateInput, PROJECT_GOAL_UPDATE_ISSUE),
      )
      .output(zProjectGoalMutateResult),
    delete: oc.input(zProjectGoalDeleteInput.extend({ idempotencyKey: zId })).output(zProjectGoalDeleteResult),
    link: oc
      .input(
        zProjectGoalLinkFields
          .extend({ idempotencyKey: zId })
          .refine(validProjectGoalLinkTarget, PROJECT_GOAL_LINK_TARGET_ISSUE),
      )
      .output(zProjectGoalLinkResult),
    unlink: oc
      .input(
        z.union([
          zProjectGoalUnlinkByIdInput.extend({ idempotencyKey: zId }),
          zProjectGoalUnlinkByTupleFields
            .extend({ idempotencyKey: zId })
            .refine(validProjectGoalLinkTarget, PROJECT_GOAL_LINK_TARGET_ISSUE),
        ]),
      )
      .output(zProjectGoalUnlinkResult),
    checkin: oc.input(zProjectGoalCheckinInput.extend({ idempotencyKey: zId })).output(zProjectGoalMutateResult),
    checkins: oc.input(zProjectGoalCheckinsInput).output(zProjectGoalCheckinsResult),
    draftCheckin: oc.input(zProjectGoalDraftCheckinInput).output(zProjectGoalDraftCheckinOutput),
  },
  milestones: {
    list: oc.input(zProjectMilestonesListInput).output(zProjectMilestonesListResult),
    create: oc
      .input(zProjectMilestoneCreateInput.extend({ idempotencyKey: zId }))
      .output(zProjectMilestoneMutateResult),
    update: oc
      .input(
        zProjectMilestoneUpdateFields
          .extend({ idempotencyKey: zId })
          .refine(validMilestoneUpdateInput, PROJECT_MILESTONE_UPDATE_ISSUE),
      )
      .output(zProjectMilestoneMutateResult),
    delete: oc
      .input(zProjectMilestoneDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectMilestoneDeleteResult),
  },
  roadmap: {
    boards: oc.input(z.strictObject({})).output(zRoadmapBoardListResult),
    boardDetail: oc.input(zRoadmapBoardDetailInput).output(zRoadmapBoardDetailResult),
    boardCreate: oc
      .input(zRoadmapBoardCreateInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ board: zRoadmapBoardSummary })),
    boardUpdate: oc
      .input(zRoadmapBoardUpdateInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ board: zRoadmapBoardSummary })),
    itemCreate: oc
      .input(zRoadmapItemCreateInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ item: zRoadmapAdminItem })),
    itemModerate: oc
      .input(zRoadmapItemModerateInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ item: zRoadmapAdminItem })),
    itemMerge: oc
      .input(zRoadmapItemMergeInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ sourceItem: zRoadmapAdminItem, targetItem: zRoadmapAdminItem })),
    itemConvertToTask: oc
      .input(zRoadmapItemConvertToTaskInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ item: zRoadmapAdminItem, projectId: zId, taskId: zId })),
    itemSyncStage: oc
      .input(zRoadmapItemSyncStageInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ item: zRoadmapAdminItem })),
    announcementCreate: oc
      .input(zRoadmapAnnouncementCreateInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ announcement: zRoadmapAnnouncement })),
    announcementUpdate: oc
      .input(zRoadmapAnnouncementUpdateInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ announcement: zRoadmapAnnouncement })),
    announcementPublish: oc
      .input(zRoadmapAnnouncementPublishInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ announcement: zRoadmapAnnouncement })),
    announcementDelete: oc
      .input(zRoadmapAnnouncementDeleteInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ deleted: z.boolean() })),
    announcementSendNotifications: oc
      .input(zRoadmapAnnouncementSendNotificationsInput.extend({ idempotencyKey: zId }))
      .output(zRoadmapAnnouncementSendNotificationsResult),
    dedupeSuggest: oc.input(zRoadmapDedupeInput).output(zRoadmapDedupeResult),
    changelogDraft: oc.input(zRoadmapChangelogDraftInput).output(zRoadmapChangelogDraftResult),
    signalList: oc.input(zRoadmapSignalListInput).output(zRoadmapSignalListResult),
    signalRollup: oc.input(zRoadmapSignalRollupInput).output(zRoadmapSignalRollupResult),
    signalCreate: oc
      .input(zRoadmapSignalCreateInput.extend({ idempotencyKey: zId }))
      .output(zRoadmapSignalCreateResult),
    signalDelete: oc
      .input(zRoadmapSignalDeleteInput.extend({ idempotencyKey: zId }))
      .output(zRoadmapSignalDeleteResult),
    signalMatchSuggest: oc.input(zRoadmapSignalMatchInput).output(zRoadmapSignalMatchResult),
  },
  startTime: oc
    .input(zProjectTimeStartInput.extend({ idempotencyKey: zId }))
    .output(zProjectTimeStartResult),
  stopTime: oc
    .input(zProjectTimeStopInput.extend({ idempotencyKey: zId }))
    .output(zProjectTimeStopResult),
  logTime: oc
    .input(zProjectTimeLogFields.extend({ idempotencyKey: zId }).refine(validTimeLogRange, PROJECT_TIME_LOG_RANGE_ISSUE))
    .output(zProjectTimeMutateResult),
  updateTimeEntry: oc
    .input(zProjectTimeUpdateFields.extend({ idempotencyKey: zId }).refine(validTimeUpdateRange, PROJECT_TIME_UPDATE_RANGE_ISSUE))
    .output(zProjectTimeMutateResult),
  deleteTimeEntry: oc
    .input(zProjectTimeDeleteInput.extend({ idempotencyKey: zId }))
    .output(zProjectTimeDeleteResult),
  timeSummary: oc.input(zProjectTimeSummaryInput).output(zProjectTimeSummaryResult),
  exportTimeCsv: oc.input(zProjectTimeExportCsvInput).output(zProjectTimeExportCsvResult),
  timeInvoiceHandoff: oc.input(zProjectTimeInvoiceHandoffInput).output(zProjectTimeInvoiceHandoffResult),
  markTimeBilled: oc
    .input(zProjectTimeMarkBilledInput.extend({ idempotencyKey: zId }))
    .output(zProjectTimeMarkBilledResult),
  unmarkTimeBilled: oc
    .input(zProjectTimeUnmarkBilledInput.extend({ idempotencyKey: zId }))
    .output(zProjectTimeUnmarkBilledResult),
  retainerRollover: oc.input(zProjectRetainerRolloverInput).output(zProjectRetainerRolloverResult),
  budgetHealthBrief: oc.input(zProjectBudgetHealthBriefInput).output(zProjectBudgetHealthBriefResult),
  triageAssist: oc.input(zProjectTriageIntakeAssistInput).output(zProjectTriageIntakeAssistResult),
  intakeReplyDraft: oc.input(zProjectIntakeReplyDraftInput).output(zProjectIntakeReplyDraftResult),
  triage: {
    create: oc
      .input(
        zProjectTriageCreateFields
          .extend({ idempotencyKey: zId })
          .refine(validProjectTriageSourcePair, PROJECT_TRIAGE_SOURCE_PAIR_ISSUE),
      )
      .output(zProjectTriageMutateResult),
    list: oc.input(zProjectTriageListInput).output(zProjectTriageListResult),
    accept: oc
      .input(zProjectTriageAcceptInput.extend({ idempotencyKey: zId }))
      .output(zProjectTriageAcceptResult),
    merge: oc
      .input(zProjectTriageMergeInput.extend({ idempotencyKey: zId }))
      .output(zProjectTriageMutateResult),
    snooze: oc
      .input(zProjectTriageSnoozeInput.extend({ idempotencyKey: zId }))
      .output(zProjectTriageMutateResult),
    decline: oc
      .input(zProjectTriageDeclineInput.extend({ idempotencyKey: zId }))
      .output(zProjectTriageMutateResult),
    reopen: oc
      .input(zProjectTriageReopenInput.extend({ idempotencyKey: zId }))
      .output(zProjectTriageMutateResult),
    assist: oc.input(zProjectTriageAssistInput).output(zProjectTriageAssistResult),
  },
  github: {
    bindingGet: oc.input(zGithubBindingGetInput).output(zGithubBindingGetResult),
    bindingSave: oc
      .input(zGithubBindingSaveInput.extend({ idempotencyKey: zId }))
      .output(zGithubBindingSaveResult),
    connectPat: oc.input(zGithubConnectPatRpcInput).output(zGithubConnectPatRpcResult),
    connectGitlab: oc.input(zGitlabConnectRpcInput).output(zGithubConnectPatRpcResult),
    connectBitbucket: oc.input(zBitbucketConnectRpcInput).output(zGithubConnectPatRpcResult),
    appOAuthStart: oc.input(zGithubAppOAuthStartRpcInput).output(zGithubAppOAuthStartRpcResult),
    connectApp: oc.input(zGithubConnectAppRpcInput).output(zGithubConnectAppRpcResult),
    rotatePatHook: oc.input(zGithubRotatePatHookRpcInput).output(zGithubRotatePatHookRpcResult),
    listAvailableRepos: oc.input(zGithubListAvailableReposRpcInput).output(zGithubListAvailableReposRpcResult),
    repoBind: oc
      .input(zGithubRepoBindInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ binding: zGithubProjectBindingView })),
    repoUnbind: oc
      .input(zGithubRepoUnbindInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ binding: zGithubProjectBindingView })),
    taskLinks: oc.input(zGithubTaskLinksQueryInput).output(zGithubTaskLinksQueryResult),
    taskLinkAdd: oc.input(zGithubTaskLinkAddRpcInput).output(zGithubTaskLinkAddRpcResult),
    taskLinkRemove: oc
      .input(zGithubTaskLinkRemoveInput.extend({ idempotencyKey: zId }))
      .output(z.strictObject({ removed: z.boolean() })),
    syncLog: oc.input(zGithubSyncLogQueryInput).output(zGithubSyncLogQueryResult),
    aiPrSummary: oc.input(zGithubPrSummaryRpcInput).output(zGithubPrSummaryRpcResult),
    aiIssueMatch: oc.input(zGithubIssueMatchRpcInput).output(zGithubIssueMatchRpcResult),
    createIssue: oc.input(zGithubCreateIssueRpcInput).output(zGithubCreateIssueResult),
  },
  portal: {
    linkList: oc.input(zProjectPortalLinkListInput).output(zProjectPortalLinkListResult),
    linkCreate: oc
      .input(zProjectPortalLinkCreateInput)
      .output(zProjectPortalLinkCreateResult),
    linkUpdate: oc
      .input(zProjectPortalLinkUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalLinkMutateResult),
    linkRotate: oc
      .input(zProjectPortalLinkRotateInput)
      .output(zProjectPortalLinkCreateResult),
    linkRevoke: oc
      .input(zProjectPortalLinkRevokeInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalLinkMutateResult),
    taskAdd: oc
      .input(zProjectPortalTaskAddInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalTaskMutateResult),
    taskUpdate: oc
      .input(zProjectPortalTaskUpdateInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalTaskMutateResult),
    taskRemove: oc
      .input(zProjectPortalTaskRemoveInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalTaskRemoveResult),
    taskReorder: oc
      .input(zProjectPortalTaskReorderInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalTaskReorderResult),
    feedbackList: oc
      .input(zProjectPortalFeedbackListInput)
      .output(zProjectPortalFeedbackListResult),
    feedbackReply: oc
      .input(zProjectPortalFeedbackReplyInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalFeedbackReplyResult),
    feedback: {
      shareToComms: oc
        .input(zProjectPortalFeedbackShareToCommsInput.extend({ idempotencyKey: zId }))
        .output(zProjectPortalFeedbackShareToCommsResult),
      convertToTask: oc
        .input(zProjectPortalFeedbackConvertToTaskInput.extend({ idempotencyKey: zId }))
        .output(zProjectPortalFeedbackConvertToTaskResult),
      digest: oc
        .input(zProjectPortalFeedbackDigestInput)
        .output(zProjectPortalFeedbackDigestResult),
    },
    updateSaveDraft: oc
      .input(zProjectPortalUpdateSaveDraftInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalUpdateMutateResult),
    updatePublish: oc
      .input(zProjectPortalUpdatePublishInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalUpdateMutateResult),
    updateDelete: oc
      .input(zProjectPortalUpdateDeleteInput.extend({ idempotencyKey: zId }))
      .output(zProjectPortalUpdateDeleteResult),
    updateDraftWithVy: oc
      .input(zProjectPortalUpdateDraftWithVyInput)
      .output(zProjectPortalUpdateDraftWithVyResult),
  },
  intakeForms: {
    list: oc.input(zProjectIntakeFormListInput).output(zProjectIntakeFormListResult),
    create: oc.input(zProjectIntakeFormCreateInput).output(zProjectIntakeFormCreateResult),
    update: oc
      .input(zProjectIntakeFormUpdateRpcInput)
      .output(zProjectIntakeFormUpdateResult),
    revoke: oc
      .input(zProjectIntakeFormRevokeInput.extend({ idempotencyKey: zId }))
      .output(zProjectIntakeFormMutateResult),
  },
  deliveryAnalytics: oc.input(zProjectDeliveryAnalyticsInput).output(zProjectDeliveryAnalytics),
  automationSlaSummary: oc.input(zProjectAutomationSlaSummaryInput).output(zProjectAutomationSlaSummaryResult),
  delivery: {
    insights: oc.input(zProjectDeliveryInsightsInput).output(zProjectDeliveryInsightsResult),
  },
  automations: {
    rulesList: oc.input(zProjectAutomationRulesListInput).output(zProjectAutomationRulesListResult),
    ruleCreate: oc.input(zProjectAutomationRuleCreateInput).output(z.strictObject({ rule: zProjectAutomationRule })),
    ruleUpdate: oc.input(zProjectAutomationRuleUpdateInput).output(z.strictObject({ rule: zProjectAutomationRule })),
    ruleDelete: oc.input(zProjectAutomationRuleDeleteInput).output(z.strictObject({ deleted: z.boolean() })),
    recommendations: oc
      .input(zProjectAutomationRecommendationsInput)
      .output(zProjectAutomationRecommendationsResult),
    runsList: oc.input(zProjectAutomationRunsListInput).output(zProjectAutomationRunsListResult),
    runRetry: oc.input(zProjectAutomationRunRetryInput).output(zProjectAutomationRunRetryResult),
    proposalsList: oc.input(zProjectAutomationProposalsListInput).output(zProjectAutomationProposalsListResult),
    proposalCreate: oc
      .input(zProjectAutomationProposalCreateInput)
      .output(z.strictObject({ proposal: zProjectAutomationProposal })),
    proposalApprove: oc.input(zProjectAutomationProposalDecideInput).output(zProjectAutomationProposalApproveResult),
    proposalReject: oc
      .input(zProjectAutomationProposalDecideInput)
      .output(z.strictObject({ proposal: zProjectAutomationProposal })),
    proposalUpdateDraft: oc
      .input(zProjectAutomationProposalUpdateDraftInput)
      .output(z.strictObject({ proposal: zProjectAutomationProposal })),
    proposalHydrateVy: oc
      .input(zProjectAutomationProposalHydrateVyInput)
      .output(zProjectAutomationProposalHydrateVyOutput),
    draftRule: oc.input(zProjectAutomationDraftRuleInput).output(zProjectAutomationDraftRuleResult),
    vySuggest: oc.input(zProjectAutomationVySuggestInput).output(zProjectAutomationVySuggestResult),
    simulate: oc.input(zProjectAutomationSimulateInput).output(zProjectAutomationSimulateResult),
  },
};

  // Electronic signatures (docs/plan/esign.md, #3325). Off-switchable via LUDY_MODULES and org_app_on.
export const signContract = {
  envelope: {
    list: oc.input(zSignEnvelopeListInput).output(zSignEnvelopeListResult),
    pulse: oc.input(zSignEnvelopePulseInput).output(zSignEnvelopePulseResult),
    signer_progress: oc.input(zSignEnvelopeSignerProgressInput).output(zSignEnvelopeSignerProgressResult),
    field_responses: oc.input(zSignEnvelopeFieldResponsesInput).output(zSignEnvelopeFieldResponsesResult),
    get: oc.input(z.strictObject({ envelopeId: zId })).output(zSignEnvelopeDetail),
    by_source: oc.input(zSignEnvelopeBySourceInput).output(zSignEnvelopeBySourceResult),
    events: oc.input(z.strictObject({ envelopeId: zId })).output(zSignEnvelopeEventsResult),
    lineage: oc.input(z.strictObject({ envelopeId: zId })).output(zSignEnvelopeLineageResult),
    counterparty_lineage: oc.input(zSignCounterpartyLineageInput).output(zSignCounterpartyLineageResult),
    verify: oc.input(z.strictObject({ envelopeId: zId })).output(zSignEnvelopeVerifyResult),
    create: oc.input(zSignEnvelopeCreateInput).output(zSignEnvelopeCreateResult),
    archive_external: oc.input(zSignEnvelopeArchiveExternalInput).output(zSignEnvelopeArchiveExternalResult),
    create_followup: oc.input(zSignEnvelopeCreateFollowupInput).output(zSignEnvelopeCreateResult),
    create_revision: oc.input(zSignEnvelopeCreateRevisionInput).output(zSignEnvelopeCreateRevisionResult),
    duplicate: oc.input(zSignEnvelopeDuplicateInput).output(zSignEnvelopeDuplicateResult),
    update: oc.input(zSignEnvelopeUpdateInput).output(zSignEnvelopeUpdateResult),
    shared_summary_set: oc.input(zSignEnvelopeSharedSummarySetInput).output(zSignEnvelopeSharedSummarySetResult),
    send: oc.input(zSignEnvelopeSendInput).output(zSignEnvelopeSendResult),
    remind: oc.input(zSignEnvelopeRemindInput).output(zSignEnvelopeRemindResult),
    reminder_schedule_set: oc.input(zSignEnvelopeReminderScheduleSetInput).output(zSignEnvelopeReminderScheduleSetResult),
    schedule_send: oc.input(zSignEnvelopeScheduleSendInput).output(zSignEnvelopeScheduleSendResult),
    cancel_scheduled_send: oc
      .input(zSignEnvelopeCancelScheduledSendInput)
      .output(zSignEnvelopeCancelScheduledSendResult),
    extendExpiry: oc.input(zSignEnvelopeExtendExpiryInput).output(zSignEnvelopeExtendExpiryResult),
    void: oc.input(zSignEnvelopeVoidInput).output(zSignEnvelopeVoidResult),
    acknowledge_decline: oc.input(zSignEnvelopeAcknowledgeDeclineInput).output(zSignEnvelopeAcknowledgeDeclineResult),
    folder_set: oc.input(zSignEnvelopeFolderSetInput).output(zSignEnvelopeFolderSetResult),
    star_set: oc.input(zSignEnvelopeStarSetInput).output(zSignEnvelopeStarSetResult),
    document: {
      add: oc.input(zSignEnvelopeDocumentAddInput).output(zSignEnvelopeDocumentAddResult),
      remove: oc.input(zSignEnvelopeDocumentRemoveInput).output(zSignEnvelopeDocumentRemoveResult),
      reorder: oc.input(zSignEnvelopeDocumentReorderInput).output(zSignEnvelopeDocumentReorderResult),
    },
    approval: {
      configure: oc.input(zSignEnvelopeApprovalConfigureInput).output(zSignEnvelopeApprovalStateResult),
      request: oc.input(zSignEnvelopeApprovalRequestInput).output(zSignEnvelopeApprovalStateResult),
      decide: oc.input(zSignEnvelopeApprovalDecideInput).output(zSignEnvelopeApprovalStateResult),
      withdraw: oc.input(zSignEnvelopeApprovalWithdrawInput).output(zSignEnvelopeApprovalStateResult),
      reopen: oc.input(zSignEnvelopeApprovalReopenInput).output(zSignEnvelopeApprovalStateResult),
      list: oc.input(zSignEnvelopeApprovalListInput).output(zSignEnvelopeApprovalStateResult),
      brief: oc.input(zSignApprovalBriefInput).output(zSignApprovalBriefResult),
    },
  },
  packet: {
    consistency_check: oc.input(zSignPacketConsistencyCheckInput).output(zSignPacketConsistencyCheckResult),
  },
  signer: {
    add: oc.input(zSignSignerAddInput).output(zSignSignerAddResult),
    remove: oc.input(zSignSignerRemoveInput).output(zSignSignerRemoveResult),
    reorder: oc.input(zSignSignerReorderInput).output(zSignSignerReorderResult),
    create_link: oc.input(zSignSignerCreateLinkInput).output(zSignSignerCreateLinkResult),
    correct_recipient: oc.input(zSignSignerCorrectRecipientInput).output(zSignSignerCorrectRecipientResult),
    start_in_person: oc.input(zSignSignerStartInPersonInput).output(zSignSignerStartInPersonResult),
    in_person_status: oc.input(zSignInPersonStatusInput).output(zSignInPersonStatusOutput),
    start_self_sign: oc.input(zSignSignerStartSelfSignInput).output(zSignSignerStartSelfSignResult),
    directory: oc.input(zSignSignerDirectoryInput).output(zSignSignerDirectoryResult),
  },
  field: {
    set: oc.input(zSignFieldSetInput).output(zSignFieldSetResult),
  },
  ai: {
    analyze: oc.input(zSignAiAnalyzeInput).output(zSignAiAnalyzeResult),
    get: oc.input(z.strictObject({ envelopeId: zId })).output(zSignAiAnalysisRecord.nullable()),
    suggest_logic: oc.input(zSignAiSuggestLogicInput).output(zSignAiSuggestLogicResult),
    post_seal_draft: oc.input(zSignPostSealDraftInput).output(zSignPostSealDraftResult),
    draft_invite: oc.input(zSignInviteDraftInput).output(zSignInviteDraftResult),
    intake_check: oc.input(zSignIntakeCheckInput).output(zSignIntakeCheckResult),
    folder_suggest: oc.input(zSignFolderSuggestInput).output(zSignFolderSuggestResult),
    check_attachment_checklist: oc
      .input(zSignAttachmentChecklistCheckInput)
      .output(zSignAttachmentChecklistCheckResult),
    pipeline_pulse_brief: oc.input(zSignPipelinePulseBriefInput).output(zSignPipelinePulseBriefResult),
    installment_extract: oc.input(zSignInstallmentExtractInput).output(zSignInstallmentExtractResult),
    installment_reminder_draft: oc
      .input(zSignInstallmentReminderDraftInput)
      .output(zSignInstallmentReminderDraftResult),
  },
  installment: {
    list: oc.input(zSignInstallmentListInput).output(zSignInstallmentListResult),
    portfolio_list: oc.input(zSignInstallmentPortfolioListInput).output(zSignInstallmentPortfolioListResult),
    replace: oc.input(zSignInstallmentReplaceInput).output(zSignInstallmentListResult),
    mark_paid: oc.input(zSignInstallmentMarkPaidInput).output(zSignEnvelopeInstallmentRecord),
    waive: oc.input(zSignInstallmentWaiveInput).output(zSignEnvelopeInstallmentRecord),
    set_auto_remind: oc.input(zSignInstallmentSetAutoRemindInput).output(zSignEnvelopeInstallmentRecord),
    send_reminder: oc.input(zSignInstallmentSendReminderInput).output(zSignInstallmentSendReminderResult),
  },
  acceptance: {
    draft_summary: oc.input(zSignAcceptanceDraftInput).output(zSignAcceptanceDraftResult),
  },
  diff: {
    compare: oc.input(zSignDiffCompareInput).output(zSignDiffCompareResult),
  },
  drafter: {
    proposeClauses: oc.input(zSignDrafterProposeInput).output(zSignDrafterProposeResult),
    renderPdf: oc.input(zSignDrafterRenderPdfInput).output(zSignDrafterRenderPdfResult),
    renderFollowupPdf: oc.input(zSignFollowupRenderPdfInput).output(zSignDrafterRenderPdfResult),
    proposeFollowup: oc.input(zSignFollowupDraftAiInput).output(zSignFollowupDraftAiResult),
    prefillFromBrief: oc.input(zSignDrafterPrefillFromBriefInput).output(zSignDrafterPrefillFromBriefResult),
  },
  template: {
    starterCatalog: oc.output(zSignStarterCatalogResult),
    installStarter: oc.input(zSignTemplateInstallStarterInput).output(zSignTemplateInstallStarterResult),
    list: oc.input(zSignTemplateListInput).output(zSignTemplateListResult),
    get: oc.input(z.strictObject({ templateId: zId })).output(zSignTemplateDetail),
    create: oc.input(zSignTemplateCreateInput).output(zSignTemplateCreateResult),
    update: oc.input(zSignTemplateUpdateInput).output(zSignTemplateUpdateResult),
    shared_summary_set: oc.input(zSignTemplateSharedSummarySetInput).output(zSignTemplateSharedSummarySetResult),
    roles_set: oc.input(zSignTemplateRolesSetInput).output(zSignTemplateRolesSetResult),
    fields_set: oc.input(zSignTemplateFieldsSetInput).output(zSignTemplateFieldsSetResult),
    archive: oc.input(zSignTemplateArchiveInput).output(zSignTemplateArchiveResult),
    approvers_set: oc.input(zSignTemplateApproversSetInput).output(zSignTemplateApproversSetResult),
    instantiate: oc.input(zSignTemplateInstantiateInput).output(zSignTemplateInstantiateResult),
    prefill: oc.input(zSignTemplatePrefillInput).output(zSignTemplatePrefillResult),
    direct_link_set: oc.input(zSignTemplateDirectLinkSetInput).output(zSignTemplateDirectLinkResult),
    direct_link_rotate: oc.input(zSignTemplateDirectLinkRotateInput).output(zSignTemplateDirectLinkResult),
    suggest_fields: oc.input(zSignTemplateSuggestFieldsInput).output(zSignTemplateSuggestFieldsResult),
    document: {
      add: oc.input(zSignTemplateDocumentAddInput).output(zSignTemplateDocumentAddResult),
      remove: oc.input(zSignTemplateDocumentRemoveInput).output(zSignTemplateDocumentRemoveResult),
      reorder: oc.input(zSignTemplateDocumentReorderInput).output(zSignTemplateDocumentReorderResult),
    },
  },
  ca: {
    settings: oc.output(zSignCaSettingsResult),
    save_connection: oc.input(zSignCaConnectionSaveInput).output(zSignCaConnectionRecord),
    disable_connection: oc.input(zSignCaConnectionDisableInput).output(zSignCaConnectionRecord),
    test_connection: oc.input(zSignCaConnectionTestInput).output(zSignCaConnectionRecord),
    list_requests: oc.input(z.strictObject({ envelopeId: zId })).output(zSignCaRequestListResult),
    initiate_request: oc.input(zSignCaRequestInitiateInput).output(zSignCaSigningRequestRecord),
  },
  obligation: {
    get: oc.input(z.strictObject({ envelopeId: zId })).output(zSignObligationGetResult),
    renewals_list: oc.input(zSignObligationRenewalsListInput).output(zSignObligationRenewalsListResult),
    renewal_brief: oc.input(zSignRenewalBriefInput).output(zSignRenewalBriefResult),
    extract: oc.input(zSignObligationExtractInput).output(zSignObligationExtractResult),
    upsert: oc.input(zSignObligationUpsertInput).output(zSignEnvelopeObligationRecord),
    dismiss_proposal: oc.input(zSignObligationDismissInput).output(zSignObligationDismissResult),
    complete_item: oc.input(zSignObligationCompleteItemInput).output(zSignEnvelopeObligationRecord),
  },
  member_signature: {
    list: oc.input(zSignMemberSignatureListInput).output(zSignMemberSignatureListResult),
    upsert: oc.input(zSignMemberSignatureUpsertInput).output(zSignMemberSignatureUpsertResult),
    delete: oc.input(zSignMemberSignatureDeleteInput).output(zSignMemberSignatureDeleteResult),
    check_kit: oc.input(zSignSignatureKitCheckInput).output(zSignSignatureKitCheckResult),
  },
  stamp: {
    list: oc.input(zSignOrgStampListInput).output(zSignOrgStampListResult),
    create: oc.input(zSignOrgStampCreateInput).output(zSignOrgStampCreateResult),
    archive: oc.input(zSignOrgStampArchiveInput).output(zSignOrgStampArchiveResult),
  },
  vault: {
    search: oc.input(zSignVaultSearchInput).output(zSignVaultSearchResult),
    ask: oc.input(zSignVaultAskInput).output(zSignVaultAskResult),
    portfolio_summary: oc.input(zSignVaultPortfolioSummaryInput).output(zSignVaultPortfolioSummaryResult),
  },
  webhook: {
    list: oc.input(zSignWebhookListInput).output(zSignWebhookListResult),
    deliveries: oc.input(zSignWebhookDeliveriesInput).output(zSignWebhookDeliveriesResult),
    create: oc.input(zSignWebhookCreateInput).output(zSignWebhookWithSecretResult),
    update: oc.input(zSignWebhookUpdateInput).output(zSignWebhookRecord),
    rotate_secret: oc.input(zSignWebhookRotateSecretInput).output(zSignWebhookWithSecretResult),
    delete: oc.input(zSignWebhookDeleteInput).output(zSignWebhookDeleteResult),
    ping: oc.input(zSignWebhookPingInput).output(zSignWebhookPingResult),
  },
  playbook: {
    rules_list: oc.input(zSignPlaybookRulesListInput).output(zSignPlaybookRulesListResult),
    rule_upsert: oc.input(zSignPlaybookRuleUpsertInput).output(zSignPlaybookRuleRecord),
    rule_delete: oc.input(zSignPlaybookRuleDeleteInput).output(zSignPlaybookRuleDeleteResult),
    seed_defaults: oc.input(zSignPlaybookSeedDefaultsInput).output(zSignPlaybookRulesListResult),
    get: oc.input(z.strictObject({ envelopeId: zId })).output(zSignPlaybookGetResult),
    evaluate: oc.input(zSignPlaybookEvaluateInput).output(zSignPlaybookEvaluateResult),
    override_finding: oc.input(zSignPlaybookOverrideFindingInput).output(zSignEnvelopePlaybookCheckRecord),
  },
  kyc: {
    list: oc.input(z.strictObject({ envelopeId: zId })).output(zSignKycListResult),
    run_deterministic: oc.input(zSignKycRunDeterministicInput).output(zSignKycCheckRecord),
    analyze: oc.input(zSignKycAnalyzeInput).output(zSignKycAnalyzeResult),
    confirm: oc.input(zSignKycConfirmInput).output(zSignKycCheckRecord),
  },
  api_keys: {
    list: oc.input(zSignApiKeyListInput).output(zSignApiKeyListResult),
    create: oc.input(zSignApiKeyCreateInput).output(zSignApiKeyCreateResult),
    revoke: oc.input(zSignApiKeyRevokeInput).output(zSignApiKeyRecord),
  },
  depositProfile: {
    get: oc.output(zSignDepositProfileGetResult),
    upsert: oc.input(zSignDepositProfileUpsertInput).output(zSignDepositProfile),
    clear: oc.input(zSignDepositProfileClearInput).output(zSignDepositProfileClearResult),
  },
  branding: {
    get: oc.output(zSignBrandingGetResult),
    save: oc.input(zSignBrandingSaveInput).output(zSignBrandingSaveResult),
    reset: oc.input(zSignBrandingResetInput).output(zSignBrandingResetResult),
  },
  folder: {
    list: oc.output(zSignFolderListResult),
    create: oc.input(zSignFolderCreateInput).output(zSignFolderCreateResult),
    rename: oc.input(zSignFolderRenameInput).output(zSignFolderRenameResult),
    delete: oc.input(zSignFolderDeleteInput).output(zSignFolderDeleteResult),
  },
  clause_snippet: {
    list: oc.input(zSignClauseSnippetListInput).output(zSignClauseSnippetListResult),
    upsert: oc.input(zSignClauseSnippetUpsertInput).output(zSignClauseSnippetRecord),
    delete: oc.input(zSignClauseSnippetDeleteInput).output(zSignClauseSnippetDeleteResult),
    seed_defaults: oc.input(zSignClauseSnippetSeedDefaultsInput).output(zSignClauseSnippetSeedDefaultsResult),
  },
  reminderSettings: {
    get: oc.output(zSignReminderSettingsGetResult),
    save: oc.input(zSignReminderSettingsSaveInput).output(zSignReminderSettingsSaveResult),
    reset: oc.input(zSignReminderSettingsResetInput).output(zSignReminderSettingsResetResult),
  },
  deposit: {
    set: oc.input(zSignEnvelopeDepositSetInput).output(zSignEnvelopeDepositRecord),
    clear: oc.input(zSignEnvelopeDepositClearInput).output(zSignEnvelopeDepositClearResult),
  },
  dossier: {
    readiness: oc.input(zSignDossierFilterInput).output(zSignDossierReadinessResult),
    ai_readiness: oc.input(zSignAuditReadinessAiInput).output(zSignAuditReadinessAiResult),
  },
  comment: {
    list: oc.input(zSignCommentListInput).output(zSignCommentListResult),
    reply: oc.input(zSignCommentReplyInput).output(zSignCommentReplyResult),
    resolve: oc.input(zSignCommentResolveInput).output(zSignCommentResolveResult),
    draft_reply: oc.input(zSignCommentDraftReplyInput).output(zSignCommentDraftReplyResult),
  },
  bulk: {
    create: oc.input(zSignBulkCreateInput).output(zSignBulkCreateResult),
    cancel: oc.input(zSignBulkCancelInput).output(zSignBulkCancelResult),
    retry_failed: oc.input(zSignBulkRetryFailedInput).output(zSignBulkRetryFailedResult),
    mint_link: oc.input(zSignBulkMintLinkInput).output(zSignBulkMintLinkResult),
    list: oc.input(zSignBulkListInput).output(zSignBulkListResult),
    get: oc.input(zSignBulkGetInput).output(zSignBulkGetResult),
    check_list: oc.input(zSignBulkCheckListInput).output(zSignBulkCheckListResult),
  },
  analytics: {
    summary: oc.input(zSignAnalyticsSummaryInput).output(zSignAnalyticsSummaryResult),
  },
};
