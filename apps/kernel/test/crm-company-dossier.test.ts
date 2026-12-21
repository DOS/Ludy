// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for out-of-tx Partner Pitch Deck & Company Profile Dossier orchestrator and MCP wake helper (#9552 Slice 2b + 2c):
// - Magic-byte MIME validation for PDF/DOCX/PPTX;
// - End-to-end analyzeCompanyDossier calling sandboxed apps/extract (pptx_pages_text, pdf_pages_text, docx_text),
//   zeroing binary buffers in finally, running website probe outside DB tx, and persisting via Runtime.execute();
// - Optional Dy AI wiring via InboxReader.draftCompanyDossier under withAiScope + 'crm.company_dossier' meter & DraftBudget,
//   plus deterministic fallback on AI-off, kill-switch, preflight budget spent, refused model draft, AiBudgetExhaustedError, and transient errors;
// - Tier 2 zero-PII wakeDossierRequested dispatcher building valid engage.dossier_requested bodies.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  InboxReader,
  type AiCall,
  type AiMeter,
  type AiUsage,
} from '@ludy/agent';
import type { ExtractClient } from '@ludy/extract-contract';
import {
  CRM_DOSSIER_DOCX_MIME,
  CRM_DOSSIER_PDF_MIME,
  CRM_DOSSIER_PPTX_MIME,
  CRM_DOSSIER_REQUESTED_WAKE_TYPE,
  type CrmCompanyDossier,
} from '@ludy/kernel-contract';
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  analyzeCompanyDossier,
  classifyDossierMime,
  registerRuntimeCompanyDossierAi,
} from '../src/crm-company-dossier.ts';
import type { WebsiteProbeService } from '../src/crm-enrichment-website.ts';
import { wakeDossierRequested } from '../src/mcp-wake-dossier.ts';

const PDF_BYTES = () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
const ZIP_BYTES = () => new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const ACTOR: UserActor = { type: 'user', userId: randomUUID(), aal: 'aal1' };
const SYNTHETIC_MST_PREFIX = '990000001';
const SYNTHETIC_MST = `${SYNTHETIC_MST_PREFIX}${enterpriseCheckDigit(SYNTHETIC_MST_PREFIX)!}`;

let fakeServer: ReturnType<typeof createServer> | null = null;

afterEach(async () => {
  if (fakeServer) {
    await new Promise<void>((resolve) => fakeServer?.close(() => resolve()));
    fakeServer = null;
  }
});

async function startFakeModelServer(replyJson: string) {
  const requests: Array<{ tools?: unknown }> = [];
  fakeServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as { tools?: unknown });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-kernel-dossier',
          object: 'chat.completion',
          created: 1_700_000_000,
          model: 'test-model',
          choices: [{ index: 0, message: { role: 'assistant', content: replyJson }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 140, completion_tokens: 45, total_tokens: 185 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => fakeServer!.listen(0, '127.0.0.1', resolve));
  const addr = fakeServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { baseURL: `http://127.0.0.1:${port}/v1`, requests };
}

