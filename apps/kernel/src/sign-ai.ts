// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Vy on eSign (#3351, #3821, #3822):
// 1. Reads envelope layout, SHA-256, and declared signer role keys in the caller's own transaction (sign.ai_analysis.source;
//    never reads signer emails or raw secrets).
// 2. Runs Vy outside any database transaction through the AI budget meter (metered 'sign.field_propose', 'sign.clause_summary',
//    'sign.version_diff', 'sign.contract_draft', and 'sign.obligation_extract' inside withAiScope).
// 3. Writes sanitized proposals strictly through Runtime.execute('sign.envelope.propose_fields' | 'sign.ai_analysis.record' |
//    'sign.obligation.propose') so persistence and tenancy enforcement stay inside the sign module.
// When AI is off, unconfigured, busy, not inspected, or AiBudgetExhaustedError fires, returns a structured status cleanly so
// core manual envelope creation, field placement, and sending keep working identically. Failures log codes only, never PDF text.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  SIGN_AI_PROMPT_VERSION,
  SIGN_PLAYBOOK_CHECK_PROMPT_VERSION,
  filterValidObligationVisionImages,
  isSparseScannedPdfText,
  buildDeterministicPostSealDraft,
  buildDeterministicSignAddendumChangeSummary,
  buildDeterministicSignIntakeCheck,
  buildDeterministicSignInviteDraft,
  buildDeterministicSignFolderSuggest,
  evaluateAttachmentChecklistDeterministic,
  buildDeterministicPipelinePulseBrief,
  buildDeterministicRenewalBrief,
  buildDeterministicTemplateFormFields,
  deterministicPrefillTemplateVariables,
  evaluateDeterministicBulkList,
  evaluateDeterministicSignatureKit,
  extractSignInstallmentsDeterministic,
  buildSignInstallmentReminderDraftDeterministic,
  withAiScope,
  type AiMeter,
  type SignAiPageInput,
  type SignAiReader,
  type SignObligationVisionImageInput,
  type SignClauseSummaryResult,
  type SignFieldProposeResult,
  type SignPacketConsistencyDocumentInput,
  type SignTemplatePrefillContactContext,
  type SignTemplatePrefillQuoteContext,
  type SignTemplatePrefillSalesOrderContext,
} from '@ludy/agent';
import {
  SIGN_ATTACHMENT_MAX_BYTES,
  SIGN_CONTRACT_DECIMAL_VALUE_PATTERN,
  SIGN_PLAYBOOK_MAX_TOTAL_CHARS,
  SIGN_BULK_CHECK_HEADERS_MAX,
  SIGN_BULK_CHECK_ROWS_MAX,
  SIGN_QUOTE_TABLE_MAX_ROWS,
  SIGN_UNCONDITIONAL_FIELD_TYPES,
  extractSignConditionReferences,
  extractSignFormulaReferences,
  isReservedSignFieldKey,
  parseSignFormulaAst,
  validateSignFieldLogicGraph,
  zSignFieldCondition,
  zSignFieldFormula,
  zSignFieldKey,
  type Contact,
  type Quote,
  type QuoteLine,
  type SalesOrder,
  type SignAiFieldKeyPatch,
  type SignAiLogicSuggestion,
  type SignAiSuggestLogicResult,
  type SignApprovalBriefResult,
  type SignAuditReadinessAiInput,
  type SignAuditReadinessAiResult,
  type SignInstallmentExtractInput,
  type SignInstallmentExtractResult,
  type SignInstallmentReminderDraftInput,
  type SignInstallmentReminderDraftResult,
  type SignBulkAnomalyCounts,
  type SignBulkAnomalyReasonGroup,
  type SignBulkAnomalySummaryInput,
  type SignBulkAnomalySummaryResult,
  type SignBulkCheckListInput,
  type SignBulkCheckListResult,
  type SignBulkStatusBreakdown,
  type SignCommentDraftReplyInput,
  type SignCommentDraftReplyResult,
  type SignEnvelopeChangeRequestsSummarizeInput,
  type SignEnvelopeChangeRequestsSummarizeResult,
  type SignDiffCompareInput,
  type SignDiffCompareResult,
  type SignDossierReadinessResult,
  type SignDrafterPrefillFromBriefInput,
  type SignDrafterPrefillFromBriefResult,
  type SignDrafterProposeInput,
  type SignDrafterProposeResult,
  type SignEnvelopeObligationRecordContract,
  type SignFieldCondition,
  type SignFieldFormula,
  type SignFollowupDraftAiInput,
  type SignFollowupDraftAiResult,
  type SignInviteDraftInput,
  type SignInviteDraftResult,
  type SignIntakeCheckInput,
  type SignIntakeCheckResult,
  type SignFolderSuggestInput,
  type SignFolderSuggestResult,
  type SignAttachmentChecklistCheckInput,
  type SignAttachmentChecklistCheckResult,
  type SignPipelinePulseBriefInput,
  type SignPipelinePulseBriefResult,
  type SignRenewalBriefInput,
  type SignRenewalBriefResult,
  type SignEnvelopePlaybookCheckRecord,
  type SignKycAiOutcomeContract,
  type SignKycAnalyzeResult,
  type SignKycCheckRecordContract,
  type SignKycListResultContract,
  type SignObligationAiOutcome,
  type SignObligationVisionPageInput,
  type SignPacketConsistencyCheckInput,
  type SignPacketConsistencyCheckResult,
  type SignPacketConsistencyFinding,
  type SignPlaybookAiOutcome,
  type SignPlaybookEvaluateResult,
  type SignPostSealDraftResult,
  type SignQuoteTableRowInput,
  type SignQuoteTableTotals,
  type SignTemplatePrefillInput,
  type SignTemplatePrefillResult,
  type SignTemplateSuggestFieldsInput,
  type SignTemplateSuggestFieldsResult,
  type SignSignatureKitCheckInput,
  type SignSignatureKitCheckResult,
  type SignVaultAskInput,
  type SignVaultAskResult,
  type SignVaultPortfolioSummaryResult,
  type SignVaultSearchResult,
  type zSignTemplateDetail,
} from '@ludy/kernel-contract';
import type { z } from 'zod';
import {
  DomainError,
  readVerified,
  type Actor,
  type BlobStore,
  type Runtime,
  type SystemActor,
  type UserActor,
} from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  STARTER_CONTRACT_TEMPLATES,
  buildDeterministicStarterVariables,
  computeSignQuoteTable,
  computeSignVersionDiff,
  filterAuditReadinessCandidatesForAi,
  neutralizeContractInputText,
  type SignAiAnalysisRecord,
  type SignAiExtractedPage,
  type SignAiProposedField,
  type SignAiRiskClause,
  type SignAiSource,
  type SignApprovalBriefSource,
  type SignCommentDraftSource,
  type SignChangeRequestSummarySource,
  type SignDiffSourceResult,
  type SignFollowupAiSourceResult,
  type SignInviteDraftSource,
  type SignIntakeCheckSource,
  type SignFolderSuggestSource,
  type SignAttachmentChecklistSource,
  type SignPipelinePulseBriefSource,
  type SignRenewalBriefSource,
  type SignKycSource,
  type SignLogicSuggestSource,
  type SignObligationSource,
  type SignPacketConsistencySource,
  type SignPlaybookSource,
  type SignPostSealSource,
  type SignInstallmentExtractSource,
  type SignInstallmentReminderDraftSource,
  type SignTemplateAiSource,
} from '@ludy/mod-sign';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, systemMeter, type MeterOptions } from './ai-meter.ts';

export type SignAiReaderPort = Pick<SignAiReader, 'proposeFields' | 'summarizeRiskClauses'> &
  Partial<
    Pick<
      SignAiReader,
      'summarizeVersionDiff'
      | 'proposeContractClauses'
      | 'prefillStarterFromBrief'
      | 'extractObligations'
      | 'answerVaultQuestion'
      | 'checkPlaybook'
      | 'checkKycAttachment'
      | 'checkPacketConsistency'
      | 'prefillTemplateVariables'
      | 'proposeAddendumDraft'
      | 'suggestFieldLogic'
      | 'draftPostSealSummary'
      | 'summarizeAuditReadiness'
      | 'draftNegotiationReply'
      | 'summarizeChangeRequests'
      | 'checkBulkList'
      | 'summarizeBulkAnomalies'
      | 'checkApprovalBrief'
      | 'draftInvite'
      | 'checkIntake'
      | 'suggestFolder'
      | 'summarizeRenewalBrief'
      | 'suggestTemplateFormFields'
      | 'checkAttachmentChecklist'
      | 'checkSignatureKit'
      | 'summarizePipelinePulseBrief'
      | 'extractInstallments'
      | 'draftInstallmentReminder'
    >
  >;

export interface SignAi {
  reader: SignAiReaderPort | null;
  budget: DraftBudget;
  obligationBudget?: DraftBudget;
  kycBudget?: DraftBudget;
}

export function signAi(
  reader: SignAi['reader'],
  budget: DraftBudget,
  obligationBudget?: DraftBudget,
  kycBudget?: DraftBudget,
): SignAi {
  return {
    reader,
    budget,
    ...(obligationBudget ? { obligationBudget } : {}),
    ...(kycBudget ? { kycBudget } : {}),
  };
}

export type SignAiOutcomeState = 'used' | 'off' | 'budget' | 'busy' | 'not_ready' | 'not_draft' | 'no_text' | 'failed';

export interface SignAiOutcome {
  ai: SignAiOutcomeState;
  status: 'completed' | 'off' | 'budget' | 'busy' | 'not_ready' | 'not_draft' | 'no_text' | 'failed';
  analysis: SignAiAnalysisRecord | null;
  proposedFields: SignAiProposedField[];
  riskClauses: SignAiRiskClause[];
  summaryText: string | null;
}

export interface ProposeEnvelopeAnalysisParams {
  ai: SignAi;
  runtime: Pick<Runtime, 'execute' | 'query'>;
  orgId: string;
  actor: UserActor | SystemActor;
  envelopeId: string;
  expectedSourceSha256?: string;
  pages?: readonly SignAiPageInput[];
  inspectPages?: (source: SignAiSource) => Promise<readonly SignAiPageInput[]>;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions;
  promptVersion?: string;
}

class SignAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'SignAiStoppedError';
  }
}

function emptyOutcome(
  ai: SignAiOutcomeState,
  analysis: SignAiAnalysisRecord | null = null,
): SignAiOutcome {
  return {
    ai,
    status: ai === 'used' ? 'completed' : ai,
    analysis,
    proposedFields: analysis?.proposedFields ?? [],
    riskClauses: analysis?.riskClauses ?? [],
    summaryText: analysis?.summaryText ?? null,
  };
}

function failedOutcome(existing: SignAiAnalysisRecord | null): SignAiOutcome {
  return {
    ai: 'failed',
    status: existing?.status === 'completed' ? 'completed' : 'failed',
    analysis: existing,
    proposedFields: existing?.proposedFields ?? [],
    riskClauses: existing?.riskClauses ?? [],
    summaryText: existing?.summaryText ?? null,
  };
}

function actorRateKey(actor: UserActor | SystemActor): string {
  return actor.type === 'user' ? actor.userId : `system:${actor.component}`;
}

export async function getEnvelopeAiAnalysis(
  runtime: Pick<Runtime, 'query'>,
  envelopeId: string,
  options: { actor: Actor; orgId: string },
): Promise<{ analysis: SignAiAnalysisRecord | null }> {
  const analysis = await runtime.query<SignAiAnalysisRecord | null>(
    'sign.ai_analysis.get',
    { envelopeId },
    options,
  );
  return { analysis };
}

export async function proposeEnvelopeAnalysis(params: ProposeEnvelopeAnalysisParams): Promise<SignAiOutcome> {
  const { ai, runtime, orgId, actor, envelopeId } = params;
  if (actor.type !== 'user' && actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Only workspace members or system workers can run eSign AI analysis');
  }
  const source = await runtime.query<SignAiSource>('sign.ai_analysis.source', { envelopeId }, { actor, orgId });
  if (
    params.expectedSourceSha256 &&
    params.expectedSourceSha256.toLowerCase() !== source.sourceSha256.toLowerCase()
  ) {
    throw new DomainError(
      'SIGN_PRIMARY_DOC_CHANGED',
      409,
      'Primary envelope document changed before analysis ran; refresh and try again.',
    );
  }

  const safeExisting = async (): Promise<SignAiAnalysisRecord | null> => {
    try {
      return (await getEnvelopeAiAnalysis(runtime, envelopeId, { actor, orgId })).analysis;
    } catch {
      return null;
    }
  };

  if (!ai.reader || source.aiStopped) {
    return emptyOutcome('off', await safeExisting());
  }
  if (actor.type === 'user' && source.status !== 'draft') {
    return emptyOutcome('not_draft', await safeExisting());
  }
  if (source.inspectStatus !== 'passed' || !source.pageCount || source.pageCount < 1) {
    return emptyOutcome('not_ready');
  }
  if (
    params.pages &&
    params.pages
      .filter((p) => Number.isInteger(p.page) && p.page >= 1 && p.page <= (source.pageCount ?? 0))
      .every((p) => p.text.trim().length === 0)
  ) {
    return emptyOutcome('no_text');
  }
  if (!params.pages && !params.inspectPages) {
    return emptyOutcome('no_text');
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return emptyOutcome('busy', await safeExisting());
  }

  const commandName = actor.type === 'user' ? 'sign.envelope.propose_fields' : 'sign.ai_analysis.record';
  const promptVersion = params.promptVersion ?? SIGN_AI_PROMPT_VERSION;

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignAiSource>('sign.ai_analysis.source', { envelopeId }, { actor, orgId });
    return latest.aiStopped;
  };

  const recordFailure = async (errorMessage: string): Promise<void> => {
    try {
      await runtime.execute(
        commandName,
        {
          envelopeId,
          sourceSha256: source.sourceSha256,
          expectedVersion: source.version,
          status: 'failed',
          proposedFields: [],
          riskClauses: [],
          summaryText: null,
          errorMessage,
          promptVersion,
        },
        { actor, orgId },
      );
    } catch {
      // Preserve clean degradation even if persisting failure status encounters a version or state conflict.
    }
  };

  const runScoped = async <T>(fn: () => Promise<T>): Promise<T> => {
    const baseMeter =
      params.meter === 'runtime'
        ? actor.type === 'user'
          ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
          : systemMeter(runtime as Runtime, params.meterOptions ?? {})
        : params.meter;
    const guardedMeter = guardAiMeter(baseMeter, {
      isStopped: isAiStopped,
      stoppedError: () => new SignAiStoppedError(),
    });
    return withAiScope({ orgId, meter: guardedMeter }, fn);
  };

  try {
    const pageCount = source.pageCount;
    const rawPages = params.pages ?? (params.inspectPages ? await params.inspectPages(source) : []);
    const extractedPages: SignAiExtractedPage[] = rawPages
      .filter((p) => Number.isInteger(p.page) && p.page >= 1 && p.page <= pageCount)
      .map((p) => ({ page: p.page, text: p.text }));
    if (extractedPages.every((p) => p.text.trim().length === 0)) {
      return emptyOutcome('no_text');
    }
    const reader = ai.reader;
    const dimsByPage = new Map((source.pageDimensions ?? []).map((d) => [d.page, d]));
    const pagesWithDims: SignAiPageInput[] = rawPages
      .filter((p) => Number.isInteger(p.page) && p.page >= 1 && p.page <= pageCount)
      .map((p) => {
        const dims = dimsByPage.get(p.page);
        return {
          page: p.page,
          text: p.text,
          ...(dims ? { widthPt: dims.widthPt, heightPt: dims.heightPt } : {}),
        };
      });

    const { fieldResult, clauseResult, budgetPartial } = await runScoped(async () => {
      const fResult: SignFieldProposeResult =
        source.signers.length > 0
          ? await reader.proposeFields({
              envelopeTitle: source.title,
              pageCount,
              pages: pagesWithDims,
              signerRoles: source.signers.map((s) => ({
                roleKey: s.roleKey,
                roleLabel: s.roleLabel,
                signerRole: s.signerRole,
                routingOrder: s.routingOrder,
              })),
            })
          : { kind: 'none', code: 'NO_SIGNERS', fields: [], droppedCount: 0 };

      if (await isAiStopped()) {
        throw new SignAiStoppedError();
      }
      try {
        const cResult: SignClauseSummaryResult = await reader.summarizeRiskClauses({
          envelopeTitle: source.title,
          pageCount,
          pages: pagesWithDims,
        });
        return { fieldResult: fResult, clauseResult: cResult, budgetPartial: false };
      } catch (err: unknown) {
        if (err instanceof AiBudgetExhaustedError && fResult.kind === 'proposals' && fResult.fields.length > 0) {
          const prior = await safeExisting();
          const keepPriorClauses =
            prior !== null && prior.status === 'completed' && prior.sourceSha256 === source.sourceSha256;
          return {
            fieldResult: fResult,
            clauseResult: {
              kind: 'none',
              code: 'EMPTY',
              summaryText: keepPriorClauses ? prior.summaryText : null,
              riskClauses: keepPriorClauses ? prior.riskClauses : [],
              droppedClauseCount: 0,
              summaryDropped: false,
            } satisfies SignClauseSummaryResult,
            budgetPartial: true,
          };
        }
        throw err;
      }
    });

    if (await isAiStopped()) {
      throw new SignAiStoppedError();
    }

    const signerIdByRoleKey = new Map(source.signers.map((s) => [s.roleKey, s.signerId]));
    const mappedFields = fieldResult.fields.map((f) => ({
      ...f,
      ...(signerIdByRoleKey.has(f.signerRoleKey) ? { signerId: signerIdByRoleKey.get(f.signerRoleKey) } : {}),
    }));

    const hasAnyOutput =
      mappedFields.length > 0 || clauseResult.riskClauses.length > 0 || clauseResult.summaryText !== null;
    if (!hasAnyOutput && (clauseResult.code === 'REFUSED' || fieldResult.droppedCount > 0)) {
      await recordFailure('AI_OUTPUT_REFUSED');
      return failedOutcome(await safeExisting());
    }

    const saved = await runtime.execute<SignAiAnalysisRecord>(
      commandName,
      {
        envelopeId,
        sourceSha256: source.sourceSha256,
        expectedVersion: source.version,
        status: 'completed',
        proposedFields: mappedFields,
        riskClauses: clauseResult.riskClauses,
        summaryText: clauseResult.summaryText,
        errorMessage: null,
        promptVersion,
        extractedPages,
      },
      { actor, orgId },
    );

    return {
      ai: budgetPartial ? 'budget' : 'used',
      status: saved.status === 'failed' ? 'failed' : 'completed',
      analysis: saved,
      proposedFields: saved.proposedFields,
      riskClauses: saved.riskClauses,
      summaryText: saved.summaryText,
    };
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return emptyOutcome('off', await safeExisting());
    }
    if (error instanceof AiBudgetExhaustedError) {
      return emptyOutcome('budget', await safeExisting());
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    if (error instanceof DomainError && error.status === 409) {
      const existing = await safeExisting();
      if (error.code === 'SIGN_ENVELOPE_NOT_DRAFT') return emptyOutcome('not_draft', existing);
      if (error.code === 'SIGN_AI_STOPPED') return emptyOutcome('off', existing);
      return failedOutcome(existing);
    }
    console.error('[sign-ai] analysis failed', error instanceof Error ? error.name : typeof error);
    await recordFailure(error instanceof Error ? error.name : 'AI_ANALYSIS_FAILED');
    return failedOutcome(await safeExisting());
  } finally {
    ticket.release();
  }
}

