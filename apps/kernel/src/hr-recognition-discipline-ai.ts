// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Stage 11D (#6516, S11-4) Ly coworker (`hr.recognition_discipline_summary`):
// pseudonymized (P1) recognition note & Labor Code Arts. 122-126 procedural checklist helper.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PayrollPromptLeakError,
  buildDeterministicRecognitionDisciplineSummary,
  withAiScope,
  type AiMeter,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrRecognitionDisciplineAiState,
  HrRecognitionDisciplineSummaryAsk,
  HrRecognitionDisciplineSummaryResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrRecognitionDisciplineAiSource } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrRecognitionDisciplineAi {
  reader: Partial<Pick<InboxReader, 'hrRecognitionDisciplineSummary'>> | null;
  budget: DraftBudget;
}

export interface HrRecognitionDisciplinePorts {
  readSource: (input: HrRecognitionDisciplineSummaryAsk) => Promise<HrRecognitionDisciplineAiSource>;
  recordAudit: (input: {
    employeeId: string;
    mode: HrRecognitionDisciplineSummaryAsk['mode'];
    aiStatus: HrRecognitionDisciplineAiState;
    recordCount: number;
  }) => Promise<unknown>;
  isAiStopped: () => Promise<boolean>;
}

export function hrRecognitionDisciplineAi(
  reader: HrRecognitionDisciplineAi['reader'],
  budget: DraftBudget,
): HrRecognitionDisciplineAi {
  return { reader, budget };
}

class HrRecognitionDisciplineAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrRecognitionDisciplineAiStoppedError';
  }
}

export async function summarizeEmployeeRecognitionDiscipline(
  ai: HrRecognitionDisciplineAi,
  ports: HrRecognitionDisciplinePorts,
  runtime: Pick<Runtime, 'execute' | 'query'>,
  orgId: string,
  actor: Actor,
  input: HrRecognitionDisciplineSummaryAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrRecognitionDisciplineSummaryResult> {
  if (actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ thành viên đã đăng nhập mới tạo được tóm tắt khen thưởng hoặc kiểm tra thủ tục kỷ luật',
    );
  }

  const lang = input.language ?? 'vi';
  const source = await ports.readSource(input);
  const deterministic = buildDeterministicRecognitionDisciplineSummary(
    {
      mode: source.mode,
      todayVn: source.todayVn,
      disciplineForm: source.disciplineForm,
      issuedOn: source.issuedOn,
      hearingHeldOn: source.hearingHeldOn,
      expungedAfterOn: source.expungedAfterOn,
      recognitionCount: source.recognitionCount,
      kudosCount: source.kudosCount,
      activeDisciplineCount: source.activeDisciplineCount,
      expungedDisciplineCount: source.expungedDisciplineCount,
      recentPositiveTitles: source.recentPositiveTitles,
    },
    lang,
  );

  const totalRecordCount =
    source.recognitionCount +
    source.kudosCount +
    source.activeDisciplineCount +
    source.expungedDisciplineCount;

  const finish = async (
    status: HrRecognitionDisciplineAiState,
    summary: string | null,
    checklist: string[] | null,
  ): Promise<HrRecognitionDisciplineSummaryResult> => {
    await ports
      .recordAudit({
        employeeId: source.employeeId,
        mode: source.mode,
        aiStatus: status,
        recordCount: totalRecordCount,
      })
      .catch((error: unknown) => {
        console.error(
          '[hr-recognition-discipline-ai] summary audit write failed',
          error instanceof Error ? error.name : typeof error,
        );
      });
    return {
      status,
      tainted: true,
      mode: source.mode,
      summary: summary ?? deterministic.summary,
      checklist: checklist && checklist.length > 0 ? checklist : deterministic.checklist,
      deterministicSummary: deterministic.summary,
      deterministicChecklist: deterministic.checklist,
      expungedAfterOn: source.expungedAfterOn,
    };
  };

  const reader = ai.reader;
  const ask = reader?.hrRecognitionDisciplineSummary;
  if (!reader || !ask || source.aiStopped) {
    return finish('off', null, null);
  }
  if (source.aiBudgetSpent) {
    return finish('budget', null, null);
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('busy', null, null);
  }

  const baseMeter =
    meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
  const guardedMeter = guardAiMeter(baseMeter, {
    isStopped: () => ports.isAiStopped(),
    stoppedError: () => new HrRecognitionDisciplineAiStoppedError(),
    checkStoppedAfterAdmit: true,
    onAdmitRejected: () => ticket.refund?.(),
  });

  try {
    const out = await withAiScope({ orgId, meter: guardedMeter }, () =>
      ask.call(
        reader,
        {
          language: lang,
          todayVn: source.todayVn,
          mode: source.mode,
          departmentName: source.departmentName,
          jobTitle: source.jobTitle,
          employeeStatus: source.employeeStatus,
          disciplineForm: source.disciplineForm,
          issuedOn: source.issuedOn,
          hearingHeldOn: source.hearingHeldOn,
          expungedAfterOn: source.expungedAfterOn,
          recognitionCount: source.recognitionCount,
          kudosCount: source.kudosCount,
          activeDisciplineCount: source.activeDisciplineCount,
          expungedDisciplineCount: source.expungedDisciplineCount,
          recentPositiveTitles: source.recentPositiveTitles,
          recentDisciplineForms: source.recentDisciplineForms,
        },
        {
          forbidden: source.forbiddenNames,
        },
      ),
    );

    if (await ports.isAiStopped()) {
      throw new HrRecognitionDisciplineAiStoppedError();
    }

    if (!out.ai.ok || !out.summary) {
      if (out.ai.reason === 'budget') return finish('budget', null, null);
      if (out.ai.reason === 'rate_limited') return finish('busy', null, null);
      if (out.ai.reason === 'off') return finish('off', null, null);
      return finish('failed', null, null);
    }

    return finish('used', out.summary, out.checklist);
  } catch (error: unknown) {
    if (error instanceof HrRecognitionDisciplineAiStoppedError) {
      return finish('off', null, null);
    }
    if (error instanceof PayrollPromptLeakError) {
      ticket.refund?.();
      return finish('failed', null, null);
    }
    if (error instanceof AiBudgetExhaustedError) {
      return finish('budget', null, null);
    }
    if (error instanceof AiMeterMissingError) {
      ticket.refund?.();
      throw error;
    }
    if (error instanceof DomainError && (error.status === 401 || error.status === 403 || error.status === 404)) {
      throw error;
    }
    if (error instanceof DomainError && error.code === 'AI_BUDGET_EXHAUSTED') {
      return finish('budget', null, null);
    }
    if (error instanceof DomainError && (error.code === 'RATE_LIMITED' || error.status === 429)) {
      return finish('busy', null, null);
    }
    console.error(
      '[hr-recognition-discipline-ai] summary failed',
      error instanceof Error ? error.name : typeof error,
    );
    return finish('failed', null, null);
  } finally {
    ticket.release();
  }
}