function makeDossierHarness(options: {
  partyId: string;
  aiStopped?: boolean;
  aiBudgetSpent?: boolean;
}) {
  const calls: string[] = [];
  let createdDossier: CrmCompanyDossier | null = null;

  const extract: ExtractClient = {
    extract: async (kind) => {
      calls.push(`extract:${kind}`);
      return {
        ok: true,
        kind: 'pptx_pages_text',
        totalPages: 2,
        pages: [
          {
            page: 1,
            text: 'Cong ty Co phan Minh Phat\nGiai phap phan mem quan ly kho B2B\nWebsite: https://minhphat.vn',
            notes: `MST: ${SYNTHETIC_MST}`,
            hidden: false,
          },
          {
            page: 2,
            text: 'Doanh thu nam 2026 uoc dat 30 ty VND',
            notes: '',
            hidden: false,
          },
        ],
      } as never;
    },
  };

  const websiteProbe: WebsiteProbeService = {
    probe: async ({ url }) => {
      calls.push(`probe:${url}`);
      return {
        normalizedUrl: 'https://minhphat.vn/',
        domain: 'minhphat.vn',
        domainStatus: 'reachable',
        httpStatus: 200,
        title: 'Minh Phat',
        siteName: 'Minh Phat',
        description: 'Nha cung cap giai phap B2B',
        logoUrl: null,
        probedAt: '2026-12-17T00:00:00.000Z',
      };
    },
  };

  const runtime = {
    query: async (name: string) => {
      calls.push(`query:${name}`);
      if (name === 'crm.dossier.access') {
        return {
          partyId: options.partyId,
          dealId: null,
          partyName: 'Cong ty Co phan Minh Phat',
          partyTaxCode: null,
          partyWebsite: null,
          taxLookupEnabled: false,
          aiStopped: options.aiStopped ?? false,
          aiBudgetSpent: options.aiBudgetSpent ?? false,
          existingDossier: null,
        };
      }
      if (name === 'crm.dossier.get' && createdDossier) {
        return createdDossier;
      }
      throw new Error(`unexpected query ${name}`);
    },
    execute: async (name: string, input: Record<string, unknown>) => {
      calls.push(`exec:${name}`);
      const id = randomUUID();
      createdDossier = {
        id,
        partyId: options.partyId,
        dealId: null,
        sourceFileId: null,
        sourceFilename: input.sourceFilename,
        status: input.status,
        deckClaims: input.deckClaims,
        publicVerified: input.publicVerified,
        unverifiedAndQuestions: input.unverifiedAndQuestions,
        createdByUserId: ACTOR.userId,
        createdAt: '2026-12-17T00:00:00.000Z',
        updatedAt: '2026-12-17T00:00:00.000Z',
      } as CrmCompanyDossier;
      return { id };
    },
  } as unknown as Runtime;

  return { calls, extract, websiteProbe, runtime };
}

describe('classifyDossierMime (#9552)', () => {
  it('verifies extension/MIME against magic bytes and rejects mismatches', () => {
    expect(classifyDossierMime('deck.pdf', CRM_DOSSIER_PDF_MIME, PDF_BYTES())).toBe(CRM_DOSSIER_PDF_MIME);
    expect(classifyDossierMime('deck.pptx', CRM_DOSSIER_PPTX_MIME, ZIP_BYTES())).toBe(CRM_DOSSIER_PPTX_MIME);
    expect(classifyDossierMime('profile.docx', CRM_DOSSIER_DOCX_MIME, ZIP_BYTES())).toBe(CRM_DOSSIER_DOCX_MIME);
    // Mismatched magic bytes rejected
    expect(classifyDossierMime('fake.pdf', CRM_DOSSIER_PDF_MIME, ZIP_BYTES())).toBeNull();
    expect(classifyDossierMime('fake.pptx', CRM_DOSSIER_PPTX_MIME, PDF_BYTES())).toBeNull();
    expect(classifyDossierMime('notes.txt', 'text/plain', PDF_BYTES())).toBeNull();
  });
});