export interface CompareSignPdfVersionsParams {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: UserActor;
  input: SignDiffCompareInput;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions;
}

export async function compareSignPdfVersions(params: CompareSignPdfVersionsParams): Promise<SignDiffCompareResult> {
  const { ai, runtime, orgId, actor, input } = params;
  const source = await runtime.query<SignDiffSourceResult>(
    'sign.diff.source',
    {
      ...(input.fileIdV1 ? { fileIdV1: input.fileIdV1 } : {}),
      ...(input.fileIdV2 ? { fileIdV2: input.fileIdV2 } : {}),
    },
    { actor, orgId },
  );

  // Deterministic diff runs unconditionally so contract comparison works 100% identically when AI is off or over budget.
  const diff = computeSignVersionDiff(input.pagesV1, input.pagesV2);

  if (!input.includeAi || !ai.reader?.summarizeVersionDiff || source.aiStopped) {
    return { diff, ai: 'off', summaryText: null, riskDeltas: [] };
  }

  const hasText =
    input.pagesV1.some((p) => p.text.trim().length > 0) || input.pagesV2.some((p) => p.text.trim().length > 0);
  if (!hasText) {
    return { diff, ai: 'no_text', summaryText: null, riskDeltas: [] };
  }
  if (diff.stats.identical) {
    return { diff, ai: 'no_changes', summaryText: null, riskDeltas: [] };
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return { diff, ai: 'busy', summaryText: null, riskDeltas: [] };
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignDiffSourceResult>('sign.diff.source', {}, { actor, orgId });
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const changedHunks = diff.hunks
      .filter((h): h is typeof h & { kind: 'added' | 'removed' | 'modified' } => h.kind !== 'unchanged')
      .map((h) => ({
        index: h.index,
        kind: h.kind,
        pageV1: h.pageV1,
        pageV2: h.pageV2,
        beforeText: h.beforeText,
        afterText: h.afterText,
      }));

    const summarize = ai.reader.summarizeVersionDiff.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () =>
      summarize({
        ...(input.titleV1 ? { titleV1: input.titleV1 } : {}),
        ...(input.titleV2 ? { titleV2: input.titleV2 } : {}),
        pageCountV1: Math.max(1, diff.pageCountV1),
        pageCountV2: Math.max(1, diff.pageCountV2),
        pagesV1: input.pagesV1,
        pagesV2: input.pagesV2,
        changedHunks,
      }),
    );

    if (await isAiStopped()) {
      return { diff, ai: 'off', summaryText: null, riskDeltas: [] };
    }
    if (aiRes.kind === 'none') {
      return {
        diff,
        ai: aiRes.code === 'REFUSED' ? 'failed' : 'used',
        summaryText: null,
        riskDeltas: [],
      };
    }

    return {
      diff,
      ai: 'used',
      summaryText: aiRes.summaryText,
      riskDeltas: aiRes.riskDeltas,
    };
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return { diff, ai: 'off', summaryText: null, riskDeltas: [] };
    }
    if (error instanceof AiBudgetExhaustedError) {
      return { diff, ai: 'budget', summaryText: null, riskDeltas: [] };
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] version diff summary failed', error instanceof Error ? error.name : typeof error);
    return { diff, ai: 'failed', summaryText: null, riskDeltas: [] };
  } finally {
    ticket.release();
  }
}

export interface ProposeSignContractDraftParams {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: UserActor;
  input: SignDrafterProposeInput;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions;
}

export async function proposeSignContractDraftClauses(
  params: ProposeSignContractDraftParams,
): Promise<SignDrafterProposeResult> {
  const { ai, runtime, orgId, actor, input } = params;
  const source = await runtime.query<{ aiStopped: boolean }>('sign.drafter.ai_source', {}, { actor, orgId });

  const normalizedValue = input.variables.contractValue
    ? money(input.variables.contractValue).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed()
    : null;

  if (!ai.reader?.proposeContractClauses || source.aiStopped) {
    return { ai: 'off', summaryNote: null, proposedClauses: [] };
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return { ai: 'busy', summaryNote: null, proposedClauses: [] };
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<{ aiStopped: boolean }>('sign.drafter.ai_source', {}, { actor, orgId });
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const propose = ai.reader.proposeContractClauses.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () =>
      propose({
        templateKind: input.variables.templateKind,
        partyAName: input.variables.partyA.name,
        partyBName: input.variables.partyB.name,
        scopeSummary: input.variables.scopeSummary,
        contractValue: normalizedValue,
        currency: input.variables.currency,
        effectiveDate: input.variables.effectiveDate,
        expiryDate: input.variables.expiryDate ?? null,
        instructions: input.instructions,
      }),
    );

    if (await isAiStopped()) {
      return { ai: 'off', summaryNote: null, proposedClauses: [] };
    }
    if (aiRes.kind === 'none') {
      return {
        ai: aiRes.code === 'REFUSED' ? 'failed' : 'used',
        summaryNote: null,
        proposedClauses: [],
      };
    }

    return {
      ai: 'used',
      summaryNote: aiRes.summaryNote,
      proposedClauses: aiRes.proposedClauses,
    };
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return { ai: 'off', summaryNote: null, proposedClauses: [] };
    }
    if (error instanceof AiBudgetExhaustedError) {
      return { ai: 'budget', summaryNote: null, proposedClauses: [] };
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] contract draft proposal failed', error instanceof Error ? error.name : typeof error);
    return { ai: 'failed', summaryNote: null, proposedClauses: [] };
  } finally {
    ticket.release();
  }
}

export interface PrefillSignStarterFromBriefParams {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'> & Partial<Pick<Runtime, 'installed' | 'appOn'>>;
  orgId: string;
  actor: UserActor;
  input: SignDrafterPrefillFromBriefInput;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions;
}

interface OrgMemberSummaryForStarter {
  userId: string;
  displayName: string | null;
  role: string;
}

interface OrgProfileForStarter {
  name: string;
  taxCode: string | null;
  address: string | null;
  members?: OrgMemberSummaryForStarter[];
}

function buildStarterPrefillSummary(
  language: 'vi' | 'en',
  kind: SignDrafterPrefillFromBriefInput['kind'],
  status: SignDrafterPrefillFromBriefResult['status'],
  hasCrmContact: boolean,
  aiSuggestedCount: number,
): string {
  const meta = STARTER_CONTRACT_TEMPLATES[kind];
  if (language === 'en') {
    if (status === 'off') {
      return `AI is off. Pre-filled ${meta.labelEn} from your organization profile${hasCrmContact ? ' and CRM contact' : ''}.`;
    }
    if (status === 'budget') {
      return `AI monthly budget reached. Pre-filled ${meta.labelEn} from your organization profile${hasCrmContact ? ' and CRM contact' : ''}.`;
    }
    if (status === 'fallback') {
      return `Could not extract fields from the brief. Pre-filled ${meta.labelEn} from your organization profile${hasCrmContact ? ' and CRM contact' : ''}.`;
    }
    if (aiSuggestedCount > 0) {
      return `Vy suggested ${aiSuggestedCount} field(s) for ${meta.labelEn}. Review all fields before creating the template.`;
    }
    return `Pre-filled ${meta.labelEn} from your organization profile${hasCrmContact ? ' and CRM contact' : ''}.`;
  }
  if (status === 'off') {
    return `AI đang tắt. Đã điền sẵn ${meta.labelVi} từ hồ sơ doanh nghiệp${hasCrmContact ? ' và danh bạ CRM' : ''}.`;
  }
  if (status === 'budget') {
    return `Đã hết hạn mức AI tháng này. Đã điền sẵn ${meta.labelVi} từ hồ sơ doanh nghiệp${hasCrmContact ? ' và danh bạ CRM' : ''}.`;
  }
  if (status === 'fallback') {
    return `Chưa tách được nội dung từ mô tả. Đã điền sẵn ${meta.labelVi} từ hồ sơ doanh nghiệp${hasCrmContact ? ' và danh bạ CRM' : ''}.`;
  }
  if (aiSuggestedCount > 0) {
    return `Vy đã gợi ý ${aiSuggestedCount} trường cho ${meta.labelVi}. Vui lòng kiểm tra lại trước khi tạo mẫu.`;
  }
  return `Đã điền sẵn ${meta.labelVi} từ hồ sơ doanh nghiệp${hasCrmContact ? ' và danh bạ CRM' : ''}.`;
}

interface CrmContactForStarter {
  name: string;
  company?: { name: string } | null;
  taxCode: string | null;
  address: string | null;
  email: string | null;
}

function todayVietnamIso(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());
}

export async function prefillSignStarterFromBrief(
  params: PrefillSignStarterFromBriefParams,
): Promise<SignDrafterPrefillFromBriefResult> {
  const { ai, runtime, orgId, actor, input } = params;
  const language: 'vi' | 'en' = input.language ?? 'vi';

  // Enforce SIGN_WRITERS access and read AI kill-switch before touching org/CRM data.
  const aiSource = await runtime.query<{ aiStopped: boolean }>('sign.drafter.ai_source', {}, { actor, orgId });
  const org = await runtime.query<OrgProfileForStarter>('kernel.org.get', {}, { actor, orgId });
  const callerMember = org.members?.find((m: OrgMemberSummaryForStarter) => m.userId === actor.userId);
  const ownerMember = org.members?.find((m: OrgMemberSummaryForStarter) => m.role === 'owner');
  const orgRepresentative = callerMember?.displayName ?? ownerMember?.displayName ?? null;

  let crmContact: {
    name: string;
    companyName: string | null;
    taxCode: string | null;
    address: string | null;
    email: string | null;
  } | null = null;

  if (input.crmContactId) {
    const crmAvailable =
      (runtime.installed ? runtime.installed('crm') : true) &&
      (runtime.appOn ? await runtime.appOn(orgId, 'crm') : true);
    if (crmAvailable) {
      const contact = await runtime.query<CrmContactForStarter | null>(
        'crm.contact.get',
        { partyId: input.crmContactId },
        { actor, orgId },
      );
      if (contact) {
        crmContact = {
          name: contact.name,
          companyName: contact.company?.name ?? null,
          taxCode: contact.taxCode,
          address: contact.address,
          email: contact.email,
        };
      }
    }
  }

  const todayIso = todayVietnamIso();
  const deterministicVars = buildDeterministicStarterVariables({
    kind: input.kind,
    orgName: org.name,
    orgTaxCode: org.taxCode,
    orgAddress: org.address,
    orgRepresentative,
    crmContact,
    todayIso,
  });

  const trimmedBrief = input.brief?.trim() ?? '';
  if (!trimmedBrief) {
    return {
      status: 'ok',
      tainted: true,
      variables: deterministicVars,
      customClauses: [],
      aiSuggestedKeys: [],
      summary: buildStarterPrefillSummary(language, input.kind, 'ok', Boolean(crmContact), 0),
    };
  }

  if (!ai.reader?.prefillStarterFromBrief || aiSource.aiStopped) {
    return {
      status: 'off',
      tainted: true,
      variables: deterministicVars,
      customClauses: [],
      aiSuggestedKeys: [],
      summary: buildStarterPrefillSummary(language, input.kind, 'off', Boolean(crmContact), 0),
    };
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return {
      status: 'fallback',
      tainted: true,
      variables: deterministicVars,
      customClauses: [],
      aiSuggestedKeys: [],
      summary: buildStarterPrefillSummary(language, input.kind, 'fallback', Boolean(crmContact), 0),
    };
  }

  try {
    const isAiStopped = async (): Promise<boolean> => {
      const latest = await runtime.query<{ aiStopped: boolean }>('sign.drafter.ai_source', {}, { actor, orgId });
      return latest.aiStopped;
    };

    const baseMeter =
      params.meter === 'runtime'
        ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
        : params.meter;
    const guardedMeter = guardAiMeter(baseMeter, {
      isStopped: isAiStopped,
      stoppedError: () => new SignAiStoppedError(),
    });

    const prefill = ai.reader.prefillStarterFromBrief.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () =>
      prefill({
        kind: input.kind,
        brief: trimmedBrief,
        language,
        orgName: org.name,
        orgTaxCode: org.taxCode,
        orgAddress: org.address,
        crmContact: crmContact
          ? {
              name: crmContact.name,
              companyName: crmContact.companyName,
              taxCode: crmContact.taxCode,
              address: crmContact.address,
            }
          : null,
        todayIso,
      }),
    );

    if (await isAiStopped()) {
      return {
        status: 'off',
        tainted: true,
        variables: deterministicVars,
        customClauses: [],
        aiSuggestedKeys: [],
        summary: buildStarterPrefillSummary(language, input.kind, 'off', Boolean(crmContact), 0),
      };
    }

    if (aiRes.kind === 'none') {
      return {
        status: 'fallback',
        tainted: true,
        variables: deterministicVars,
        customClauses: [],
        aiSuggestedKeys: [],
        summary: buildStarterPrefillSummary(language, input.kind, 'fallback', Boolean(crmContact), 0),
      };
    }

    const aiSuggestedKeys: string[] = [];
    const mergedPartyB = { ...deterministicVars.partyB };
    if (aiRes.partyB?.name) {
      const cleanName = neutralizeContractInputText(aiRes.partyB.name);
      if (cleanName) {
        mergedPartyB.name = cleanName.slice(0, 200);
        aiSuggestedKeys.push('partyB.name');
      }
    }
    if (aiRes.partyB?.taxCode) {
      const cleanTax = neutralizeContractInputText(aiRes.partyB.taxCode);
      if (cleanTax) {
        mergedPartyB.taxCode = cleanTax.slice(0, 32);
        aiSuggestedKeys.push('partyB.taxCode');
      }
    }
    if (aiRes.partyB?.address) {
      const cleanAddr = neutralizeContractInputText(aiRes.partyB.address);
      if (cleanAddr) {
        mergedPartyB.address = cleanAddr.slice(0, 300);
        aiSuggestedKeys.push('partyB.address');
      }
    }
    if (aiRes.partyB?.representative) {
      const cleanRep = neutralizeContractInputText(aiRes.partyB.representative);
      if (cleanRep) {
        mergedPartyB.representative = cleanRep.slice(0, 160);
        aiSuggestedKeys.push('partyB.representative');
      }
    }

    let contractValue = deterministicVars.contractValue ?? null;
    if (aiRes.valueAmount) {
      const cleanedVal = neutralizeContractInputText(aiRes.valueAmount);
      if (SIGN_CONTRACT_DECIMAL_VALUE_PATTERN.test(cleanedVal)) {
        const normalized = money(cleanedVal).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed();
        if (SIGN_CONTRACT_DECIMAL_VALUE_PATTERN.test(normalized)) {
          contractValue = normalized;
          aiSuggestedKeys.push('contractValue');
        }
      }
    }

    let currency = deterministicVars.currency;
    if (aiRes.currency && aiRes.currency !== currency) {
      currency = aiRes.currency;
      aiSuggestedKeys.push('currency');
    }

    let scopeSummary = deterministicVars.scopeSummary;
    if (aiRes.scopeSummary) {
      const cleanScope = neutralizeContractInputText(aiRes.scopeSummary);
      if (cleanScope) {
        scopeSummary = cleanScope.slice(0, 3000);
        aiSuggestedKeys.push('scopeSummary');
      }
    }

    let effectiveDate = deterministicVars.effectiveDate;
    if (aiRes.effectiveDate && /^\d{4}-\d{2}-\d{2}$/.test(aiRes.effectiveDate)) {
      effectiveDate = aiRes.effectiveDate;
      aiSuggestedKeys.push('effectiveDate');
    }

    let expiryDate = deterministicVars.expiryDate ?? null;
    if (aiRes.expiryDate && /^\d{4}-\d{2}-\d{2}$/.test(aiRes.expiryDate)) {
      expiryDate = aiRes.expiryDate;
      aiSuggestedKeys.push('expiryDate');
    }

    const customClauses: Array<{ heading: string; body: string }> = [];
    if (aiRes.paymentTerms) {
      const cleanPayment = neutralizeContractInputText(aiRes.paymentTerms);
      if (cleanPayment) {
        customClauses.push({
          heading: language === 'en' ? 'Payment Terms' : 'Điều khoản thanh toán (Payment Terms)',
          body: cleanPayment.slice(0, 3000),
        });
        aiSuggestedKeys.push('paymentTerms');
      }
    }
    const aiCustomClauses = aiRes.customClauses ?? [];
    for (const clause of aiCustomClauses) {
      const heading = neutralizeContractInputText(clause.heading).slice(0, 200);
      const body = neutralizeContractInputText(clause.body).slice(0, 3000);
      if (heading && body) {
        customClauses.push({ heading, body });
      }
    }
    if (aiCustomClauses.length > 0) {
      aiSuggestedKeys.push('customClauses');
    }

    const summary = aiRes.summary
      ? neutralizeContractInputText(aiRes.summary).slice(0, 600)
      : buildStarterPrefillSummary(language, input.kind, 'ok', Boolean(crmContact), aiSuggestedKeys.length);

    return {
      status: 'ok',
      tainted: true,
      variables: {
        ...deterministicVars,
        partyB: mergedPartyB,
        scopeSummary,
        contractValue,
        currency,
        effectiveDate,
        expiryDate,
        customClauses: customClauses.map((c) => ({ ...c, proposedByAi: true })),
      },
      customClauses,
      aiSuggestedKeys,
      summary,
    };
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return {
        status: 'off',
        tainted: true,
        variables: deterministicVars,
        customClauses: [],
        aiSuggestedKeys: [],
        summary: buildStarterPrefillSummary(language, input.kind, 'off', Boolean(crmContact), 0),
      };
    }
    if (error instanceof AiBudgetExhaustedError) {
      return {
        status: 'budget',
        tainted: true,
        variables: deterministicVars,
        customClauses: [],
        aiSuggestedKeys: [],
        summary: buildStarterPrefillSummary(language, input.kind, 'budget', Boolean(crmContact), 0),
      };
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] starter brief prefill failed', error instanceof Error ? error.name : typeof error);
    return {
      status: 'fallback',
      tainted: true,
      variables: deterministicVars,
      customClauses: [],
      aiSuggestedKeys: [],
      summary: buildStarterPrefillSummary(language, input.kind, 'fallback', Boolean(crmContact), 0),
    };
  } finally {
    ticket.release();
  }
}

