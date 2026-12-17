// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for out-of-tx Partner Pitch Deck & Company Profile Dossier orchestrator and MCP wake helper (#9552 Slice 2b):
// - Magic-byte MIME validation for PDF/DOCX/PPTX;
// - End-to-end analyzeCompanyDossier calling sandboxed apps/extract (pptx_pages_text, pdf_pages_text, docx_text),
//   zeroing binary buffers in finally, running website probe outside DB tx, and persisting via Runtime.execute();
// - Tier 2 zero-PII wakeDossierRequested dispatcher building valid engage.dossier_requested bodies.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ExtractClient } from '@ludy/extract-contract';
import {
  CRM_DOSSIER_DOCX_MIME,
  CRM_DOSSIER_PDF_MIME,
  CRM_DOSSIER_PPTX_MIME,
  CRM_DOSSIER_REQUESTED_WAKE_TYPE,
  type CrmCompanyDossier,
} from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import { analyzeCompanyDossier, classifyDossierMime } from '../src/crm-company-dossier.ts';
import type { WebsiteProbeService } from '../src/crm-enrichment-website.ts';
import { wakeDossierRequested } from '../src/mcp-wake-dossier.ts';

const PDF_BYTES = () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
const ZIP_BYTES = () => new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const ACTOR: UserActor = { type: 'user', userId: randomUUID(), aal: 'aal1' };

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