describe('analyzeCompanyDossier (#9552)', () => {
  it('parses PPTX in sandbox, zeroes input bytes, probes website out-of-tx, and persists 3-column dossier via Runtime.execute()', async () => {
    const orgId = randomUUID();
    const partyId = randomUUID();
    const bytes = ZIP_BYTES();
    const calls: string[] = [];
    let savedInput: Record<string, unknown> | null = null;

    const extract: ExtractClient = {
      extract: async (kind) => {
        calls.push(`extract:${kind}`);
        return {
          ok: true,
          kind: 'pptx_pages_text',
          totalPages: 2,
          pages: [
            {
              page: 1,
              text: 'Cong ty Co phan Minh Phat\nWebsite: https://minhphat.vn',
              notes: 'MST: 0100109106', // mst-guard: allow synthetic checksum-valid enterprise MST to test PPTX note MST extraction
              hidden: false,
            },
            {
              page: 2,
              text: 'Doanh thu nam 2026 uoc dat 30 ty VND',
              notes: '',
              hidden: false,
            },
          ],
        } as never;
      },
    };

    const websiteProbe: WebsiteProbeService = {
      probe: async ({ url }) => {
        calls.push(`probe:${url}`);
        return {
          normalizedUrl: 'https://minhphat.vn/',
          domain: 'minhphat.vn',
          domainStatus: 'reachable',
          httpStatus: 200,
          title: 'Minh Phat',
          siteName: 'Minh Phat',
          description: 'Nha cung cap giai phap B2B',
          logoUrl: null,
          probedAt: '2026-12-17T00:00:00.000Z',
        };
      },
    };

    let createdDossier: CrmCompanyDossier | null = null;
    const runtime = {
      query: async (name: string) => {
        calls.push(`query:${name}`);
        if (name === 'crm.dossier.access') {
          return {
            partyId,
            dealId: null,
            partyName: 'Cong ty Co phan Minh Phat',
            partyTaxCode: null,
            partyWebsite: null,
            taxLookupEnabled: false,
            existingDossier: null,
          };
        }
        if (name === 'crm.dossier.get' && createdDossier) {
          return createdDossier;
        }
        throw new Error(`unexpected query ${name}`);
      },
      execute: async (name: string, input: Record<string, unknown>) => {
        calls.push(`exec:${name}`);
        savedInput = input;
        const id = randomUUID();
        createdDossier = {
          id,
          partyId,
          dealId: null,
          sourceFileId: null,
          sourceFilename: input.sourceFilename,
          status: input.status,
          deckClaims: input.deckClaims,
          publicVerified: input.publicVerified,
          unverifiedAndQuestions: input.unverifiedAndQuestions,
          createdByUserId: ACTOR.userId,
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:00:00.000Z',
        } as CrmCompanyDossier;
        return { id };
      },
    } as unknown as Runtime;

    const result = await analyzeCompanyDossier({
      runtime,
      orgId,
      actor: ACTOR,
      partyId,
      filename: 'minhphat-deck.pptx',
      mimeType: CRM_DOSSIER_PPTX_MIME,
      bytes,
      locale: 'vi',
      requestExternalResearch: false,
      extract,
      websiteProbe,
      now: () => new Date('2026-12-17T00:00:00.000Z'),
    });

    // Input bytes must be zeroed in finally.
    expect(Array.from(bytes).every((b) => b === 0)).toBe(true);
    expect(calls).toEqual([
      'query:crm.dossier.access',
      'extract:pptx_pages_text',
      'probe:https://minhphat.vn',
      'exec:crm.dossier.create',
      'query:crm.dossier.get',
    ]);
    expect(savedInput).not.toBeNull();
    expect(result.deckClaims.identifiers.taxCodes[0]?.value).toBe('0100109106'); // mst-guard: allow synthetic checksum-valid enterprise MST to test PPTX note MST extraction
    expect(result.publicVerified.mst?.status).toBe('disabled');
    expect(result.publicVerified.website?.status).toBe('reachable');
    expect(result.unverifiedAndQuestions.gaps.some((g) => g.code === 'revenue_unverified')).toBe(true);
  });

  it('invokes InboxReader.draftCompanyDossier under withAiScope + crm.company_dossier meter when AI is enabled via runtime registry', async () => {
    const orgId = randomUUID();
    const partyId = randomUUID();
    const bytes = ZIP_BYTES();
    const { extract, websiteProbe, runtime } = makeDossierHarness({ partyId });
    const { baseURL, requests } = await startFakeModelServer(
      JSON.stringify({
        claims: [
          { page: 1, topic: 'product', quote: 'Giai phap phan mem quan ly kho B2B' },
          { page: 2, topic: 'other', quote: 'Doanh thu nam 2026 uoc dat 30 ty VND' },
        ],
        questions: [
          { topic: 'customers', text: 'Nhung khach hang doanh nghiep nao dang van hanh he thong kho nay?' },
        ],
      }),
    );

    const admitted: AiCall[] = [];
    const recorded: Array<{ call: AiCall; usage: AiUsage }> = [];
    const meter: AiMeter = {
      admit: async (call) => {
        admitted.push(call);
      },
      record: async (call, usage) => {
        recorded.push({ call, usage });
      },
    };
    const reader = new InboxReader({ baseURL, apiKey: 'test-key', model: 'test-model', maxRetries: 0 });
    registerRuntimeCompanyDossierAi(runtime, {
      reader: { draftCompanyDossier: reader.draftCompanyDossier.bind(reader) },
      meter: () => meter,
      budget: new DraftBudget(),
    });

    const result = await analyzeCompanyDossier({
      runtime,
      orgId,
      actor: ACTOR,
      partyId,
      filename: 'minhphat-deck.pptx',
      mimeType: CRM_DOSSIER_PPTX_MIME,
      bytes,
      locale: 'vi',
      requestExternalResearch: false,
      extract,
      websiteProbe,
      now: () => new Date('2026-12-17T00:00:00.000Z'),
    });

    expect(Array.from(bytes).every((b) => b === 0)).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.tools).toBeUndefined();
    expect(admitted).toEqual([{ feature: 'crm.company_dossier', module: 'crm', orgId, agentId: null, memberRunId: null }]);
    expect(recorded).toEqual([{ call: admitted[0], usage: { inputTokens: 140, outputTokens: 45 } }]);
    expect(result.deckClaims.source).toBe('model');
    expect(result.deckClaims.detectedCompanyName).toBe('Cong ty Co phan Minh Phat');
    expect(result.deckClaims.identifiers.taxCodes[0]?.value).toBe(SYNTHETIC_MST);
    expect(result.deckClaims.identifiers.websites[0]?.url).toBe('https://minhphat.vn');
    expect(result.deckClaims.claims).toEqual([
      {
        page: 1,
        topic: 'product',
        quote: 'Giai phap phan mem quan ly kho B2B',
        basis: 'self_reported',
        needsVerification: false,
      },
      {
        page: 2,
        topic: 'revenue',
        quote: 'Doanh thu nam 2026 uoc dat 30 ty VND',
        basis: 'self_reported',
        needsVerification: true,
      },
    ]);
    expect(result.unverifiedAndQuestions.gaps.some((g) => g.code === 'revenue_unverified')).toBe(true);
    expect(
      result.unverifiedAndQuestions.questions.some(
        (q) => q.text === 'Nhung khach hang doanh nghiep nao dang van hanh he thong kho nay?',
      ),
    ).toBe(true);
    expect(result.unverifiedAndQuestions.smeDisclosure.length).toBeGreaterThan(20);
  });

  it.each([
    ['AI kill-switch active', { aiStopped: true, aiBudgetSpent: false }],
    ['preflight AI budget spent', { aiStopped: false, aiBudgetSpent: true }],
  ])('skips model call and uses deterministic draft when %s', async (_label, flags) => {
    const orgId = randomUUID();
    const partyId = randomUUID();
    const { extract, websiteProbe, runtime } = makeDossierHarness({ partyId, ...flags });
    let modelCalls = 0;

    const result = await analyzeCompanyDossier({
      runtime,
      orgId,
      actor: ACTOR,
      partyId,
      filename: 'minhphat-deck.pptx',
      mimeType: CRM_DOSSIER_PPTX_MIME,
      bytes: ZIP_BYTES(),
      locale: 'vi',
      requestExternalResearch: false,
      extract,
      websiteProbe,
      ai: {
        reader: {
          draftCompanyDossier: async () => {
            modelCalls += 1;
            throw new Error('should not be called');
          },
        },
        budget: new DraftBudget(),
      },
      now: () => new Date('2026-12-17T00:00:00.000Z'),
    });

    expect(modelCalls).toBe(0);
    expect(result.deckClaims.source).toBe('deterministic');
    expect(result.deckClaims.claims.length).toBeGreaterThan(0);
    expect(result.unverifiedAndQuestions.gaps.some((g) => g.code === 'revenue_unverified')).toBe(true);
  });

  it('falls back cleanly to deterministic draft when model output is refused by verifyCompanyDossier', async () => {
    const orgId = randomUUID();
    const partyId = randomUUID();
    const { extract, websiteProbe, runtime } = makeDossierHarness({ partyId });
    const { baseURL } = await startFakeModelServer(
      JSON.stringify({
        claims: [{ page: 2, topic: 'revenue', quote: 'Doanh thu nam 2026 dat 999 ty VND' }],
        questions: [],
      }),
    );

    const meter: AiMeter = {
      admit: async () => undefined,
      record: async () => undefined,
    };
    const reader = new InboxReader({ baseURL, apiKey: 'test-key', model: 'test-model', maxRetries: 0 });

    const result = await analyzeCompanyDossier({
      runtime,
      orgId,
      actor: ACTOR,
      partyId,
      filename: 'minhphat-deck.pptx',
      mimeType: CRM_DOSSIER_PPTX_MIME,
      bytes: ZIP_BYTES(),
      locale: 'vi',
      requestExternalResearch: false,
      extract,
      websiteProbe,
      ai: {
        reader: { draftCompanyDossier: reader.draftCompanyDossier.bind(reader) },
        meter: () => meter,
        budget: new DraftBudget(),
      },
      now: () => new Date('2026-12-17T00:00:00.000Z'),
    });

    expect(result.deckClaims.source).toBe('deterministic');
    expect(JSON.stringify(result)).not.toContain('999 ty');
    expect(result.deckClaims.claims.some((c) => c.quote === 'Doanh thu nam 2026 uoc dat 30 ty VND')).toBe(true);
  });

  it('falls back cleanly and refunds DraftBudget ticket on AiBudgetExhaustedError', async () => {
    const orgId = randomUUID();
    const partyId = randomUUID();
    const { extract, websiteProbe, runtime } = makeDossierHarness({ partyId });
    const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('org', '2027-01-01T00:00:00.000Z');
      },
      record: async () => undefined,
    };
    const reader = new InboxReader({ baseURL: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm', maxRetries: 0 });

    const result = await analyzeCompanyDossier({
      runtime,
      orgId,
      actor: ACTOR,
      partyId,
      filename: 'minhphat-deck.pptx',
      mimeType: CRM_DOSSIER_PPTX_MIME,
      bytes: ZIP_BYTES(),
      locale: 'vi',
      requestExternalResearch: false,
      extract,
      websiteProbe,
      ai: {
        reader: { draftCompanyDossier: reader.draftCompanyDossier.bind(reader) },
        meter: () => exhaustedMeter,
        budget,
      },
      now: () => new Date('2026-12-17T00:00:00.000Z'),
    });

    expect(result.deckClaims.source).toBe('deterministic');
    expect(result.deckClaims.claims.length).toBeGreaterThan(0);
    // Ticket must have been refunded and released so the 1/min slot is still available.
    const nextTicket = budget.take(orgId, ACTOR.userId);
    expect(nextTicket.allowed).toBe(true);
    if (nextTicket.allowed) nextTicket.release();
  });

  it('falls back cleanly to deterministic draft when draftCompanyDossier throws a transient error', async () => {
    const orgId = randomUUID();
    const partyId = randomUUID();
    const { extract, websiteProbe, runtime } = makeDossierHarness({ partyId });

    const result = await analyzeCompanyDossier({
      runtime,
      orgId,
      actor: ACTOR,
      partyId,
      filename: 'minhphat-deck.pptx',
      mimeType: CRM_DOSSIER_PPTX_MIME,
      bytes: ZIP_BYTES(),
      locale: 'vi',
      requestExternalResearch: false,
      extract,
      websiteProbe,
      ai: {
        reader: {
          draftCompanyDossier: async () => {
            throw new Error('upstream_timeout');
          },
        },
        budget: new DraftBudget(),
      },
      now: () => new Date('2026-12-17T00:00:00.000Z'),
    });

    expect(result.deckClaims.source).toBe('deterministic');
    expect(result.deckClaims.claims.length).toBeGreaterThan(0);
  });

  it('replays the winning dossier via crm.dossier.access when concurrent idempotencyKey retry hits IDEMPOTENCY_MISMATCH', async () => {
    const orgId = randomUUID();
    const partyId = randomUUID();
    const winningDossierId = randomUUID();
    const winningDossier: CrmCompanyDossier = {
      id: winningDossierId,
      partyId,
      dealId: null,
      sourceFileId: null,
      sourceFilename: 'minhphat-deck.pptx',
      status: 'ready',
      deckClaims: {
        source: 'deterministic',
        pagesRead: 2,
        totalPages: 2,
        truncated: false,
        detectedCompanyName: 'Cong ty Co phan Minh Phat',
        claims: [],
        identifiers: { taxCodes: [], websites: [] },
      },
      publicVerified: { mst: null, website: null, mcpResearch: [] },
      unverifiedAndQuestions: {
        gaps: [],
        questions: [],
        smeDisclosure: 'Unlisted Vietnam SME notice',
      },
      createdByUserId: ACTOR.userId,
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:00.000Z',
    };
    const { extract, websiteProbe } = makeDossierHarness({ partyId });
    let accessCount = 0;
    const runtime = {
      query: async (name: string) => {
        if (name === 'crm.dossier.access') {
          accessCount += 1;
          return {
            partyId,
            dealId: null,
            partyName: 'Cong ty Co phan Minh Phat',
            partyTaxCode: null,
            partyWebsite: null,
            taxLookupEnabled: false,
            aiStopped: false,
            aiBudgetSpent: false,
            existingDossier: accessCount >= 2 ? winningDossier : null,
          };
        }
        throw new Error(`unexpected query ${name}`);
      },
      execute: async (name: string) => {
        if (name === 'crm.dossier.create') {
          throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Payload hash differs from winning concurrent retry');
        }
        throw new Error(`unexpected execute ${name}`);
      },
    } as unknown as Runtime;

    const result = await analyzeCompanyDossier({
      runtime,
      orgId,
      actor: ACTOR,
      partyId,
      filename: 'minhphat-deck.pptx',
      mimeType: CRM_DOSSIER_PPTX_MIME,
      bytes: ZIP_BYTES(),
      locale: 'vi',
      requestExternalResearch: false,
      idempotencyKey: 'dossier-idem-concurrent-001',
      extract,
      websiteProbe,
      now: () => new Date('2026-12-17T00:00:00.000Z'),
    });

    expect(accessCount).toBe(2);
    expect(result.id).toBe(winningDossierId);
  });
});