export interface SignObligationExtractOutcome {
  ai: SignObligationAiOutcome;
  status:
    | 'proposed'
    | 'confirmed'
    | 'off'
    | 'budget'
    | 'busy'
    | 'not_ready'
    | 'not_completed'
    | 'no_text'
    | 'empty'
    | 'failed';
  obligation: SignEnvelopeObligationRecordContract | null;
}

export interface ProposeEnvelopeObligationsParams {
  ai: SignAi;
  runtime: Pick<Runtime, 'execute' | 'query'>;
  orgId: string;
  actor: UserActor | SystemActor;
  envelopeId: string;
  pages?: readonly SignAiPageInput[];
  visionPages?: readonly SignObligationVisionPageInput[];
  inspectPages?: (source: SignObligationSource) => Promise<readonly SignAiPageInput[]>;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions;
  promptVersion?: string;
}

function decodeObligationVisionPages(
  visionPages: readonly SignObligationVisionPageInput[] | undefined,
  pageCount: number,
): SignObligationVisionImageInput[] {
  if (!visionPages || visionPages.length === 0) return [];
  const decoded: SignObligationVisionImageInput[] = [];
  for (const vp of visionPages) {
    if (vp.mediaType !== 'image/png' && vp.mediaType !== 'image/jpeg') continue;
    const raw = vp.dataBase64.trim();
    if (!raw || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) continue;
    const bytes = new Uint8Array(Buffer.from(raw, 'base64'));
    decoded.push({
      page: vp.page,
      bytes,
      mediaType: vp.mediaType,
      widthPx: vp.widthPx,
      heightPx: vp.heightPx,
    });
  }
  return filterValidObligationVisionImages(decoded, pageCount);
}

function obligationOutcome(
  ai: Exclude<SignObligationAiOutcome, 'used'>,
  existing: SignEnvelopeObligationRecordContract | null = null,
): SignObligationExtractOutcome {
  return {
    ai,
    status: ai,
    obligation: existing,
  };
}

export async function proposeEnvelopeObligations(
  params: ProposeEnvelopeObligationsParams,
): Promise<SignObligationExtractOutcome> {
  const { ai, runtime, orgId, actor, envelopeId } = params;
  if (actor.type !== 'user' && actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Only workspace members or system workers can extract contract obligations');
  }

  const source = await runtime.query<SignObligationSource>(
    'sign.obligation.source',
    { envelopeId },
    { actor, orgId },
  );

  const safeExisting = async (): Promise<SignEnvelopeObligationRecordContract | null> => {
    try {
      const res = await runtime.query<{ obligation: SignEnvelopeObligationRecordContract | null }>(
        'sign.obligation.get',
        { envelopeId },
        { actor, orgId },
      );
      return res.obligation;
    } catch {
      return null;
    }
  };

  if (!ai.reader?.extractObligations || source.aiStopped) {
    return obligationOutcome('off', await safeExisting());
  }
  if (source.status !== 'completed') {
    return obligationOutcome('not_completed', await safeExisting());
  }
  if (source.inspectStatus !== 'passed' || !source.pageCount || source.pageCount < 1) {
    return obligationOutcome('not_ready', await safeExisting());
  }
  const decodedVisionImages = decodeObligationVisionPages(params.visionPages, source.pageCount);
  const preFilteredPages = params.pages
    ? params.pages.filter((p) => Number.isInteger(p.page) && p.page >= 1 && p.page <= (source.pageCount ?? 0))
    : null;
  const preTextChars = preFilteredPages ? preFilteredPages.reduce((sum, p) => sum + p.text.trim().length, 0) : 0;
  const preSparseScan = preFilteredPages ? isSparseScannedPdfText(preFilteredPages) : true;
  const wantsVisionFallback = decodedVisionImages.length > 0 && preSparseScan;
  if (
    wantsVisionFallback &&
    (source.sourceKind === 'hr_contract' || source.sourceKind === 'meeting_minutes')
  ) {
    return obligationOutcome('off', await safeExisting());
  }
  if (
    preFilteredPages &&
    preTextChars === 0 &&
    decodedVisionImages.length === 0
  ) {
    return obligationOutcome('no_text', await safeExisting());
  }
  if (!params.pages && !params.inspectPages && decodedVisionImages.length === 0) {
    return obligationOutcome('no_text', await safeExisting());
  }

  const rateBudget = ai.obligationBudget ?? ai.budget;
  const ticket = rateBudget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return obligationOutcome('busy', await safeExisting());
  }

  const promptVersion = params.promptVersion ?? SIGN_AI_PROMPT_VERSION;
  const extractObligations = ai.reader.extractObligations.bind(ai.reader);

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignObligationSource>(
      'sign.obligation.source',
      { envelopeId },
      { actor, orgId },
    );
    return latest.aiStopped;
  };

  const runScoped = async <T>(fn: () => Promise<T>): Promise<T> => {
    const baseMeter =
      params.meter === 'runtime'
        ? actor.type === 'user'
          ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
          : systemMeter(runtime as Runtime, params.meterOptions ?? {})
        : params.meter;
    const guardedMeter = guardAiMeter(baseMeter, {
      isStopped: isAiStopped,
      stoppedError: () => new SignAiStoppedError(),
    });
    return withAiScope({ orgId, meter: guardedMeter }, fn);
  };

  try {
    const pageCount = source.pageCount;
    const rawPages = params.pages ?? (params.inspectPages ? await params.inspectPages(source) : []);
    const extractedPages: SignAiExtractedPage[] = rawPages
      .filter((p) => Number.isInteger(p.page) && p.page >= 1 && p.page <= pageCount)
      .map((p) => ({ page: p.page, text: p.text }));
    const totalTextChars = extractedPages.reduce((sum, p) => sum + p.text.trim().length, 0);
    const useVisionImages =
      decodedVisionImages.length > 0 && isSparseScannedPdfText(extractedPages)
        ? decodedVisionImages
        : undefined;
    if (useVisionImages && (source.sourceKind === 'hr_contract' || source.sourceKind === 'meeting_minutes')) {
      return obligationOutcome('off', await safeExisting());
    }
    if (totalTextChars === 0 && !useVisionImages) {
      return obligationOutcome('no_text', await safeExisting());
    }

    const extractResult = await runScoped(() =>
      extractObligations({
        envelopeTitle: source.title,
        pageCount,
        pages: extractedPages,
        ...(source.sourceKind ? { sourceKind: source.sourceKind } : {}),
        ...(useVisionImages ? { visionImages: useVisionImages } : {}),
      }),
    );

    if (await isAiStopped()) {
      throw new SignAiStoppedError();
    }

    if (extractResult.kind === 'none' || !extractResult.proposal) {
      return obligationOutcome(
        extractResult.code === 'REFUSED' ? 'failed' : 'empty',
        await safeExisting(),
      );
    }

    const saved = await runtime.execute<SignEnvelopeObligationRecordContract>(
      'sign.obligation.propose',
      {
        envelopeId,
        promptVersion,
        proposal: extractResult.proposal,
        ...(useVisionImages ? {} : { extractedPages }),
      },
      { actor, orgId },
    );

    return {
      ai: 'used',
      status: saved.status === 'confirmed' ? 'confirmed' : 'proposed',
      obligation: saved,
    };
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return obligationOutcome('off', await safeExisting());
    }
    if (error instanceof AiBudgetExhaustedError) {
      return obligationOutcome('budget', await safeExisting());
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    if (error instanceof DomainError && error.code === 'SIGN_OBLIGATION_ENVELOPE_NOT_COMPLETED') {
      return obligationOutcome('not_completed', await safeExisting());
    }
    console.error('[sign-ai] obligation extraction failed', error instanceof Error ? error.name : typeof error);
    return obligationOutcome('failed', await safeExisting());
  } finally {
    ticket.release();
  }
}

export interface AskSignVaultParams {
  ai: SignAi;
  runtime: Pick<Runtime, 'execute' | 'query'>;
  orgId: string;
  actor: UserActor;
  input: SignVaultAskInput;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions;
}

const PORTFOLIO_SUMMARY_QUESTION_RE =
  /(?:danh\s+m[uụ]c|t[oổ]ng\s+(?:s[oố]|gi[aá]\s+tr[iị]|h[oợ]p\s+[đd][oồ]ng)|bao\s+nhi[eê]u\s+h[oợ]p\s+[đd][oồ]ng|how\s+many\s+contracts|total\s+contract\s+value|portfolio)/iu;

function formatDeterministicPortfolioAnswer(
  summary: SignVaultPortfolioSummaryResult,
  question: string,
): string {
  const isEnglish = /[a-z]/i.test(question) && !/[àáảãạăằắẳẵặâầấẩẫậđèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ]/i.test(question) && /\b(?:how|many|what|total|contracts?|portfolio|expir)/i.test(question);
  const currencyParts = summary.currencyTotals
    .slice(0, 4)
    .map((c) => `${c.totalValue} ${c.currency}`)
    .join(', ');
  if (isEnglish) {
    return `Portfolio summary (${summary.asOfDate}): ${summary.totalEnvelopes} contracts (${summary.statusCounts.activeCount} active, ${summary.statusCounts.completedCount} completed, ${summary.statusCounts.draftCount} draft, ${summary.statusCounts.closedCount} closed)${currencyParts ? `; confirmed values: ${currencyParts}` : ''}.`;
  }
  return `Tổng quan danh mục (${summary.asOfDate}): có ${summary.totalEnvelopes} hợp đồng (${summary.statusCounts.activeCount} đang ký, ${summary.statusCounts.completedCount} hoàn tất, ${summary.statusCounts.draftCount} nháp, ${summary.statusCounts.closedCount} đã đóng)${currencyParts ? `; giá trị đã xác nhận: ${currencyParts}` : ''}.`;
}

export async function askSignVault(params: AskSignVaultParams): Promise<SignVaultAskResult> {
  const { ai, runtime, orgId, actor, input } = params;
  const aiSource = await runtime.query<{ aiStopped: boolean }>('sign.drafter.ai_source', {}, { actor, orgId });

  const searchRes = await runtime.query<SignVaultSearchResult>(
    'sign.vault.search',
    {
      question: input.question,
      ...(input.status !== undefined ? { status: input.status } : {}),
      limit: input.limit ?? 12,
    },
    { actor, orgId },
  );

  const items = searchRes.items;
  const reader = ai.reader;
  const answerVaultFn = !aiSource.aiStopped ? reader?.answerVaultQuestion : undefined;
  if (items.length === 0) {
    if (reader && answerVaultFn && input.status === undefined && PORTFOLIO_SUMMARY_QUESTION_RE.test(input.question)) {
      const fallbackSummary = await runtime.query<SignVaultPortfolioSummaryResult>(
        'sign.vault.portfolio_summary',
        {},
        { actor, orgId },
      );
      if (fallbackSummary.totalEnvelopes > 0) {
        return {
          ai: 'used',
          items: [],
          summary: {
            answer: formatDeterministicPortfolioAnswer(fallbackSummary, input.question),
            proposedByAi: true,
            citations: [],
          },
        };
      }
    }
    return { ai: reader && answerVaultFn ? 'no_matches' : 'off', items: [], summary: null };
  }

  if (!reader || !answerVaultFn) {
    return { ai: 'off', items, summary: null };
  }

  // Only include org-wide portfolio rollups when the search is unfiltered by status
  // so filtered queries (e.g. status: 'completed') never mix unfiltered totals into Vy's answer.
  const portfolioSummary =
    input.status === undefined
      ? await runtime.query<SignVaultPortfolioSummaryResult>('sign.vault.portfolio_summary', {}, { actor, orgId })
      : null;

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return { ai: 'busy', items, summary: null };
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<{ aiStopped: boolean }>('sign.drafter.ai_source', {}, { actor, orgId });
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const answerVault = answerVaultFn.bind(reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () =>
      answerVault({
        question: input.question,
        portfolioSummary,
        candidates: items.map((item) => ({
          envelopeId: item.envelopeId,
          title: item.title,
          status: item.status,
          pageCount: item.pageCount,
          snippets: item.snippets.map((s) => ({
            pageNumber: s.pageNumber,
            text: s.excerpt,
            kind: s.kind,
            docIndex: s.docIndex ?? null,
            docPageNumber: s.docPageNumber ?? null,
          })),
        })),
      }),
    );

    if (await isAiStopped()) {
      return { ai: 'off', items, summary: null };
    }

    if (aiRes.kind === 'none' || !aiRes.summary) {
      return {
        ai: aiRes.code === 'REFUSED' ? 'failed' : 'empty',
        items,
        summary: null,
      };
    }

    return {
      ai: 'used',
      items,
      summary: aiRes.summary,
    };
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return { ai: 'off', items, summary: null };
    }
    if (error instanceof AiBudgetExhaustedError) {
      return { ai: 'budget', items, summary: null };
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] contract vault Q&A failed', error instanceof Error ? error.name : typeof error);
    return { ai: 'failed', items, summary: null };
  } finally {
    ticket.release();
  }
}

export interface EvaluateEnvelopePlaybookParams {
  ai: SignAi;
  runtime: Pick<Runtime, 'execute' | 'query'>;
  orgId: string;
  actor: UserActor | SystemActor;
  envelopeId: string;
  useAi?: boolean;
  pages?: readonly SignAiPageInput[];
  inspectPages?: (source: SignPlaybookSource) => Promise<readonly SignAiPageInput[]>;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions;
  promptVersion?: string;
  idempotencyKey?: string;
}

export async function evaluateEnvelopePlaybook(
  params: EvaluateEnvelopePlaybookParams,
): Promise<SignPlaybookEvaluateResult> {
  const { ai, runtime, orgId, actor, envelopeId } = params;
  if (actor.type !== 'user' && actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Only workspace members or system workers can run contract playbook checks');
  }

  const source = await runtime.query<SignPlaybookSource>(
    'sign.playbook.source',
    { envelopeId },
    { actor, orgId },
  );

  const safeExisting = async (): Promise<SignEnvelopePlaybookCheckRecord | null> => {
    try {
      const res = await runtime.query<{ check: SignEnvelopePlaybookCheckRecord | null }>(
        'sign.playbook.get',
        { envelopeId },
        { actor, orgId },
      );
      return res.check;
    } catch {
      return null;
    }
  };

  if (source.inspectStatus !== 'passed' || !source.pageCount || source.pageCount < 1) {
    return { ai: 'not_ready', check: await safeExisting() };
  }
  if (source.activeRules.length === 0) {
    return { ai: 'no_rules', check: await safeExisting() };
  }
  if (!params.pages && !params.inspectPages) {
    return { ai: 'no_text', check: await safeExisting() };
  }

  const pageCount = source.pageCount;
  const rawPages = params.pages ?? (params.inspectPages ? await params.inspectPages(source) : []);
  const extractedPages: SignAiExtractedPage[] = rawPages
    .filter((p) => Number.isInteger(p.page) && p.page >= 1 && p.page <= pageCount)
    .map((p) => ({ page: p.page, text: p.text }));

  if (extractedPages.every((p) => p.text.trim().length === 0)) {
    return { ai: 'no_text', check: await safeExisting() };
  }

  const totalExtractedChars = extractedPages.reduce((sum, p) => sum + p.text.length, 0);
  if (totalExtractedChars > SIGN_PLAYBOOK_MAX_TOTAL_CHARS) {
    throw new DomainError(
      'SIGN_PLAYBOOK_TEXT_TOO_LARGE',
      422,
      `Total extracted contract text exceeds maximum of ${SIGN_PLAYBOOK_MAX_TOTAL_CHARS} characters`,
    );
  }

  const execOptions = {
    actor,
    orgId,
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
  };

  const recordDeterministicFallback = async (
    aiOutcome: Exclude<SignPlaybookAiOutcome, 'used'>,
    forceOverwrite: boolean,
  ): Promise<SignPlaybookEvaluateResult> => {
    const existing = await safeExisting();
    if (
      !forceOverwrite &&
      existing &&
      !existing.isStale &&
      (existing.mode === 'ai' || existing.mode === 'manual')
    ) {
      return { ai: aiOutcome, check: existing };
    }
    const saved = await runtime.execute<SignEnvelopePlaybookCheckRecord>(
      'sign.playbook.record_check',
      {
        envelopeId,
        sourceSha256: source.sourceSha256,
        mode: 'deterministic',
        promptVersion: null,
        preserveExistingFresh: !forceOverwrite,
        extractedPages,
      },
      execOptions,
    );
    return { ai: aiOutcome, check: saved };
  };

  const wantAi = params.useAi ?? true;
  if (!wantAi) {
    return recordDeterministicFallback('off', true);
  }
  if (!ai.reader?.checkPlaybook || source.aiStopped) {
    return recordDeterministicFallback('off', false);
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return recordDeterministicFallback('busy', false);
  }

  const promptVersion = params.promptVersion ?? SIGN_PLAYBOOK_CHECK_PROMPT_VERSION;
  const checkPlaybook = ai.reader.checkPlaybook.bind(ai.reader);

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignPlaybookSource>(
      'sign.playbook.source',
      { envelopeId },
      { actor, orgId },
    );
    return latest.aiStopped;
  };

  const runScoped = async <T>(fn: () => Promise<T>): Promise<T> => {
    const baseMeter =
      params.meter === 'runtime'
        ? actor.type === 'user'
          ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
          : systemMeter(runtime as Runtime, params.meterOptions ?? {})
        : params.meter;
    const guardedMeter = guardAiMeter(baseMeter, {
      isStopped: isAiStopped,
      stoppedError: () => new SignAiStoppedError(),
    });
    return withAiScope({ orgId, meter: guardedMeter }, fn);
  };

  try {
    const aiResult = await runScoped(() =>
      checkPlaybook({
        envelopeTitle: source.title,
        pageCount,
        pages: extractedPages,
        rules: source.activeRules.map((r) => ({
          id: r.id,
          title: r.title,
          guidance: r.guidance,
          severity: r.severity,
          matchKeywords: r.matchKeywords,
        })),
      }),
    );

    if (await isAiStopped()) {
      throw new SignAiStoppedError();
    }

    if (aiResult.kind === 'none' || aiResult.findings.length === 0) {
      return recordDeterministicFallback(
        aiResult.code === 'REFUSED' ? 'failed' : 'empty',
        false,
      );
    }

    const saved = await runtime.execute<SignEnvelopePlaybookCheckRecord>(
      'sign.playbook.record_check',
      {
        envelopeId,
        sourceSha256: source.sourceSha256,
        mode: 'ai',
        promptVersion,
        evaluatedRules: source.activeRules.map((r) => ({ ruleId: r.id, revision: r.revision })),
        aiFindings: aiResult.findings,
        extractedPages,
      },
      execOptions,
    );

    return {
      ai: saved.mode === 'ai' ? 'used' : 'failed',
      check: saved,
    };
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return recordDeterministicFallback('off', false);
    }
    if (error instanceof AiBudgetExhaustedError) {
      return recordDeterministicFallback('budget', false);
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (
      error instanceof DomainError &&
      (error.status === 403 || error.status === 404 || error.status === 409 || error.status === 422)
    ) {
      throw error;
    }
    console.error('[sign-ai] playbook check failed', error instanceof Error ? error.name : typeof error);
    return recordDeterministicFallback('failed', false);
  } finally {
    ticket.release();
  }
}

