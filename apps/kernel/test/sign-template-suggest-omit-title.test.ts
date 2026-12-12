// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration tests for Vy template field suggestions (sign.template.suggest_fields, #8426):
// with omitTitle the model gets a neutral title, never the saved template title (which can carry the
// counterparty's name after save-as-template); without it the title still flows as before.
import { describe, expect, it, vi } from 'vitest';
import type { AiMeter, SignTemplateFormSuggestAiResult, SignTemplateFormSuggestRequest } from '@ludy/agent';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { neutralSignTemplateSuggestTitle, suggestSignTemplateFields, type SignAi } from '../src/sign-ai.ts';

const ORG_ID = '0198f3a2-7b1c-7d2e-8f3a-123456789101';
const USER_ID = '0198f3a2-7b1c-7d2e-8f3a-123456789102';
const TEMPLATE_ID = '0198f3a2-7b1c-7d2e-8f3a-123456789103';
const ACTOR: UserActor = { type: 'user', userId: USER_ID, aal: 'aal1' };
const SAVED_TITLE = 'Hợp đồng dịch vụ với Công ty TNHH Minh Anh (mẫu)';

const NOOP_METER: AiMeter = {
  async admit() {},
  async record() {},
};

function makeRuntime(): Pick<Runtime, 'query'> {
  return {
    query: vi.fn(async (name: string) => {
      if (name === 'sign.template.ai_source') {
        return {
          templateId: TEMPLATE_ID,
          title: SAVED_TITLE,
          status: 'draft',
          inspectStatus: 'passed',
          pageCount: 1,
          pageDimensions: null,
          roles: [],
          aiStopped: false,
        };
      }
      throw new Error(`Unexpected query: ${name}`);
    }) as Runtime['query'],
  };
}

function makeAi() {
  const suggest = vi.fn(
    async (_request: SignTemplateFormSuggestRequest): Promise<SignTemplateFormSuggestAiResult> => ({
      kind: 'suggested',
      code: 'OK',
      proposedByAi: true,
      fields: [
        {
          fieldKey: 'sign_b',
          fieldType: 'signature',
          pageNumber: 1,
          xNorm: 0.1,
          yNorm: 0.8,
          wNorm: 0.25,
          hNorm: 0.06,
          label: 'Chữ ký',
          required: true,
          confidence: 0.9,
          proposedByAi: true,
        },
      ],
    }),
  );
  const ai = {
    reader: { suggestTemplateFormFields: suggest },
    budget: new DraftBudget(),
  } as unknown as SignAi;
  return { ai, suggest };
}

describe('suggestSignTemplateFields omitTitle (#8426)', () => {
  it('sends a neutral title to the model when omitTitle is true', async () => {
    const { ai, suggest } = makeAi();
    const res = await suggestSignTemplateFields({
      ai,
      runtime: makeRuntime(),
      orgId: ORG_ID,
      actor: ACTOR,
      input: { templateId: TEMPLATE_ID, language: 'vi', omitTitle: true },
      meter: NOOP_METER,
    });
    expect(res.ai).toBe('used');
    expect(suggest).toHaveBeenCalledTimes(1);
    const request = suggest.mock.calls[0]![0];
    expect(request.templateTitle).toBe(neutralSignTemplateSuggestTitle('vi'));
    expect(JSON.stringify(request)).not.toContain('Minh Anh');
  });

  it('uses the English neutral title for English requests', async () => {
    const { ai, suggest } = makeAi();
    await suggestSignTemplateFields({
      ai,
      runtime: makeRuntime(),
      orgId: ORG_ID,
      actor: ACTOR,
      input: { templateId: TEMPLATE_ID, language: 'en', omitTitle: true },
      meter: NOOP_METER,
    });
    expect(suggest.mock.calls[0]![0].templateTitle).toBe('Signing template');
  });

  it('keeps the saved template title for other callers', async () => {
    const { ai, suggest } = makeAi();
    await suggestSignTemplateFields({
      ai,
      runtime: makeRuntime(),
      orgId: ORG_ID,
      actor: ACTOR,
      input: { templateId: TEMPLATE_ID, language: 'vi' },
      meter: NOOP_METER,
    });
    expect(suggest.mock.calls[0]![0].templateTitle).toBe(SAVED_TITLE);
  });
});