describe('wakeDossierRequested (#9552)', () => {
  it('enqueues zero-PII engage.dossier_requested deliveries for eligible company grants', async () => {
    const orgId = randomUUID();
    const eventId = randomUUID();
    const dossierId = randomUUID();
    const grantId = randomUUID();
    const enqueued: Array<{ type: string; body: Record<string, unknown> }> = [];
    const sent: Array<{ orgId: string; id: string }> = [];

    const runtime = {
      execute: async (name: string, input: Record<string, unknown>) => {
        if (name === 'crm.dossier.wake_targets') {
          return { dossierId, requestedOn: '2026-12-17', grants: [grantId], dropped: false };
        }
        if (name === 'kernel.mcp.wake.enqueue') {
          enqueued.push({
            type: input.type as string,
            body: input.body as Record<string, unknown>,
          });
          return { stored: true };
        }
        throw new Error(`unexpected command ${name}`);
      },
    } as unknown as Runtime;

    const done = await wakeDossierRequested(
      {
        runtime,
        send: async (job) => {
          sent.push(job);
        },
        now: () => new Date('2026-12-17T05:00:00.000Z'),
      },
      { orgId, eventId },
    );

    expect(done).toEqual({ dropped: false, stored: 1, handedOver: 1 });
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.type).toBe(CRM_DOSSIER_REQUESTED_WAKE_TYPE);
    expect(enqueued[0]!.body.data).toEqual({ dossier_id: dossierId, requested_on: '2026-12-17' });
    expect(sent).toHaveLength(1);
  });
});