export interface ProposeEnvelopeKycCheckParams {
  ai: SignAi;
  runtime: Pick<Runtime, 'execute' | 'query'>;
  orgId: string;
  actor: UserActor;
  envelopeId: string;
  fieldId: string;
  expectedEntityName?: string | null | undefined;
  expectedTaxCode?: string | null | undefined;
  expectedSignerName?: string | null | undefined;
  attachmentPages?: readonly SignAiPageInput[] | undefined;
  inspectAttachmentPages?: ((source: SignKycSource) => Promise<readonly SignAiPageInput[]>) | undefined;
  store?: BlobStore | undefined;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions | undefined;
  promptVersion?: string | undefined;
}

function kycOutcome(
  ai: Exclude<SignKycAiOutcomeContract, 'used'>,
  existing: SignKycCheckRecordContract | null = null,
): SignKycAnalyzeResult {
  return {
    ai,
    status: ai,
    check: existing,
  };
}

function normalizeKycAttachmentPages(
  pages: readonly SignAiPageInput[] | null | undefined,
): SignAiExtractedPage[] {
  if (!Array.isArray(pages)) return [];
  const out: SignAiExtractedPage[] = [];
  for (const page of pages) {
    if (!page || typeof page !== 'object') continue;
    if (!Number.isInteger(page.page) || page.page < 1) continue;
    if (typeof page.text !== 'string' || page.text.trim().length === 0) continue;
    out.push({ page: page.page, text: page.text });
  }
  return out;
}

function hasValidKycImageMagicBytes(bytes: Uint8Array, mediaType: string): boolean {
  if (mediaType === 'image/jpeg') {
    return bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mediaType === 'image/png') {
    return (
      bytes.byteLength >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  return false;
}

export async function proposeEnvelopeKycCheck(
  params: ProposeEnvelopeKycCheckParams,
): Promise<SignKycAnalyzeResult> {
  const { ai, runtime, orgId, actor, envelopeId, fieldId } = params;
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated workspace members can run KYC attachment checks');
  }

  const source = await runtime.query<SignKycSource>(
    'sign.kyc.source',
    { envelopeId, fieldId },
    { actor, orgId },
  );

  const safeExisting = async (): Promise<SignKycCheckRecordContract | null> => {
    try {
      const list = await runtime.query<SignKycListResultContract>(
        'sign.kyc.list',
        { envelopeId },
        { actor, orgId },
      );
      return list.items.find((i) => i.fieldId === fieldId)?.check ?? null;
    } catch {
      return null;
    }
  };

  if (
    !ai.reader?.checkKycAttachment ||
    source.aiStopped ||
    source.sourceKind === 'hr_contract' ||
    source.sourceKind === 'meeting_minutes'
  ) {
    return kycOutcome('off', await safeExisting());
  }
  if (!source.sha256Verified) {
    return kycOutcome('not_ready', await safeExisting());
  }

  const visionMediaType: 'image/jpeg' | 'image/png' | null =
    source.contentType === 'image/jpeg' || source.contentType === 'image/png' ? source.contentType : null;
  const fallbackStoredPages = normalizeKycAttachmentPages(
    source.storedTextPreview && source.storedTextPreview.trim().length > 0
      ? [{ page: 1, text: source.storedTextPreview }]
      : [],
  );

  const explicitPages = params.attachmentPages !== undefined ? normalizeKycAttachmentPages(params.attachmentPages) : null;
  if (
    source.contentType !== 'application/pdf' &&
    !(visionMediaType !== null && params.store) &&
    (!explicitPages || explicitPages.length === 0) &&
    !params.inspectAttachmentPages &&
    fallbackStoredPages.length === 0
  ) {
    return kycOutcome('no_text', await safeExisting());
  }

  let preResolvedPages: SignAiExtractedPage[];
  if (explicitPages !== null) {
    preResolvedPages = explicitPages;
  } else {
    let inspectedPages: SignAiExtractedPage[] = [];
    if (params.inspectAttachmentPages) {
      try {
        inspectedPages = normalizeKycAttachmentPages(await params.inspectAttachmentPages(source));
      } catch (error: unknown) {
        console.warn('[sign-ai] inspectAttachmentPages fallback triggered', error instanceof Error ? error.name : typeof error);
        inspectedPages = [];
      }
    }
    preResolvedPages = inspectedPages.length > 0 ? inspectedPages : fallbackStoredPages;
  }

  let visionImage: { bytes: Uint8Array; mediaType: 'image/jpeg' | 'image/png' } | undefined;
  if (preResolvedPages.length === 0) {
    if (visionMediaType !== null && params.store && source.sizeBytes > 0 && source.sizeBytes <= SIGN_ATTACHMENT_MAX_BYTES) {
      try {
        const bytes = await readVerified(
          params.store,
          { key: source.storageKey, generation: source.generation, sha256: source.fileSha256 },
          SIGN_ATTACHMENT_MAX_BYTES,
        );
        if (hasValidKycImageMagicBytes(bytes, visionMediaType)) {
          visionImage = { bytes, mediaType: visionMediaType };
        }
      } catch (error: unknown) {
        console.warn('[sign-ai] kyc image read failed', error instanceof Error ? error.name : typeof error);
      }
    }
    if (!visionImage) {
      return kycOutcome('no_text', await safeExisting());
    }
  }

  const rateBudget = ai.kycBudget ?? ai.budget;
  const ticket = rateBudget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return kycOutcome('busy', await safeExisting());
  }

  const promptVersion = params.promptVersion ?? SIGN_AI_PROMPT_VERSION;
  const checkKycAttachment = ai.reader.checkKycAttachment.bind(ai.reader);

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignKycSource>(
      'sign.kyc.source',
      { envelopeId, fieldId },
      { actor, orgId },
    );
    return latest.aiStopped;
  };

  const runScoped = async <T>(fn: () => Promise<T>): Promise<T> => {
    const baseMeter =
      params.meter === 'runtime'
        ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
        : params.meter;
    const guardedMeter = guardAiMeter(baseMeter, {
      isStopped: isAiStopped,
      stoppedError: () => new SignAiStoppedError(),
    });
    return withAiScope({ orgId, meter: guardedMeter }, fn);
  };

  try {
    const maxPage = Math.max(
      source.storedPageCount ?? 0,
      ...preResolvedPages.map((p) => p.page),
      1,
    );
    const extractedPages: SignAiExtractedPage[] = preResolvedPages.filter((p) => p.page <= maxPage);

    if (extractedPages.length === 0 && !visionImage) {
      return kycOutcome('no_text', await safeExisting());
    }

    const expectedEntityName =
      params.expectedEntityName !== undefined
        ? params.expectedEntityName
        : source.effectiveExpectedEntityName;
    const expectedTaxCode =
      params.expectedTaxCode !== undefined
        ? params.expectedTaxCode
        : source.effectiveExpectedTaxCode;
    const expectedSignerName = params.expectedSignerName?.trim() ? params.expectedSignerName.trim() : source.signerName;

    const kycResult = await runScoped(() =>
      checkKycAttachment({
        envelopeTitle: source.envelopeTitle,
        fieldLabel: source.fieldLabel,
        signerName: expectedSignerName,
        signerRoleLabel: source.signerRoleLabel,
        expectedEntityName: expectedEntityName ?? null,
        expectedTaxCode: expectedTaxCode ?? null,
        pageCount: maxPage,
        pages: extractedPages,
        ...(visionImage ? { image: visionImage } : {}),
      }),
    );

    if (await isAiStopped()) {
      throw new SignAiStoppedError();
    }

    if (kycResult.kind === 'none' || !kycResult.proposal) {
      return kycOutcome(kycResult.code === 'REFUSED' ? 'failed' : 'empty', await safeExisting());
    }

    const saved = await runtime.execute<SignKycCheckRecordContract>(
      'sign.kyc.propose_ai',
      {
        envelopeId,
        fieldId,
        promptVersion,
        ...(params.expectedEntityName !== undefined ? { expectedEntityName: params.expectedEntityName } : {}),
        ...(params.expectedTaxCode !== undefined ? { expectedTaxCode: params.expectedTaxCode } : {}),
        ...(params.expectedSignerName !== undefined ? { expectedSignerName: params.expectedSignerName } : {}),
        extractedPages,
        proposal: kycResult.proposal,
      },
      { actor, orgId },
    );

    return {
      ai: 'used',
      status: saved.status,
      check: saved,
    };
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError || (error instanceof DomainError && error.code === 'SIGN_AI_DISABLED')) {
      return kycOutcome('off', await safeExisting());
    }
    if (error instanceof AiBudgetExhaustedError) {
      return kycOutcome('budget', await safeExisting());
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] kyc check failed', error instanceof Error ? error.name : typeof error);
    return kycOutcome('failed', await safeExisting());
  } finally {
    ticket.release();
  }
}

export interface AnalyzeSignPacketConsistencyParams {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: UserActor | SystemActor;
  envelopeId: string;
  documents?: SignPacketConsistencyCheckInput['documents'];
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions;
}

export async function analyzeSignPacketConsistency(
  params: AnalyzeSignPacketConsistencyParams,
): Promise<SignPacketConsistencyCheckResult> {
  const { ai, runtime, orgId, actor, envelopeId } = params;
  if (actor.type !== 'user' && actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Only workspace members or system workers can check packet consistency');
  }

  const source = await runtime.query<SignPacketConsistencySource>(
    'sign.packet.consistency_source',
    { envelopeId },
    { actor, orgId },
  );

  // Deterministic check runs unconditionally regardless of AI toggle, budget, or inspect state:
  // in a multi-doc packet with signing/approval parties, flag any annex (docIndex >= 2) missing signature/initial fields.
  const hasSigningParty = source.signers.some((s) => s.signerRole === 'signer' || s.signerRole === 'approver');
  const signatureBearingDocIds = new Set<string>();
  const doc1 = source.documents[0];
  for (const field of source.fields) {
    if (field.fieldType !== 'signature' && field.fieldType !== 'initials' && field.fieldType !== 'stamp') continue;
    const targetDocId = field.documentId ?? doc1?.id ?? '__doc1__';
    signatureBearingDocIds.add(targetDocId);
  }

  const deterministicFindings: SignPacketConsistencyFinding[] = [];
  const missingDocIds = new Set<string>();
  if (hasSigningParty && source.documents.length >= 2) {
    for (const doc of source.documents) {
      if (doc.docIndex < 2) continue;
      const key = doc.id ?? '__doc1__';
      if (!signatureBearingDocIds.has(key)) {
        if (doc.id) missingDocIds.add(doc.id);
        deterministicFindings.push({
          kind: 'missing_signature_field',
          severity: 'warn',
          title: `Tài liệu #${doc.docIndex} chưa có ô chữ ký`,
          explanation: `Tài liệu "${doc.title}" chưa có ô chữ ký hoặc chữ ký nháy nào. Nếu các bên cần ký trực tiếp lên phụ lục này, hãy thêm ô ký trước khi gửi.`,
          documentId: doc.id,
          documentTitle: doc.title,
          pageNumber: doc.pageCount && doc.pageCount >= 1 ? 1 : null,
          quoteExcerpt: null,
          source: 'deterministic',
          tainted: false,
        });
      }
    }
  }

  const outcome = (
    aiState: SignPacketConsistencyCheckResult['ai'],
    findings: SignPacketConsistencyFinding[] = deterministicFindings,
    summaryText: string | null = null,
  ): SignPacketConsistencyCheckResult => ({
    envelopeId: source.envelopeId,
    ai: aiState,
    findings,
    summaryText,
  });

  if (!ai.reader?.checkPacketConsistency || source.aiStopped) {
    return outcome('off');
  }
  if (
    source.inspectStatus !== 'passed' ||
    source.documents.some((doc) => doc.inspectStatus !== 'passed' || !doc.pageCount || doc.pageCount < 1)
  ) {
    return outcome('not_ready');
  }

  const providedDocs = params.documents ?? [];
  const aiDocInputs: SignPacketConsistencyDocumentInput[] = [];
  let totalNonEmptyPages = 0;

  for (const doc of source.documents) {
    const pageCount = doc.pageCount!;
    const matchedInput =
      providedDocs.find((entry) => {
        if (entry.documentId && doc.id) return entry.documentId === doc.id;
        if (!entry.documentId && doc.docIndex === 1) return true;
        return false;
      }) ?? (source.documents.length === 1 ? providedDocs[0] : undefined);

    const boundedPages: SignAiPageInput[] = (matchedInput?.pages ?? [])
      .filter((p) => Number.isInteger(p.page) && p.page >= 1 && p.page <= pageCount && p.text.trim().length > 0)
      .map((p) => ({ page: p.page, text: p.text }));

    totalNonEmptyPages += boundedPages.length;
    const key = doc.id ?? '__doc1__';
    aiDocInputs.push({
      documentId: doc.id,
      docIndex: doc.docIndex,
      title: doc.title,
      pageCount,
      pages: boundedPages,
      missingSignatureField: hasSigningParty && !signatureBearingDocIds.has(key),
    });
  }

  if (totalNonEmptyPages === 0) {
    return outcome('no_text');
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return outcome('busy');
  }

  const checkPacketConsistency = ai.reader.checkPacketConsistency.bind(ai.reader);
  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignPacketConsistencySource>(
      'sign.packet.consistency_source',
      { envelopeId },
      { actor, orgId },
    );
    return latest.aiStopped;
  };

  const runScoped = async <T>(fn: () => Promise<T>): Promise<T> => {
    const baseMeter =
      params.meter === 'runtime'
        ? actor.type === 'user'
          ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
          : systemMeter(runtime as Runtime, params.meterOptions ?? {})
        : params.meter;
    const guardedMeter = guardAiMeter(baseMeter, {
      isStopped: isAiStopped,
      stoppedError: () => new SignAiStoppedError(),
    });
    return withAiScope({ orgId, meter: guardedMeter }, fn);
  };

  try {
    const aiResult = await runScoped(() =>
      checkPacketConsistency({
        envelopeTitle: source.title,
        documents: aiDocInputs,
      }),
    );

    if (await isAiStopped()) {
      return outcome('off');
    }
    if (aiResult.code === 'REFUSED') {
      return outcome('failed');
    }
    if (aiResult.code === 'NO_TEXT') {
      return outcome('no_text');
    }

    const dedupedAiFindings = aiResult.findings.filter(
      (f) => !(f.kind === 'missing_signature_field' && f.documentId && missingDocIds.has(f.documentId)),
    );
    return outcome('used', [...deterministicFindings, ...dedupedAiFindings], aiResult.summaryText);
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError || (error instanceof DomainError && error.code === 'SIGN_AI_DISABLED')) {
      return outcome('off');
    }
    if (error instanceof AiBudgetExhaustedError) {
      return outcome('budget');
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] packet consistency failed', error instanceof Error ? error.name : typeof error);
    return outcome('failed');
  } finally {
    ticket.release();
  }
}

export interface PrefillSignTemplateVariablesParams {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'> & Partial<Pick<Runtime, 'installed' | 'appOn'>>;
  orgId: string;
  actor: UserActor;
  input: SignTemplatePrefillInput;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions;
}

const CRM_DECIMAL_PERCENT_RE = /^\d{1,3}(?:\.\d{1,4})?$/;
const CRM_DECIMAL_QTY_RE = /^\d{1,12}(?:\.\d{1,4})?$/;
const CRM_DECIMAL_PRICE_RE = /^\d{1,16}(?:\.\d{1,4})?$/;

function mapCrmLinesToSignQuoteItems(lines: readonly QuoteLine[]): SignQuoteTableRowInput[] {
  const out: SignQuoteTableRowInput[] = [];
  for (const line of lines) {
    if (out.length >= SIGN_QUOTE_TABLE_MAX_ROWS) break;
    if (line.kind !== 'item') continue;
    const desc = line.description.trim().slice(0, 300);
    const qty = line.quantity?.trim() ?? '';
    const unitPrice = line.unitPrice?.trim() ?? '';
    if (!desc || !CRM_DECIMAL_QTY_RE.test(qty) || !CRM_DECIMAL_PRICE_RE.test(unitPrice)) {
      continue;
    }
    if (new Decimal(qty).lte(0)) continue;
    const rawDiscount = line.discountPercent?.trim() ?? '0';
    const discountPercent = CRM_DECIMAL_PERCENT_RE.test(rawDiscount) ? rawDiscount : '0';
    const rawVat = (line.vatRate ?? '0').trim().replace(/%$/, '');
    const vatRate = CRM_DECIMAL_PERCENT_RE.test(rawVat) ? rawVat : '0';
    const unit = line.unit?.trim().slice(0, 40);
    out.push({
      description: desc,
      ...(unit ? { unit } : {}),
      quantity: qty,
      unitPrice,
      discountPercent,
      vatRate,
    });
  }
  return out;
}

export async function prefillSignTemplateVariables(
  params: PrefillSignTemplateVariablesParams,
): Promise<SignTemplatePrefillResult> {
  const { ai, runtime, orgId, actor, input } = params;
  // Check SIGN_WRITERS authorization via sign.drafter.ai_source BEFORE reading the template so viewers
  // always receive 403 and cannot probe whether a template has no_vars vs active merge variables.
  const aiSource = await runtime.query<{ aiStopped: boolean }>('sign.drafter.ai_source', {}, { actor, orgId });

  type TemplateDetail = z.infer<typeof zSignTemplateDetail>;
  const detail = await runtime.query<TemplateDetail>(
    'sign.template.get',
    { templateId: input.templateId },
    { actor, orgId },
  );
  const mergeVariables = detail.template.mergeVariables ?? [];
  if (mergeVariables.length === 0) {
    return {
      status: 'no_vars',
      values: {},
      proposedByAi: false,
      summary: null,
      warning: null,
      costDisplay: null,
    };
  }

  let crmContact: SignTemplatePrefillContactContext | null = null;
  let crmQuote: SignTemplatePrefillQuoteContext | null = null;
  let crmSalesOrder: SignTemplatePrefillSalesOrderContext | null = null;
  let crmSourceLines: readonly QuoteLine[] = [];
  let crmSourceCurrency: string | undefined;
  let crmSourceHasPromoDiscount = false;

  const hasCrmSelection = Boolean(input.crmContactId || input.crmQuoteId || input.crmSalesOrderId);
  const crmAvailable =
    hasCrmSelection &&
    (runtime.installed ? runtime.installed('crm') : true) &&
    (runtime.appOn ? await runtime.appOn(orgId, 'crm') : true);

  if (crmAvailable) {
    if (input.crmContactId) {
      const contact = await runtime.query<Contact | null>(
        'crm.contact.get',
        { partyId: input.crmContactId },
        { actor, orgId },
      );
      if (contact) {
        crmContact = {
          id: contact.id,
          kind: contact.kind,
          name: contact.name,
          companyName: contact.company?.name ?? null,
          taxCode: contact.taxCode,
          address: contact.address,
          email: contact.email,
          phone: contact.phone,
        };
      }
    }
    if (input.crmQuoteId) {
      const quote = await runtime.query<Quote>(
        'crm.quote.get',
        { quoteId: input.crmQuoteId },
        { actor, orgId },
      );
      // The document made from these lines is a standalone envelope, so a draft discounted above the org's threshold is held here (#11936); an owner or an admin sends any discount.
      if (quote.discountApproval && quote.discountApproval.state !== 'approved') {
        const { role } = await runtime.query<{ role: string }>('kernel.org.get', {}, { actor, orgId });
        if (role !== 'owner' && role !== 'admin') {
          throw new DomainError('QUOTE_DISCOUNT_APPROVAL_REQUIRED', 403, 'Giảm giá của báo giá vượt ngưỡng; cần chủ sở hữu hoặc quản trị viên duyệt trước khi gửi');
        }
      }
      const quotePromo = quote.promoDiscountAmount ? money(quote.promoDiscountAmount) : money('0');
      const netQuoteSubtotal = quotePromo.gt(0)
        ? Decimal.max(money('0'), money(quote.subtotal).minus(quotePromo)).toFixed()
        : quote.subtotal;
      crmQuote = {
        id: quote.id,
        number: quote.number,
        validUntil: quote.validUntil,
        dealTitle: quote.dealTitle,
        buyerName: quote.buyer?.name ?? quote.partyName,
        buyerTaxCode: quote.buyer?.taxCode ?? null,
        buyerAddress: quote.buyer?.address ?? null,
        buyerEmail: quote.buyer?.email ?? null,
        currency: quote.currency,
        subtotal: netQuoteSubtotal,
        vatAmount: quote.vatAmount,
        total: quote.total,
        lines: quote.lines.map((l) => ({
          description: l.description,
          quantity: l.quantity,
          unit: l.unit ?? null,
          amount: l.amount,
        })),
      };
      crmSourceLines = quote.lines;
      crmSourceCurrency = quote.currency;
      if (quotePromo.gt(0)) crmSourceHasPromoDiscount = true;
    }
    if (input.crmSalesOrderId) {
      const order = await runtime.query<SalesOrder>(
        'crm.sales_order.get',
        { orderId: input.crmSalesOrderId },
        { actor, orgId },
      );
      const orderPromo = order.promoDiscountAmount ? money(order.promoDiscountAmount) : money('0');
      const netOrderSubtotal = orderPromo.gt(0)
        ? Decimal.max(money('0'), money(order.subtotal).minus(orderPromo)).toFixed()
        : order.subtotal;
      crmSalesOrder = {
        id: order.id,
        number: order.number,
        orderDate: order.orderDate,
        dealTitle: order.dealTitle ?? order.buyer.name,
        buyerName: order.buyer.name,
        buyerTaxCode: order.buyer.taxCode,
        buyerAddress: order.buyer.address,
        buyerEmail: order.buyer.email,
        currency: order.currency,
        subtotal: netOrderSubtotal,
        vatAmount: order.vatAmount,
        total: order.total,
        lines: order.lines.map((l) => ({
          description: l.description,
          quantity: l.quantity,
          unit: l.unit ?? null,
          amount: l.amount,
        })),
      };
      crmSourceLines = order.lines;
      crmSourceCurrency = order.currency;
      if (orderPromo.gt(0)) crmSourceHasPromoDiscount = true;
    }
    if (crmSourceHasPromoDiscount) {
      crmSourceLines = [];
    }
  }

  const promoWarning = crmSourceHasPromoDiscount
    ? 'Báo giá hoặc đơn hàng có áp dụng mã ưu đãi; hệ thống giữ nguyên tổng tiền sau giảm và không tự chèn bảng hạng mục chưa khấu trừ để bạn đối chiếu trước khi ký.'
    : null;
  const mergeWarning = (base: string | null): string | null =>
    promoWarning && base ? `${promoWarning} ${base}` : (promoWarning ?? base);

  const quoteItems = mapCrmLinesToSignQuoteItems(crmSourceLines);
  const computedQuote =
    quoteItems.length > 0 ? computeSignQuoteTable({ rows: quoteItems, currency: crmSourceCurrency ?? 'VND' }) : null;
  const quoteTotals: SignQuoteTableTotals | undefined = computedQuote?.totals;
  const quoteExtras: Pick<SignTemplatePrefillResult, 'quoteItems' | 'quoteTotals'> =
    computedQuote && quoteTotals ? { quoteItems, quoteTotals } : {};

  const deterministicValues = deterministicPrefillTemplateVariables({
    mergeVariables,
    crmContact,
    crmQuote,
    crmSalesOrder,
  });
  if (computedQuote) {
    const mergeVarSet = new Set(mergeVariables);
    for (const [k, v] of Object.entries(computedQuote.summaryVariables)) {
      if (mergeVarSet.has(k)) {
        deterministicValues[k] = v;
      }
    }
  }

  if (!ai.reader?.prefillTemplateVariables || aiSource.aiStopped) {
    return {
      status: 'off',
      values: deterministicValues,
      ...quoteExtras,
      proposedByAi: false,
      summary: null,
      warning: mergeWarning(null),
      costDisplay: null,
    };
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return {
      status: 'busy',
      values: deterministicValues,
      ...quoteExtras,
      proposedByAi: false,
      summary: null,
      warning: mergeWarning(null),
      costDisplay: null,
    };
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<{ aiStopped: boolean }>('sign.drafter.ai_source', {}, { actor, orgId });
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const prefill = ai.reader.prefillTemplateVariables.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () =>
      prefill({
        templateTitle: detail.template.title,
        mergeVariables,
        crmContact,
        crmQuote,
        crmSalesOrder,
        ...(input.notes ? { notes: input.notes } : {}),
        ...(input.language ? { language: input.language } : {}),
      }),
    );

    if (await isAiStopped()) {
      return {
        status: 'off',
        values: deterministicValues,
        ...quoteExtras,
        proposedByAi: false,
        summary: null,
        warning: mergeWarning(null),
        costDisplay: null,
      };
    }

    if (aiRes.kind === 'none') {
      return {
        status: aiRes.code === 'REFUSED' ? 'failed' : 'used',
        values: deterministicValues,
        ...quoteExtras,
        proposedByAi: false,
        summary: null,
        warning: mergeWarning(
          aiRes.code === 'REFUSED'
            ? 'Vy đã bỏ qua đề xuất chưa đủ căn cứ; các trường CRM chuẩn xác vẫn được điền sẵn.'
            : null,
        ),
        costDisplay: null,
      };
    }

    // Keep exact deterministic CRM values authoritative where mapped; allow Vy to propose remaining variables.
    const mergedValues = {
      ...aiRes.values,
      ...deterministicValues,
    };
    const usedAiForAnyKey = Object.keys(aiRes.values).some((k) => !Object.hasOwn(deterministicValues, k));
    return {
      status: 'used',
      values: mergedValues,
      ...quoteExtras,
      proposedByAi: usedAiForAnyKey,
      summary: aiRes.summary,
      warning: mergeWarning(
        aiRes.droppedCount > 0 ? 'Một số giá trị Vy đề xuất chưa đủ căn cứ đã được lọc bỏ.' : null,
      ),
      costDisplay: null,
    };
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError || (error instanceof DomainError && error.code === 'SIGN_AI_DISABLED')) {
      return {
        status: 'off',
        values: deterministicValues,
        ...quoteExtras,
        proposedByAi: false,
        summary: null,
        warning: mergeWarning(null),
        costDisplay: null,
      };
    }
    if (error instanceof AiBudgetExhaustedError) {
      return {
        status: 'budget',
        values: deterministicValues,
        ...quoteExtras,
        proposedByAi: false,
        summary: null,
        warning: mergeWarning(null),
        costDisplay: null,
      };
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] template prefill failed', error instanceof Error ? error.name : typeof error);
    return {
      status: 'failed',
      values: deterministicValues,
      ...quoteExtras,
      proposedByAi: false,
      summary: null,
      warning: mergeWarning(null),
      costDisplay: null,
    };
  } finally {
    ticket.release();
  }
}

export interface ProposeSignFollowupDraftParams {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: UserActor;
  input: SignFollowupDraftAiInput;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions | undefined;
}

export async function proposeSignFollowupDraft(
  params: ProposeSignFollowupDraftParams,
): Promise<SignFollowupDraftAiResult> {
  const { ai, runtime, orgId, actor, input } = params;
  const source = await runtime.query<SignFollowupAiSourceResult>(
    'sign.drafter.followup_source',
    { parentEnvelopeId: input.parentEnvelopeId },
    { actor, orgId },
  );

  const addendumRequest = {
    relationshipKind: input.relationshipKind,
    parentTitle: source.parentTitle,
    parentCertificateCode: source.parentCertificateCode,
    parentCompletedAt: source.parentCompletedAt,
    counterpartyName: source.counterpartyName,
    effectiveDate: input.effectiveDate ?? source.effectiveDate,
    expiryDate: source.expiryDate,
    newExpiryDate: input.newExpiryDate ?? null,
    contractValue: source.contractValue,
    currency: source.currency,
    proposedContractValue: input.contractValue ?? source.contractValue,
    proposedCurrency: input.currency ?? source.currency,
    parties: source.parties.map((p) => ({ name: p.name, roleLabel: p.roleLabel })),
    instructions: input.instructions ?? null,
  };
  const deterministicSummary = buildDeterministicSignAddendumChangeSummary(addendumRequest);

  if (!ai.reader?.proposeAddendumDraft || source.aiStopped) {
    return {
      ai: 'off',
      suggestedTitle: null,
      suggestedEffectiveDate: null,
      suggestedExpiryDate: null,
      clauses: [],
      changeSummary: deterministicSummary,
    };
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return {
      ai: 'busy',
      suggestedTitle: null,
      suggestedEffectiveDate: null,
      suggestedExpiryDate: null,
      clauses: [],
      changeSummary: deterministicSummary,
    };
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<{ aiStopped: boolean }>('sign.drafter.ai_source', {}, { actor, orgId });
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const propose = ai.reader.proposeAddendumDraft.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () => propose(addendumRequest));

    if (await isAiStopped()) {
      return {
        ai: 'off',
        suggestedTitle: null,
        suggestedEffectiveDate: null,
        suggestedExpiryDate: null,
        clauses: [],
        changeSummary: deterministicSummary,
      };
    }

    if (aiRes.kind === 'none') {
      return {
        ai: aiRes.code === 'REFUSED' ? 'failed' : 'used',
        suggestedTitle: null,
        suggestedEffectiveDate: null,
        suggestedExpiryDate: null,
        clauses: [],
        changeSummary: deterministicSummary,
      };
    }

    return {
      ai: 'used',
      suggestedTitle: aiRes.suggestedTitle,
      suggestedEffectiveDate: aiRes.suggestedEffectiveDate,
      suggestedExpiryDate: aiRes.suggestedExpiryDate,
      clauses: aiRes.clauses,
      changeSummary: aiRes.changeSummary.length > 0 ? aiRes.changeSummary : deterministicSummary,
    };
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return {
        ai: 'off',
        suggestedTitle: null,
        suggestedEffectiveDate: null,
        suggestedExpiryDate: null,
        clauses: [],
        changeSummary: deterministicSummary,
      };
    }
    if (error instanceof AiBudgetExhaustedError) {
      return {
        ai: 'budget',
        suggestedTitle: null,
        suggestedEffectiveDate: null,
        suggestedExpiryDate: null,
        clauses: [],
        changeSummary: deterministicSummary,
      };
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] followup addendum draft failed', error instanceof Error ? error.name : typeof error);
    return {
      ai: 'failed',
      suggestedTitle: null,
      suggestedEffectiveDate: null,
      suggestedExpiryDate: null,
      clauses: [],
      changeSummary: deterministicSummary,
    };
  } finally {
    ticket.release();
  }
}

function candidateFieldKeyForLogic(
  label: string | null,
  fieldType: string,
  index: number,
  usedKeys: Set<string>,
): string {
  const ascii = (label ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd')
    .replace(/\u0110/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  let base = ascii && /^[a-z]/.test(ascii) ? ascii.slice(0, 48) : `${fieldType}_${index + 1}`;
  if (!/^[a-z]/.test(base)) base = `f_${base}`.slice(0, 48);
  let candidate = base;
  let suffix = 2;
  while (usedKeys.has(candidate) || isReservedSignFieldKey(candidate)) {
    candidate = `${base.slice(0, 56)}_${suffix}`;
    suffix += 1;
  }
  usedKeys.add(candidate);
  return candidate;
}

export interface SuggestEnvelopeLogicParams {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: UserActor;
  envelopeId: string;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions | undefined;
}

export async function suggestEnvelopeFieldLogic(
  params: SuggestEnvelopeLogicParams,
): Promise<SignAiSuggestLogicResult> {
  const { ai, runtime, orgId, actor, envelopeId } = params;
  const source = await runtime.query<SignLogicSuggestSource>(
    'sign.ai.logic_source',
    { envelopeId },
    { actor, orgId },
  );

  if (!ai.reader?.suggestFieldLogic || source.aiStopped) {
    return { ai: 'off', suggestions: [] };
  }
  if (source.status !== 'draft') {
    return { ai: 'not_draft', suggestions: [] };
  }
  if (source.fields.length < 2) {
    return { ai: 'used', suggestions: [] };
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return { ai: 'busy', suggestions: [] };
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignLogicSuggestSource>(
      'sign.ai.logic_source',
      { envelopeId },
      { actor, orgId },
    );
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const usedKeys = new Set<string>();
    const originallyUnkeyedIds = new Set<string>();
    for (const f of source.fields) {
      if (f.fieldKey && zSignFieldKey.safeParse(f.fieldKey).success) {
        usedKeys.add(f.fieldKey);
      } else {
        originallyUnkeyedIds.add(f.id);
      }
    }
    const assignedKeyByFieldId = new Map<string, string>();
    const fieldIdByAssignedKey = new Map<string, string>();
    const fieldById = new Map(source.fields.map((f) => [f.id, f]));
    const requestFields = source.fields.map((f, idx) => {
      const resolvedKey =
        f.fieldKey && zSignFieldKey.safeParse(f.fieldKey).success
          ? f.fieldKey
          : candidateFieldKeyForLogic(f.label, f.fieldType, idx, usedKeys);
      assignedKeyByFieldId.set(f.id, resolvedKey);
      fieldIdByAssignedKey.set(resolvedKey, f.id);
      return {
        fieldId: f.id,
        fieldKey: resolvedKey,
        fieldType: f.fieldType,
        label: f.label,
        signerOrder: f.signerOrder,
      };
    });

    const suggest = ai.reader.suggestFieldLogic.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () =>
      suggest({
        envelopeTitle: source.title,
        routingMode: source.routingMode,
        fields: requestFields,
      }),
    );

    if (await isAiStopped()) {
      return { ai: 'off', suggestions: [] };
    }

    if (aiRes.kind === 'none') {
      return { ai: 'used', suggestions: [] };
    }

    const workingGraph = source.fields.map((f) => ({
      id: f.id,
      fieldKey: assignedKeyByFieldId.get(f.id) ?? f.fieldKey,
      fieldType: f.fieldType,
      ownerId: f.signerId,
      routingOrder: f.signerOrder,
      condition: f.condition,
      formula: f.formula,
    }));
    const workingIdxById = new Map(workingGraph.map((item, idx) => [item.id, idx]));

    const suggestions: SignAiLogicSuggestion[] = [];
    const seenFieldIds = new Set<string>();
    const touchedUnkeyedIds = new Set<string>();

    for (const rawItem of aiRes.suggestions) {
      const targetField = fieldById.get(rawItem.fieldId);
      const targetIdx = workingIdxById.get(rawItem.fieldId);
      if (!targetField || targetIdx === undefined || seenFieldIds.has(rawItem.fieldId)) {
        continue;
      }

      const expectedKey = assignedKeyByFieldId.get(targetField.id);
      if (!expectedKey) continue;

      let validatedCondition: SignFieldCondition | null = null;
      if (rawItem.condition) {
        if (SIGN_UNCONDITIONAL_FIELD_TYPES.has(targetField.fieldType)) {
          continue;
        }
        const parsedCond = zSignFieldCondition.safeParse({
          mode: rawItem.condition.mode,
          rules: rawItem.condition.rules.map((r) => ({
            fieldKey: r.fieldKey,
            op: r.op,
            ...(r.value !== null && r.value !== undefined ? { value: r.value } : {}),
          })),
        });
        if (!parsedCond.success) continue;
        validatedCondition = parsedCond.data;
      }

      let validatedFormula: SignFieldFormula | null = null;
      if (rawItem.formula) {
        if (targetField.fieldType !== 'formula') {
          continue;
        }
        const parsedFormula = zSignFieldFormula.safeParse({
          expression: rawItem.formula.expression,
          decimals: rawItem.formula.decimals,
          ...(rawItem.formula.currency ? { currency: rawItem.formula.currency } : {}),
        });
        if (!parsedFormula.success) continue;
        const astCheck = parseSignFormulaAst(parsedFormula.data.expression);
        if (!astCheck.ok) continue;
        validatedFormula = parsedFormula.data;
      }

      if (!validatedCondition && !validatedFormula) {
        continue;
      }

      const snapshot = workingGraph[targetIdx]!;
      const nextNode = {
        ...snapshot,
        condition: validatedCondition ?? snapshot.condition,
        formula: validatedFormula ?? snapshot.formula,
      };
      workingGraph[targetIdx] = nextNode;

      const graphCheck = validateSignFieldLogicGraph(workingGraph, { routingMode: source.routingMode });
      if (!graphCheck.ok) {
        workingGraph[targetIdx] = snapshot;
        continue;
      }

      seenFieldIds.add(targetField.id);
      if (originallyUnkeyedIds.has(targetField.id)) {
        touchedUnkeyedIds.add(targetField.id);
      }
      for (const refKey of extractSignConditionReferences(validatedCondition)) {
        const depId = fieldIdByAssignedKey.get(refKey);
        if (depId && originallyUnkeyedIds.has(depId)) {
          touchedUnkeyedIds.add(depId);
        }
      }
      if (validatedFormula) {
        for (const refKey of extractSignFormulaReferences(validatedFormula.expression)) {
          const depId = fieldIdByAssignedKey.get(refKey);
          if (depId && originallyUnkeyedIds.has(depId)) {
            touchedUnkeyedIds.add(depId);
          }
        }
      }

      suggestions.push({
        fieldId: targetField.id,
        fieldKey: expectedKey,
        reason: rawItem.reason.trim().slice(0, 400) || 'De xuat logic tu dong',
        ...(validatedCondition ? { condition: validatedCondition } : { condition: null }),
        ...(validatedFormula ? { formula: validatedFormula } : { formula: null }),
        proposedByAi: true,
      });
    }

    const fieldKeyPatches: SignAiFieldKeyPatch[] = [];
    for (const fid of touchedUnkeyedIds) {
      const assigned = assignedKeyByFieldId.get(fid);
      if (assigned) {
        fieldKeyPatches.push({ fieldId: fid, fieldKey: assigned });
      }
    }

    return {
      ai: 'used',
      suggestions,
      ...(fieldKeyPatches.length > 0 ? { fieldKeyPatches } : {}),
    };
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return { ai: 'off', suggestions: [] };
    }
    if (error instanceof AiBudgetExhaustedError) {
      return { ai: 'budget', suggestions: [] };
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] logic suggest failed', error instanceof Error ? error.name : typeof error);
    return { ai: 'failed', suggestions: [] };
  } finally {
    ticket.release();
  }
}

export interface DraftEnvelopePostSealParams {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: UserActor;
  envelopeId: string;
  language?: 'vi' | 'en' | undefined;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions | undefined;
}

export async function draftEnvelopePostSealSummary(
  params: DraftEnvelopePostSealParams,
): Promise<SignPostSealDraftResult> {
  const { ai, runtime, orgId, actor, envelopeId, language } = params;
  const source = await runtime.query<SignPostSealSource>(
    'sign.ai.post_seal_source',
    { envelopeId },
    { actor, orgId },
  );

  const request = {
    language,
    envelopeTitle: source.title,
    certificateCode: source.certificateCode,
    completedAt: source.completedAt,
    sourceKind: source.sourceKind,
    counterpartyName: source.counterpartyName,
    contractValue: source.contractValue,
    currency: source.currency,
    depositAmount: source.depositAmount,
    depositMemoToken: source.depositMemoToken,
    depositDueDays: source.depositDueDays,
    effectiveDate: source.effectiveDate,
    expiryDate: source.expiryDate,
    obligations: source.obligations,
    pricingTable: source.pricingTable,
    parties: source.parties,
    pages: source.pages,
  };
  const fallback = buildDeterministicPostSealDraft(request);

  if (source.status !== 'completed' || source.sealStatus !== 'sealed') {
    return { ai: 'not_ready', ...fallback, proposedByAi: false };
  }
  if (!ai.reader?.draftPostSealSummary || source.aiStopped) {
    return { ai: 'off', ...fallback, proposedByAi: false };
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return { ai: 'busy', ...fallback, proposedByAi: false };
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignPostSealSource>(
      'sign.ai.post_seal_source',
      { envelopeId },
      { actor, orgId },
    );
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const draftPostSeal = ai.reader.draftPostSealSummary.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () => draftPostSeal(request));

    if (await isAiStopped()) {
      return { ai: 'off', ...fallback, proposedByAi: false };
    }
    if (aiRes.kind === 'none') {
      return {
        ai: aiRes.code === 'REFUSED' ? 'failed' : 'used',
        ...fallback,
        proposedByAi: false,
      };
    }

    const resolvedDirection = aiRes.contractDirection ?? fallback.contractDirection;
    const resolvedRationale =
      aiRes.directionRationale ??
      (resolvedDirection === fallback.contractDirection ? fallback.directionRationale : null);

    return {
      ai: 'used',
      invoiceDescription: aiRes.invoiceDescription ?? fallback.invoiceDescription,
      summaryNote: aiRes.summaryNote ?? fallback.summaryNote,
      paymentMemo: aiRes.paymentMemo ?? fallback.paymentMemo,
      suggestedDueDate: aiRes.suggestedDueDate ?? fallback.suggestedDueDate,
      projectKickoff: aiRes.projectKickoff ?? fallback.projectKickoff,
      contractDirection: resolvedDirection,
      directionRationale: resolvedRationale,
      directionQuoteExcerpt: aiRes.directionQuoteExcerpt ?? fallback.directionQuoteExcerpt,
      directionPageNumber: aiRes.directionPageNumber ?? fallback.directionPageNumber,
      proposedByAi: true,
    };
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return { ai: 'off', ...fallback, proposedByAi: false };
    }
    if (error instanceof AiBudgetExhaustedError) {
      return { ai: 'budget', ...fallback, proposedByAi: false };
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] post-seal draft failed', error instanceof Error ? error.name : typeof error);
    return { ai: 'failed', ...fallback, proposedByAi: false };
  } finally {
    ticket.release();
  }
}

export interface AnalyzeSignAuditReadinessParams {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: UserActor;
  input: SignAuditReadinessAiInput;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions;
}

export async function analyzeSignAuditReadiness(
  params: AnalyzeSignAuditReadinessParams,
): Promise<SignAuditReadinessAiResult> {
  const { ai, runtime, orgId, actor, input } = params;
  const aiSource = await runtime.query<{ aiStopped: boolean }>('sign.drafter.ai_source', {}, { actor, orgId });

  const { language, ...filters } = input;
  const readiness = await runtime.query<SignDossierReadinessResult>(
    'sign.dossier.readiness',
    filters,
    { actor, orgId },
  );

  const aiCandidates = filterAuditReadinessCandidatesForAi(readiness.items);
  if (aiCandidates.length === 0) {
    return { ai: 'empty', readiness, summaryText: null, findings: [] };
  }
  if (!ai.reader?.summarizeAuditReadiness || aiSource.aiStopped) {
    return { ai: 'off', readiness, summaryText: null, findings: [] };
  }

  let aiReadyCount = 0;
  let aiIncompleteCount = 0;
  let aiAttentionCount = 0;
  for (const item of aiCandidates) {
    if (item.readinessStatus === 'ready') aiReadyCount += 1;
    else if (item.readinessStatus === 'attention') aiAttentionCount += 1;
    else aiIncompleteCount += 1;
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return { ai: 'busy', readiness, summaryText: null, findings: [] };
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<{ aiStopped: boolean }>('sign.drafter.ai_source', {}, { actor, orgId });
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const summarize = ai.reader.summarizeAuditReadiness.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () =>
      summarize({
        language: language ?? 'vi',
        totalMatched: filters.includeConfidential ? aiCandidates.length : readiness.totalMatched,
        readyCount: aiReadyCount,
        incompleteCount: aiIncompleteCount,
        attentionCount: aiAttentionCount,
        candidates: aiCandidates.map((item) => {
          const matrix = item.taxAuditMatrix;
          return {
            envelopeId: item.envelopeId,
            title: item.title,
            status: item.status,
            sealStatus: item.sealStatus,
            certificateCode: item.certificateCode,
            counterpartyName: item.counterpartyName,
            taxCode: item.taxCode,
            contractValue: item.contractValue,
            formulaTotal: item.formulaTotal,
            currency: item.currency,
            depositMemo: item.depositMemo,
            depositAmount: item.depositAmount,
            depositCurrency: item.depositCurrency,
            hasDepositProof: item.hasDepositProof,
            kycStatus: item.kycStatus,
            hasChildFollowup: item.hasChildFollowup,
            readinessStatus: item.readinessStatus,
            missingItems: item.missingItems,
            taxAuditScore:
              matrix && matrix.applicable ? `${matrix.completeCount}/${matrix.totalCount}` : null,
            taxAuditMissingPieces:
              matrix && matrix.applicable ? matrix.missingPieces : [],
          };
        }),
      }),
    );

    if (await isAiStopped()) {
      return { ai: 'off', readiness, summaryText: null, findings: [] };
    }
    if (aiRes.kind === 'none') {
      return {
        ai: aiRes.code === 'REFUSED' ? 'failed' : 'empty',
        readiness,
        summaryText: null,
        findings: [],
      };
    }
    return {
      ai: 'used',
      readiness,
      summaryText: aiRes.summaryText,
      findings: aiRes.findings,
    };
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return { ai: 'off', readiness, summaryText: null, findings: [] };
    }
    if (error instanceof AiBudgetExhaustedError) {
      return { ai: 'budget', readiness, summaryText: null, findings: [] };
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] audit readiness failed', error instanceof Error ? error.name : typeof error);
    return { ai: 'failed', readiness, summaryText: null, findings: [] };
  } finally {
    ticket.release();
  }
}

export interface DraftSignCommentReplyParams {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: UserActor;
  input: SignCommentDraftReplyInput;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions;
}

export async function draftSignCommentReply(
  params: DraftSignCommentReplyParams,
): Promise<SignCommentDraftReplyResult> {
  const { ai, runtime, orgId, actor, input } = params;
  const source = await runtime.query<SignCommentDraftSource>(
    'sign.comment.draft_source',
    { envelopeId: input.envelopeId, commentId: input.commentId },
    { actor, orgId },
  );

  if (!ai.reader?.draftNegotiationReply || source.aiStopped) {
    return { ai: 'off', draftText: null, tainted: true };
  }

  const pages = (input.pages ?? []).filter(
    (p) => Number.isInteger(p.page) && p.page >= 1 && p.page <= source.pageCount && p.text.trim().length > 0,
  );
  if (!pages.some((p) => p.page === source.comment.pageNumber)) {
    return { ai: 'no_text', draftText: null, tainted: true };
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return { ai: 'busy', draftText: null, tainted: true };
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<{ aiStopped: boolean }>('sign.drafter.ai_source', {}, { actor, orgId });
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const draftFn = ai.reader.draftNegotiationReply.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () =>
      draftFn({
        envelopeTitle: source.envelopeTitle,
        pageCount: source.pageCount,
        commentPageNumber: source.comment.pageNumber,
        commentQuoteExcerpt: source.comment.quoteExcerpt,
        commentBody: source.comment.body,
        signerName: source.comment.signerName,
        signerRoleLabel: source.comment.signerRoleLabel,
        pages,
        playbookRules: source.playbookRules,
        language: input.language ?? 'vi',
      }),
    );

    if (await isAiStopped()) {
      return { ai: 'off', draftText: null, tainted: true };
    }
    if (aiRes.kind === 'none' || !aiRes.draftText) {
      return {
        ai: aiRes.code === 'NO_TEXT' ? 'no_text' : 'failed',
        draftText: null,
        tainted: true,
      };
    }
    return {
      ai: 'used',
      draftText: aiRes.draftText,
      tainted: true,
    };
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return { ai: 'off', draftText: null, tainted: true };
    }
    if (error instanceof AiBudgetExhaustedError) {
      return { ai: 'budget', draftText: null, tainted: true };
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] negotiation assist failed', error instanceof Error ? error.name : typeof error);
    return { ai: 'failed', draftText: null, tainted: true };
  } finally {
    ticket.release();
  }
}

export interface SummarizeSignChangeRequestsParams {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: UserActor;
  input: SignEnvelopeChangeRequestsSummarizeInput;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions | undefined;
}

export async function summarizeSignChangeRequests(
  params: SummarizeSignChangeRequestsParams,
): Promise<SignEnvelopeChangeRequestsSummarizeResult> {
  const { ai, runtime, orgId, actor, input } = params;
  const source = await runtime.query<SignChangeRequestSummarySource>(
    'sign.envelope.change_requests.summary_source',
    { envelopeId: input.envelopeId },
    { actor, orgId },
  );

  if (source.requests.length === 0) {
    return { ai: 'no_requests', summaryText: null, tainted: true };
  }

  if (!ai.reader?.summarizeChangeRequests || source.aiStopped) {
    return { ai: 'off', summaryText: null, tainted: true };
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return { ai: 'busy', summaryText: null, tainted: true };
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<{ aiStopped: boolean }>('sign.drafter.ai_source', {}, { actor, orgId });
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const summarizeFn = ai.reader.summarizeChangeRequests.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () =>
      summarizeFn({
        envelopeTitle: source.envelopeTitle,
        pageCount: source.pageCount,
        requests: source.requests,
        pages: source.pages,
        playbookRules: source.playbookRules,
        language: input.language ?? 'vi',
      }),
    );

    if (await isAiStopped()) {
      return { ai: 'off', summaryText: null, tainted: true };
    }
    if (aiRes.kind === 'none' || !aiRes.summaryText) {
      return { ai: 'failed', summaryText: null, tainted: true };
    }
    return {
      ai: 'used',
      summaryText: aiRes.summaryText,
      tainted: true,
    };
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return { ai: 'off', summaryText: null, tainted: true };
    }
    if (error instanceof AiBudgetExhaustedError) {
      return { ai: 'budget', summaryText: null, tainted: true };
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] change-request playbook summary failed', error instanceof Error ? error.name : typeof error);
    return { ai: 'failed', summaryText: null, tainted: true };
  } finally {
    ticket.release();
  }
}

export interface CheckSignBulkListParams {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: UserActor;
  input: SignBulkCheckListInput;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions | undefined;
}

export async function checkSignBulkList(
  params: CheckSignBulkListParams,
): Promise<SignBulkCheckListResult> {
  const { ai, runtime, orgId, actor, input } = params;
  // Authorize SIGN_WRITERS first and fetch template merge variables + AI kill-switch status.
  const source = await runtime.query<{
    templateId: string;
    title: string;
    status: string;
    mergeVariables: string[];
    aiStopped: boolean;
  }>('sign.bulk.check_source', { templateId: input.templateId }, { actor, orgId });

  const boundedHeaders = input.headers.slice(0, SIGN_BULK_CHECK_HEADERS_MAX);
  const boundedRows = input.rows.slice(0, SIGN_BULK_CHECK_ROWS_MAX);
  const det = evaluateDeterministicBulkList({
    deliveryMode: input.deliveryMode,
    headers: boundedHeaders,
    mergeVariables: source.mergeVariables,
    rows: boundedRows,
  });

  const baseResult = (
    aiState: SignBulkCheckListResult['ai'],
    summaryText: string | null,
    headerMappings = det.headerMappings,
    warnings = det.warnings,
  ): SignBulkCheckListResult => ({
    ai: aiState,
    tainted: true,
    templateId: source.templateId,
    mergeVariables: source.mergeVariables,
    totalRows: det.totalRows,
    validRows: det.validRows,
    invalidRows: det.invalidRows,
    duplicateEmailCount: det.duplicateEmailCount,
    missingEmailCount: det.missingEmailCount,
    invalidEmailCount: det.invalidEmailCount,
    missingNameCount: det.missingNameCount,
    missingMergeVarCount: det.missingMergeVarCount,
    tagInjectionSanitizedCount: det.tagInjectionSanitizedCount,
    headerMappings,
    issues: det.issues.map((item) => ({
      rowIndex: item.rowIndex,
      code: item.code,
      field: item.field,
      detail: item.detail.slice(0, 300),
    })),
    summaryText,
    warnings,
  });

  const fallbackSummary =
    det.invalidRows > 0
      ? `Kiem tra danh sach: ${det.validRows}/${det.totalRows} dong hop le, ${det.invalidRows} dong can chinh sua.`
      : `Kiem tra danh sach: ${det.validRows}/${det.totalRows} dong hop le.`;

  if (!input.useAi || !ai.reader?.checkBulkList || source.aiStopped) {
    return baseResult('off', fallbackSummary);
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return baseResult('busy', fallbackSummary);
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<{ aiStopped: boolean }>(
      'sign.bulk.check_source',
      { templateId: input.templateId },
      { actor, orgId },
    );
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const runCheck = ai.reader.checkBulkList.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () =>
      runCheck({
        deliveryMode: input.deliveryMode,
        mergeVariables: source.mergeVariables,
        headers: boundedHeaders,
        rows: boundedRows,
        deterministic: {
          totalRows: det.totalRows,
          validRows: det.validRows,
          invalidRows: det.invalidRows,
          duplicateEmailCount: det.duplicateEmailCount,
          missingEmailCount: det.missingEmailCount,
          invalidEmailCount: det.invalidEmailCount,
          missingNameCount: det.missingNameCount,
          missingMergeVarCount: det.missingMergeVarCount,
          tagInjectionSanitizedCount: det.tagInjectionSanitizedCount,
        },
        ...(input.language ? { language: input.language } : {}),
      }),
    );

    if (await isAiStopped()) {
      return baseResult('off', fallbackSummary);
    }

    if (aiRes.kind === 'none') {
      return baseResult(aiRes.code === 'REFUSED' ? 'failed' : 'used', fallbackSummary);
    }

    // Authoritative deterministic mappings first; fill remaining unmapped headers with tainted Vy proposals.
    const mappedHeaders = new Set(det.headerMappings.map((m) => m.header));
    const mergedMappings = [
      ...det.headerMappings,
      ...aiRes.headerMappings.filter((m) => !mappedHeaders.has(m.header)),
    ];
    const mergedWarnings = [...det.warnings, ...aiRes.warnings].slice(0, 12);
    if (aiRes.droppedCount > 0 && mergedWarnings.length < 12) {
      mergedWarnings.push('Mot so goi y anh xa cot chua du can cu da duoc bo qua.');
    }

    return baseResult(
      'used',
      aiRes.summaryText ?? fallbackSummary,
      mergedMappings,
      mergedWarnings,
    );
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return baseResult('off', fallbackSummary);
    }
    if (error instanceof AiBudgetExhaustedError) {
      return baseResult('budget', fallbackSummary);
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] bulk list check failed', error instanceof Error ? error.name : typeof error);
    return baseResult('failed', fallbackSummary);
  } finally {
    ticket.release();
  }
}

export async function generateSignApprovalBrief(params: {
  ai: SignAi;
  runtime: Pick<Runtime, 'execute' | 'query'>;
  orgId: string;
  actor: Actor;
  envelopeId: string;
  language?: 'vi' | 'en';
  meter: 'runtime' | AiMeter;
  meterOptions?: Parameters<typeof memberMeter>[2];
}): Promise<SignApprovalBriefResult> {
  const { ai, runtime, orgId, actor, envelopeId } = params;
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Workspace user context required');
  }

  const source = await runtime.query<SignApprovalBriefSource>(
    'sign.envelope.approval_brief_source',
    { envelopeId },
    { actor, orgId },
  );

  const buildResult = (
    aiStatus: SignApprovalBriefResult['aiStatus'],
    aiSummary: string | null,
    aiHighlights: SignApprovalBriefResult['aiHighlights'],
    proposedByAi: boolean,
    warning: string | null,
    costDisplay: string | null,
  ): SignApprovalBriefResult => ({
    envelopeId: source.envelopeId,
    approvalStatus: source.approvalStatus,
    approvalMode: source.approvalMode,
    approvalRound: source.approvalRound,
    approvalContentHash: source.approvalContentHash,
    currentContentHash: source.currentContentHash,
    contentChangedSinceApproval: source.contentChangedSinceApproval,
    sourceKind: source.sourceKind,
    title: source.title,
    documentCount: source.documentCount,
    signerCount: source.signerCount,
    fieldCount: source.fieldCount,
    depositConfigured: source.depositConfigured,
    depositAmount: source.depositAmount,
    depositCurrency: source.depositCurrency,
    deterministicChecks: source.deterministicChecks,
    aiStatus,
    aiSummary,
    aiHighlights,
    proposedByAi,
    warning,
    costDisplay,
  });

  if (!ai.reader?.checkApprovalBrief || source.aiStopped) {
    return buildResult('off', null, [], false, null, null);
  }
  if (source.pages.length === 0 || source.pages.every((p) => p.text.trim().length === 0)) {
    return buildResult('no_text', null, [], false, null, null);
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return buildResult('busy', null, [], false, null, null);
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignApprovalBriefSource>(
      'sign.envelope.approval_brief_source',
      { envelopeId, includePages: false },
      { actor, orgId },
    );
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const runBrief = ai.reader.checkApprovalBrief.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () =>
      runBrief({
        envelopeTitle: source.title,
        sourceKind: source.sourceKind,
        approvalMode: source.approvalMode,
        signerCount: source.signerCount,
        fieldCount: source.fieldCount,
        depositConfigured: source.depositConfigured,
        depositAmount: source.depositAmount,
        depositCurrency: source.depositCurrency,
        deterministicChecks: source.deterministicChecks,
        pages: source.pages,
        ...(params.language ? { language: params.language } : {}),
      }),
    );

    if (await isAiStopped()) {
      return buildResult('off', null, [], false, null, null);
    }

    if (aiRes.kind === 'none') {
      return buildResult(
        aiRes.code === 'REFUSED' ? 'failed' : aiRes.code === 'NO_TEXT' ? 'no_text' : 'used',
        null,
        [],
        false,
        aiRes.code === 'REFUSED'
          ? 'Một số nội dung tóm tắt chưa đủ căn cứ trong tài liệu đã được bỏ qua.'
          : null,
        null,
      );
    }

    return buildResult(
      'used',
      aiRes.summary,
      aiRes.highlights,
      Boolean(aiRes.summary || aiRes.highlights.length > 0),
      aiRes.droppedCount > 0
        ? 'Một số ý gợi ý chưa khớp trích dẫn nguyên văn đã được lọc bỏ.'
        : null,
      null,
    );
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return buildResult('off', null, [], false, null, null);
    }
    if (error instanceof AiBudgetExhaustedError) {
      return buildResult('budget', null, [], false, null, null);
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] approval brief failed', error instanceof Error ? error.name : typeof error);
    return buildResult('failed', null, [], false, null, null);
  } finally {
    ticket.release();
  }
}

export async function draftSignInviteMessage(params: {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: Actor;
  input: SignInviteDraftInput;
  meter: 'runtime' | AiMeter;
  meterOptions?: Parameters<typeof memberMeter>[2];
}): Promise<SignInviteDraftResult> {
  const { ai, runtime, orgId, actor, input } = params;
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Workspace user context required');
  }

  // Runs before any meter or model work: it refuses HR contracts and meeting minutes with
  // SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN (403, #8552), which propagates to the caller as is.
  const source = await runtime.query<SignInviteDraftSource>(
    'sign.ai.invite_draft_source',
    input.envelopeId
      ? { envelopeId: input.envelopeId, ...(input.signerId ? { signerId: input.signerId } : {}) }
      : {},
    { actor, orgId },
  );

  const tone = input.tone ?? 'formal';
  const language = input.language ?? 'vi';
  const docTitle = input.docTitle ?? source.docTitle ?? '';
  if (!docTitle.trim()) {
    throw new DomainError('VALIDATION', 422, 'Either envelopeId or docTitle is required');
  }
  const recipientRoleLabel =
    input.recipientRoleLabel ?? source.defaultRoleLabel ?? (language === 'en' ? 'Signer' : 'Người ký');
  const hasPasscode = input.hasPasscode ?? Boolean(source.hasPasscode);
  const passcodeHint = hasPasscode ? (input.passcodeHint ?? source.passcodeHint ?? null) : null;
  // Security invariant (#7839): raw passcode/PIN is NEVER accepted or passed to the LLM prompt.
  const request = {
    orgName: source.orgName,
    docTitle,
    recipientRoleLabel,
    ...(input.recipientName ? { recipientName: input.recipientName } : {}),
    tone,
    language,
    isReminder: Boolean(input.isReminder),
    ...(input.focusPageNumber !== undefined ? { focusPageNumber: input.focusPageNumber } : {}),
    ...(input.focusPageDwellMs !== undefined ? { focusPageDwellMs: input.focusPageDwellMs } : {}),
  };
  const fallback = buildDeterministicSignInviteDraft(request);

  const buildPasscodeBubble = (): string | null => {
    if (!hasPasscode) return null;
    const cleanHint = passcodeHint?.trim() || null;
    if (language === 'en') {
      return cleanHint
        ? `Access PIN for "${docTitle}": [PIN CODE]\nHint: ${cleanHint}\nPlease send this PIN in a separate message from the signing link.`
        : `Access PIN for "${docTitle}": [PIN CODE]\nPlease send this PIN in a separate message from the signing link.`;
    }
    return cleanHint
      ? `Mã PIN mở tài liệu "${docTitle}": [MÃ PIN]\nGợi ý: ${cleanHint}\nVui lòng gửi mã PIN này ở một tin nhắn riêng (hoặc SMS/gọi điện) tách biệt với đường link ký.`
      : `Mã PIN mở tài liệu "${docTitle}": [MÃ PIN]\nVui lòng gửi mã PIN này ở một tin nhắn riêng (hoặc SMS/gọi điện) tách biệt với đường link ký.`;
  };

  const formatBubble1Message = (baseMessage: string): string => {
    if (!hasPasscode) return baseMessage;
    const cleanHint = passcodeHint?.trim() || null;
    if (language === 'en') {
      const note = cleanHint
        ? `Note: This link is protected by an access PIN (hint: ${cleanHint}). I will send the PIN in a separate message.`
        : 'Note: This link is protected by an access PIN. I will send the PIN in a separate message.';
      return `${baseMessage}\n\n${note}`;
    }
    const note = cleanHint
      ? `Lưu ý: Tài liệu có mã PIN bảo vệ (gợi ý: ${cleanHint}). Em/mình sẽ gửi mã PIN ở tin nhắn riêng ngay sau đây.`
      : 'Lưu ý: Tài liệu có mã PIN bảo vệ. Em/mình sẽ gửi mã PIN ở tin nhắn riêng ngay sau đây.';
    return `${baseMessage}\n\n${note}`;
  };

  const passcodeBubble = buildPasscodeBubble();

  const buildResult = (
    aiStatus: SignInviteDraftResult['ai'],
    subject = fallback.subject,
    message = fallback.message,
  ): SignInviteDraftResult => ({
    ai: aiStatus,
    tainted: true,
    subject,
    message: formatBubble1Message(message),
    ...(passcodeBubble !== null ? { passcodeBubble } : {}),
    tone,
    language,
  });

  if (!ai.reader?.draftInvite || source.aiStopped) {
    return buildResult('off');
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return buildResult('busy');
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignInviteDraftSource>(
      'sign.ai.invite_draft_source',
      {},
      { actor, orgId },
    );
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const runDraftInvite = ai.reader.draftInvite.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () => runDraftInvite(request));

    if (await isAiStopped()) {
      return buildResult('off');
    }
    if (aiRes.kind === 'none' || !aiRes.subject || !aiRes.message) {
      return buildResult('failed');
    }
    return buildResult('used', aiRes.subject, aiRes.message);
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return buildResult('off');
    }
    if (error instanceof AiBudgetExhaustedError) {
      return buildResult('budget');
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] invite draft failed', error instanceof Error ? error.name : typeof error);
    return buildResult('failed');
  } finally {
    ticket.release();
  }
}

export async function checkSignIntake(params: {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: Actor;
  input: SignIntakeCheckInput;
  meter: 'runtime' | AiMeter;
  meterOptions?: Parameters<typeof memberMeter>[2];
}): Promise<SignIntakeCheckResult> {
  const { ai, runtime, orgId, actor, input } = params;
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Workspace user context required');
  }

  const language = input.language ?? 'vi';
  const source = await runtime.query<SignIntakeCheckSource>(
    'sign.ai.intake_check_source',
    input.templateId ? { templateId: input.templateId } : { envelopeId: input.envelopeId },
    { actor, orgId },
  );

  const request = {
    mode: source.mode,
    title: source.title,
    language,
    mergeVariables: source.mergeVariables,
    roles: source.roles,
    submittedValues: source.submittedValues,
  };
  const fallback = buildDeterministicSignIntakeCheck(request);

  const buildResult = (
    aiStatus: SignIntakeCheckResult['ai'],
    summary = fallback.summary,
    findings = fallback.findings,
    proposedByAi = false,
  ): SignIntakeCheckResult => ({
    ai: aiStatus,
    mode: source.mode,
    tainted: true,
    proposedByAi,
    summary,
    findings,
    language,
  });

  if (!ai.reader?.checkIntake || source.aiStopped) {
    return buildResult('off');
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return buildResult('busy');
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignIntakeCheckSource>(
      'sign.ai.intake_check_source',
      input.templateId ? { templateId: input.templateId } : { envelopeId: input.envelopeId },
      { actor, orgId },
    );
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const runCheckIntake = ai.reader.checkIntake.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () => runCheckIntake(request));

    if (await isAiStopped()) {
      return buildResult('off');
    }
    if (aiRes.kind === 'none' || !aiRes.summary) {
      return buildResult('failed');
    }
    const mergedFindings = aiRes.findings.length > 0 ? aiRes.findings : fallback.findings;
    return buildResult('used', aiRes.summary, mergedFindings, true);
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return buildResult('off');
    }
    if (error instanceof AiBudgetExhaustedError) {
      return buildResult('budget');
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] intake check failed', error instanceof Error ? error.name : typeof error);
    return buildResult('failed');
  } finally {
    ticket.release();
  }
}

export async function suggestSignEnvelopeFolder(params: {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: Actor;
  input: SignFolderSuggestInput;
  meter: 'runtime' | AiMeter;
  meterOptions?: Parameters<typeof memberMeter>[2];
}): Promise<SignFolderSuggestResult> {
  const { ai, runtime, orgId, actor, input } = params;
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Workspace user context required');
  }

  const language = input.language ?? 'vi';
  const source = await runtime.query<SignFolderSuggestSource>(
    'sign.ai.folder_suggest_source',
    { envelopeId: input.envelopeId },
    { actor, orgId },
  );

  const request = {
    envelopeTitle: source.title,
    sourceKind: source.sourceKind,
    existingFolders: source.existingFolders,
    language,
  };
  const fallback = buildDeterministicSignFolderSuggest(request);

  const buildResult = (
    aiStatus: SignFolderSuggestResult['ai'],
    folderId = fallback.folderId,
    suggestedName = fallback.suggestedName,
    reason = fallback.reason,
    proposedByAi = false,
  ): SignFolderSuggestResult => ({
    ai: aiStatus,
    tainted: true,
    proposedByAi,
    folderId,
    suggestedName,
    reason,
    language,
  });

  if (!ai.reader?.suggestFolder || source.aiStopped) {
    return buildResult('off');
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return buildResult('busy');
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignFolderSuggestSource>(
      'sign.ai.folder_suggest_source',
      { envelopeId: input.envelopeId },
      { actor, orgId },
    );
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const runSuggest = ai.reader.suggestFolder.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () => runSuggest(request));

    if (await isAiStopped()) {
      return buildResult('off');
    }
    if (aiRes.kind === 'none' || !aiRes.suggestedName || !aiRes.reason) {
      return buildResult('failed');
    }
    return buildResult('used', aiRes.folderId, aiRes.suggestedName, aiRes.reason, true);
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return buildResult('off');
    }
    if (error instanceof AiBudgetExhaustedError) {
      return buildResult('budget');
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] folder suggest failed', error instanceof Error ? error.name : typeof error);
    return buildResult('failed');
  } finally {
    ticket.release();
  }
}

export async function checkSignAttachmentChecklist(params: {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: Actor;
  input: SignAttachmentChecklistCheckInput;
  meter: 'runtime' | AiMeter;
  meterOptions?: Parameters<typeof memberMeter>[2];
}): Promise<SignAttachmentChecklistCheckResult> {
  const { ai, runtime, orgId, actor, input } = params;
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Workspace user context required');
  }

  const language = input.language ?? 'vi';
  const source = await runtime.query<SignAttachmentChecklistSource>(
    'sign.ai.attachment_checklist_source',
    { envelopeId: input.envelopeId },
    { actor, orgId },
  );

  const request = {
    envelopeTitle: source.title,
    slots: source.slots.map((slot) => ({
      id: slot.id,
      label: slot.label,
      required: slot.required,
      signerId: slot.signerId,
      signerName: slot.signerName,
      signerRoleLabel: slot.signerRoleLabel,
      signerStatus: slot.signerStatus,
      attachmentFileId: slot.attachmentFileId,
      attachmentFilename: slot.attachmentFilename,
      attachmentContentType: slot.attachmentContentType,
      attachmentSizeBytes: slot.attachmentSizeBytes,
      attachmentSha256: slot.attachmentSha256,
      kycStatus: slot.kycStatus,
    })),
    language,
  };
  const deterministic = evaluateAttachmentChecklistDeterministic(request);

  const buildResult = (
    aiStatus: SignAttachmentChecklistCheckResult['ai'],
    summaryText: string = deterministic.summaryText,
    requestMessage: string | null = deterministic.requestMessage,
    proposedByAi = false,
  ): SignAttachmentChecklistCheckResult => ({
    ai: aiStatus,
    source: proposedByAi ? 'ai' : 'deterministic',
    tainted: true,
    proposedByAi,
    totalSlots: deterministic.totalSlots,
    requiredSlots: deterministic.requiredSlots,
    uploadedSlots: deterministic.uploadedSlots,
    uploadedRequiredSlots: deterministic.uploadedRequiredSlots,
    missingRequiredCount: deterministic.missingRequiredCount,
    ready: deterministic.ready,
    findings: deterministic.findings,
    summaryText,
    requestMessage,
    language,
  });

  if (input.useAi === false || !ai.reader?.checkAttachmentChecklist || source.aiStopped) {
    return buildResult('off');
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return buildResult('busy');
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignAttachmentChecklistSource>(
      'sign.ai.attachment_checklist_source',
      { envelopeId: input.envelopeId },
      { actor, orgId },
    );
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const runCheck = ai.reader.checkAttachmentChecklist.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () => runCheck(request, deterministic));

    if (await isAiStopped()) {
      return buildResult('off');
    }
    if (aiRes.kind === 'none' || !aiRes.summaryText) {
      return buildResult('failed');
    }
    return buildResult('used', aiRes.summaryText, aiRes.requestMessage, true);
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return buildResult('off');
    }
    if (error instanceof AiBudgetExhaustedError) {
      return buildResult('budget');
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] attachment checklist check failed', error instanceof Error ? error.name : typeof error);
    return buildResult('failed');
  } finally {
    ticket.release();
  }
}

export async function getSignRenewalBrief(params: {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: Actor;
  input: SignRenewalBriefInput;
  meter: 'runtime' | AiMeter;
  meterOptions?: Parameters<typeof memberMeter>[2];
}): Promise<SignRenewalBriefResult> {
  const { ai, runtime, orgId, actor, input } = params;
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Workspace user context required');
  }

  const language = input.language ?? 'vi';
  const source = await runtime.query<SignRenewalBriefSource>(
    'sign.ai.renewal_brief_source',
    {},
    { actor, orgId },
  );

  const request = {
    expiringCount: source.expiringCount,
    noticeOpenCount: source.noticeOpenCount,
    pendingObligationCount: source.pendingObligationCount,
    overdueObligationCount: source.overdueObligationCount,
    depositCount: source.depositCount,
    overdueDepositCount: source.overdueDepositCount,
    totalDepositAmount: source.totalDepositAmount,
    currency: source.currency,
    topRenewals: source.topRenewals,
    topDeposits: source.topDeposits,
    language,
  };
  const fallbackLines = buildDeterministicRenewalBrief(request);

  const buildResult = (
    aiStatus: SignRenewalBriefResult['ai'],
    lines: string[] = fallbackLines,
    proposedByAi = false,
  ): SignRenewalBriefResult => ({
    ai: aiStatus,
    source: proposedByAi ? 'ai' : 'deterministic',
    tainted: true,
    proposedByAi,
    lines,
    language,
  });

  if (!ai.reader?.summarizeRenewalBrief || source.aiStopped) {
    return buildResult('off');
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return buildResult('busy');
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignRenewalBriefSource>(
      'sign.ai.renewal_brief_source',
      {},
      { actor, orgId },
    );
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const runBrief = ai.reader.summarizeRenewalBrief.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () => runBrief(request));

    if (await isAiStopped()) {
      return buildResult('off');
    }
    if (aiRes.kind === 'none' || aiRes.lines.length === 0) {
      return buildResult('failed');
    }
    return buildResult('used', aiRes.lines, true);
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return buildResult('off');
    }
    if (error instanceof AiBudgetExhaustedError) {
      return buildResult('budget');
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] renewal brief failed', error instanceof Error ? error.name : typeof error);
    return buildResult('failed');
  } finally {
    ticket.release();
  }
}

/**
 * Neutral title sent to the model when the caller asks to omit the template's
 * own title (#8426): a template saved from a sent contract can carry the
 * counterparty's name, which the field suggestion does not need.
 */
export function neutralSignTemplateSuggestTitle(language: 'vi' | 'en'): string {
  return language === 'en' ? 'Signing template' : 'Mẫu tài liệu ký';
}

export async function suggestSignTemplateFields(params: {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: Actor;
  input: SignTemplateSuggestFieldsInput;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions;
}): Promise<SignTemplateSuggestFieldsResult> {
  const { ai, runtime, orgId, actor, input } = params;
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Workspace user context required');
  }

  const language = input.language ?? 'vi';
  const source = await runtime.query<SignTemplateAiSource>(
    'sign.template.ai_source',
    { templateId: input.templateId },
    { actor, orgId },
  );

  const fallbackFields = buildDeterministicTemplateFormFields(source.pageCount, language);
  const buildResult = (
    aiStatus: SignTemplateSuggestFieldsResult['ai'],
    fields = fallbackFields,
    proposedByAi = false,
  ): SignTemplateSuggestFieldsResult => ({
    ai: aiStatus,
    source: proposedByAi ? 'ai' : 'deterministic',
    tainted: true,
    proposedByAi,
    fields,
    language,
  });

  if (!ai.reader?.suggestTemplateFormFields || source.aiStopped) {
    return buildResult('off');
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return buildResult('busy');
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignTemplateAiSource>(
      'sign.template.ai_source',
      { templateId: input.templateId },
      { actor, orgId },
    );
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const runSuggest = ai.reader.suggestTemplateFormFields.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () =>
      runSuggest({
        templateTitle: input.omitTitle ? neutralSignTemplateSuggestTitle(language) : source.title,
        pageCount: source.pageCount,
        pages: input.pages ?? [],
        language,
      }),
    );

    if (await isAiStopped()) {
      return buildResult('off');
    }
    if (aiRes.kind === 'none' || aiRes.fields.length === 0) {
      return buildResult('failed');
    }
    return buildResult('used', aiRes.fields, true);
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return buildResult('off');
    }
    if (error instanceof AiBudgetExhaustedError) {
      return buildResult('budget');
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] template field suggest failed', error instanceof Error ? error.name : typeof error);
    return buildResult('failed');
  } finally {
    ticket.release();
  }
}

export async function checkSignSignatureKit(params: {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: Actor;
  input: SignSignatureKitCheckInput;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions;
}): Promise<SignSignatureKitCheckResult> {
  const { ai, runtime, orgId, actor, input } = params;
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Workspace user context required');
  }

  const language = input.language ?? 'vi';
  const source = await runtime.query<{ aiStopped: boolean }>('sign.drafter.ai_source', {}, { actor, orgId });

  const request = {
    assetKind: input.assetKind,
    ...(input.label !== undefined ? { label: input.label } : {}),
    metrics: input.metrics,
    language,
  };
  const deterministic = evaluateDeterministicSignatureKit(request);

  const buildResult = (
    aiStatus: SignSignatureKitCheckResult['ai'],
    tips: string[] = deterministic.tips,
    proposedByAi = false,
  ): SignSignatureKitCheckResult => ({
    ai: aiStatus,
    source: proposedByAi ? 'ai' : 'deterministic',
    tainted: true,
    proposedByAi,
    readiness: deterministic.readiness,
    score: deterministic.score,
    issues: deterministic.issues,
    tips: tips.length > 0 ? tips.slice(0, 3) : deterministic.tips,
    language,
  });

  if (input.includeAi === false || !ai.reader?.checkSignatureKit || source.aiStopped) {
    return buildResult('off');
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return buildResult('busy');
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<{ aiStopped: boolean }>('sign.drafter.ai_source', {}, { actor, orgId });
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const runCheck = ai.reader.checkSignatureKit.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () => runCheck(request));

    if (await isAiStopped()) {
      return buildResult('off');
    }
    if (aiRes.kind === 'none' || aiRes.tips.length === 0) {
      return buildResult('failed');
    }
    return buildResult('used', aiRes.tips, true);
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return buildResult('off');
    }
    if (error instanceof AiBudgetExhaustedError) {
      return buildResult('budget');
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] signature kit check failed', error instanceof Error ? error.name : typeof error);
    return buildResult('failed');
  } finally {
    ticket.release();
  }
}

export async function getSignPipelinePulseBrief(params: {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: Actor;
  input: SignPipelinePulseBriefInput;
  meter: 'runtime' | AiMeter;
  meterOptions?: Parameters<typeof memberMeter>[2];
}): Promise<SignPipelinePulseBriefResult> {
  const { ai, runtime, orgId, actor, input } = params;
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Workspace user context required');
  }

  const language = input.language ?? 'vi';
  const windowDays = input.windowDays ?? 30;
  const source = await runtime.query<SignPipelinePulseBriefSource>(
    'sign.ai.pipeline_pulse_brief_source',
    { windowDays },
    { actor, orgId },
  );

  const request = {
    windowDays: source.pulse.windowDays,
    sentCount: source.pulse.sentCount,
    completedCount: source.pulse.completedCount,
    conversionRatePct: source.pulse.conversionRatePct,
    medianTurnaroundHours: source.pulse.medianTurnaroundHours,
    stuckViewed48hCount: source.pulse.stuckViewed48hCount,
    topStuckDeals: source.pulse.topStuckDeals.map((d) => ({
      title: d.title,
      stuckSignerName: d.stuckSignerName,
      hoursSinceViewed: d.hoursSinceViewed,
      hasDealValue: d.dealValue !== null,
    })),
    language,
  };
  const fallbackLines = buildDeterministicPipelinePulseBrief(request);

  const buildResult = (
    aiStatus: SignPipelinePulseBriefResult['ai'],
    lines: string[] = fallbackLines,
    proposedByAi = false,
  ): SignPipelinePulseBriefResult => ({
    ai: aiStatus,
    source: proposedByAi ? 'ai' : 'deterministic',
    tainted: true,
    proposedByAi,
    lines,
    language,
    windowDays: source.pulse.windowDays,
  });

  if (!ai.reader?.summarizePipelinePulseBrief || source.aiStopped) {
    return buildResult('off');
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return buildResult('busy');
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignPipelinePulseBriefSource>(
      'sign.ai.pipeline_pulse_brief_source',
      { windowDays },
      { actor, orgId },
    );
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const runBrief = ai.reader.summarizePipelinePulseBrief.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () => runBrief(request));

    if (await isAiStopped()) {
      return buildResult('off');
    }
    if (aiRes.kind === 'none' || aiRes.lines.length === 0) {
      return buildResult('failed');
    }
    return buildResult('used', aiRes.lines, true);
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return buildResult('off');
    }
    if (error instanceof AiBudgetExhaustedError) {
      return buildResult('budget');
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] pipeline pulse brief failed', error instanceof Error ? error.name : typeof error);
    return buildResult('failed');
  } finally {
    ticket.release();
  }
}

export async function extractSignInstallments(params: {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: Actor;
  input: SignInstallmentExtractInput;
  meter: 'runtime' | AiMeter;
  meterOptions?: Parameters<typeof memberMeter>[2];
}): Promise<SignInstallmentExtractResult> {
  const { ai, runtime, orgId, actor, input } = params;
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Workspace user context required');
  }

  const language = input.language ?? 'vi';
  const source = await runtime.query<SignInstallmentExtractSource>(
    'sign.installment.extract_source',
    { envelopeId: input.envelopeId },
    { actor, orgId },
  );

  const request = {
    envelopeTitle: source.title,
    contractText: source.contractText,
    totalAmountHint: input.totalAmount ?? null,
    language,
  };
  const fallback = extractSignInstallmentsDeterministic(request);

  const buildResult = (
    aiStatus: SignInstallmentExtractResult['ai'],
    data: {
      totalAmount: string | null;
      items: SignInstallmentExtractResult['items'];
      note: string | null;
    } = fallback,
    proposedByAi = false,
  ): SignInstallmentExtractResult => ({
    envelopeId: source.envelopeId,
    ai: aiStatus,
    source: proposedByAi ? 'ai' : 'deterministic',
    tainted: true,
    proposedByAi,
    totalAmount: data.totalAmount,
    items: data.items,
    note: data.note,
    language,
  });

  if (input.includeAi === false || !ai.reader?.extractInstallments || source.aiStopped) {
    return buildResult('off');
  }
  if (!source.contractText.trim()) {
    return buildResult('no_text');
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return buildResult('busy');
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignInstallmentExtractSource>(
      'sign.installment.extract_source',
      { envelopeId: input.envelopeId },
      { actor, orgId },
    );
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const runExtract = ai.reader.extractInstallments.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () => runExtract(request));

    if (await isAiStopped()) {
      return buildResult('off');
    }
    if (aiRes.kind === 'none' || aiRes.items.length === 0) {
      return buildResult('failed');
    }
    return buildResult(
      'used',
      {
        totalAmount: aiRes.totalAmount,
        items: aiRes.items,
        note: aiRes.note,
      },
      true,
    );
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return buildResult('off');
    }
    if (error instanceof AiBudgetExhaustedError) {
      return buildResult('budget');
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] installment extract failed', error instanceof Error ? error.name : typeof error);
    return buildResult('failed');
  } finally {
    ticket.release();
  }
}

export async function draftSignInstallmentReminder(params: {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: Actor;
  input: SignInstallmentReminderDraftInput;
  meter: 'runtime' | AiMeter;
  meterOptions?: Parameters<typeof memberMeter>[2];
}): Promise<SignInstallmentReminderDraftResult> {
  const { ai, runtime, orgId, actor, input } = params;
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Workspace user context required');
  }

  const language = input.language ?? 'vi';
  const channel = input.channel ?? 'email';
  const source = await runtime.query<SignInstallmentReminderDraftSource>(
    'sign.installment.reminder_draft_source',
    { envelopeId: input.envelopeId, installmentId: input.installmentId },
    { actor, orgId },
  );

  const request = {
    orgName: source.orgName,
    envelopeTitle: source.title,
    recipientName: source.recipientName,
    installmentSeq: source.seq,
    installmentLabel: source.label,
    amount: source.amount,
    dueDate: source.dueDate,
    paymentCode: source.paymentCode,
    bankName: source.bank?.bankName ?? null,
    accountNumber: source.bank?.accountNumber ?? null,
    accountHolder: source.bank?.accountHolder ?? null,
    channel,
    language,
  };
  const fallback = buildSignInstallmentReminderDraftDeterministic(request);

  const buildResult = (
    aiStatus: SignInstallmentReminderDraftResult['ai'],
    data: { subject: string; body: string } = fallback,
    proposedByAi = false,
  ): SignInstallmentReminderDraftResult => ({
    envelopeId: source.envelopeId,
    installmentId: source.installmentId,
    ai: aiStatus,
    source: proposedByAi ? 'ai' : 'deterministic',
    tainted: true,
    proposedByAi,
    subject: data.subject,
    body: data.body,
    language,
  });

  if (input.includeAi === false || !ai.reader?.draftInstallmentReminder || source.aiStopped) {
    return buildResult('off');
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return buildResult('busy');
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignInstallmentReminderDraftSource>(
      'sign.installment.reminder_draft_source',
      { envelopeId: input.envelopeId, installmentId: input.installmentId },
      { actor, orgId },
    );
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const runDraft = ai.reader.draftInstallmentReminder.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () => runDraft(request));

    if (await isAiStopped()) {
      return buildResult('off');
    }
    if (aiRes.kind === 'none' || !aiRes.subject || !aiRes.body) {
      return buildResult('failed');
    }
    return buildResult(
      'used',
      {
        subject: aiRes.subject,
        body: aiRes.body,
      },
      true,
    );
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return buildResult('off');
    }
    if (error instanceof AiBudgetExhaustedError) {
      return buildResult('budget');
    }
    console.error('[sign-ai] installment reminder draft failed', error instanceof Error ? error.name : typeof error);
    return buildResult('failed');
  } finally {
    ticket.release();
  }
}

interface SignBulkAnomalySource {
  bulkSendId: string;
  title: string;
  batchStatus: string;
  deliveryMode: 'email' | 'link';
  statusBreakdown: SignBulkStatusBreakdown;
  counts: SignBulkAnomalyCounts;
  failureReasonGroups: SignBulkAnomalyReasonGroup[];
  stalledRecipientIds: string[];
  invalidRecipientIds: string[];
  aiStopped: boolean;
}

function buildDeterministicBulkAnomalyCopy(
  counts: SignBulkAnomalyCounts,
  language: 'vi' | 'en',
): { summaryText: string; suggestedNextAction: string } {
  if (language === 'en') {
    const parts: string[] = [];
    if (counts.failed > 0) parts.push(`${counts.failed} failed (${counts.retryableFailed} retryable)`);
    if (counts.invalidEmailOrErased > 0) parts.push(`${counts.invalidEmailOrErased} invalid/erased contact`);
    if (counts.stalledOver48h > 0) parts.push(`${counts.stalledOver48h} stalled over 48h`);
    if (counts.declined > 0) parts.push(`${counts.declined} declined`);
    const summaryText =
      parts.length > 0
        ? `Batch anomalies across ${counts.total} recipients: ${parts.join(', ')}.`
        : `No delivery or signing anomalies detected across ${counts.total} recipients.`;

    const suggestedNextAction =
      counts.retryableFailed > 0
        ? `Review error codes and approve Retry Failed for ${counts.retryableFailed} eligible recipient(s).`
        : counts.stalledOver48h > 0
          ? `Follow up with ${counts.stalledOver48h} recipient(s) stalled over 48h or export CSV for team outreach.`
          : counts.invalidEmailOrErased > 0
            ? `Export CSV to inspect and correct ${counts.invalidEmailOrErased} invalid or erased recipient contact(s).`
            : counts.pendingQueued > 0
              ? `Monitor ${counts.pendingQueued} queued recipient(s) or cancel remaining pending items if needed.`
              : 'Batch is healthy; export CSV if you need an operations archive.';
    return { summaryText, suggestedNextAction };
  }

  const parts: string[] = [];
  if (counts.failed > 0) parts.push(`${counts.failed} lỗi (${counts.retryableFailed} có thể gửi lại)`);
  if (counts.invalidEmailOrErased > 0) parts.push(`${counts.invalidEmailOrErased} email lỗi hoặc đã xóa dữ liệu`);
  if (counts.stalledOver48h > 0) parts.push(`${counts.stalledOver48h} người nhận chậm ký quá 48 giờ`);
  if (counts.declined > 0) parts.push(`${counts.declined} từ chối ký`);
  const summaryText =
    parts.length > 0
      ? `Phát hiện bất thường trong ${counts.total} người nhận: ${parts.join(', ')}.`
      : `Không phát hiện bất thường gửi hoặc ký trong ${counts.total} người nhận.`;

  const suggestedNextAction =
    counts.retryableFailed > 0
      ? `Kiểm tra mã lỗi và xác nhận bấm Gửi lại các dòng lỗi cho ${counts.retryableFailed} người nhận đủ điều kiện.`
      : counts.stalledOver48h > 0
        ? `Nhắc ký ${counts.stalledOver48h} người nhận chậm quá 48 giờ hoặc xuất CSV để đội ngũ liên hệ.`
        : counts.invalidEmailOrErased > 0
          ? `Xuất CSV để kiểm tra và cập nhật ${counts.invalidEmailOrErased} dòng sai email hoặc thiếu thông tin.`
          : counts.pendingQueued > 0
            ? `Theo dõi ${counts.pendingQueued} dòng đang chờ gửi hoặc hủy phần chưa gửi nếu cần dừng lô.`
            : 'Lô gửi hoạt động bình thường; bạn có thể xuất CSV để lưu hồ sơ đối soát.';
  return { summaryText, suggestedNextAction };
}

export async function summarizeSignBulkAnomalies(params: {
  ai: SignAi;
  runtime: Pick<Runtime, 'query'>;
  orgId: string;
  actor: Actor;
  input: SignBulkAnomalySummaryInput;
  meter: AiMeter | 'runtime';
  meterOptions?: MeterOptions | undefined;
}): Promise<SignBulkAnomalySummaryResult> {
  const { ai, runtime, orgId, actor, input } = params;
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Workspace user context required');
  }
  const language = input.language ?? 'vi';
  const source = await runtime.query<SignBulkAnomalySource>(
    'sign.bulk.anomaly_source',
    { bulkSendId: input.bulkSendId },
    { actor, orgId },
  );

  const deterministic = buildDeterministicBulkAnomalyCopy(source.counts, language);
  const buildResult = (
    aiStatus: SignBulkAnomalySummaryResult['ai'],
    copy = deterministic,
    proposedByAi = false,
  ): SignBulkAnomalySummaryResult => ({
    ai: aiStatus,
    source: proposedByAi ? 'ai' : 'deterministic',
    tainted: true,
    bulkSendId: source.bulkSendId,
    counts: source.counts,
    failureReasonGroups: source.failureReasonGroups,
    stalledRecipientIds: source.stalledRecipientIds,
    invalidRecipientIds: source.invalidRecipientIds,
    summaryText: copy.summaryText,
    suggestedNextAction: copy.suggestedNextAction,
    language,
  });

  if (input.useAi === false || !ai.reader?.summarizeBulkAnomalies || source.aiStopped) {
    return buildResult('off');
  }

  const ticket = ai.budget.take(orgId, actorRateKey(actor));
  if (!ticket.allowed) {
    return buildResult('busy');
  }

  const isAiStopped = async (): Promise<boolean> => {
    const latest = await runtime.query<SignBulkAnomalySource>(
      'sign.bulk.anomaly_source',
      { bulkSendId: input.bulkSendId },
      { actor, orgId },
    );
    return latest.aiStopped;
  };

  const baseMeter =
    params.meter === 'runtime'
      ? memberMeter(runtime as Runtime, actor, params.meterOptions ?? {})
      : params.meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: isAiStopped,
    stoppedError: () => new SignAiStoppedError(),
  });

  try {
    const runSummary = ai.reader.summarizeBulkAnomalies.bind(ai.reader);
    const aiRes = await withAiScope({ orgId, meter: guardedMeter }, () =>
      runSummary({
        title: source.title,
        deliveryMode: source.deliveryMode,
        counts: source.counts,
        failureReasonGroups: source.failureReasonGroups,
        language,
      }),
    );

    if (await isAiStopped()) {
      return buildResult('off');
    }
    if (aiRes.kind === 'none' || !aiRes.summaryText || !aiRes.suggestedNextAction) {
      return buildResult('failed');
    }
    return buildResult(
      'used',
      { summaryText: aiRes.summaryText, suggestedNextAction: aiRes.suggestedNextAction },
      true,
    );
  } catch (error: unknown) {
    if (error instanceof SignAiStoppedError) {
      return buildResult('off');
    }
    if (error instanceof AiBudgetExhaustedError) {
      return buildResult('budget');
    }
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      throw error;
    }
    console.error('[sign-ai] bulk anomaly summary failed', error instanceof Error ? error.name : typeof error);
    return buildResult('failed');
  } finally {
    ticket.release();
  }
}
