// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 44B Slice 2: Unit tests for file pre-validation, MIME security
// blocks, RBAC & immutability guards, error code extractors, portal download
// defense-in-depth, Vy-only advisor slot boundary, and VI/EN i18n parity.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROJECT_DRAWING_CODE_PATTERN as CONTRACT_DRAWING_CODE_PATTERN,
  PROJECT_DRAWING_REVISION_MAX_BYTES,
  PROJECT_DRAWING_REVISIONS_MAX_PER_DRAWING,
} from '@ludy/kernel-contract';
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  PROJECT_DRAWING_CODE_PATTERN,
  canApproveIfcRevision,
  canDeleteDrawing,
  canDeleteDrawingRevision,
  canMutateDrawing,
  canSupersedeRevision,
  canUploadDrawingRevision,
  drawingMimeShortLabel,
  drawingRevisionStatusBadgeVariant,
  drawingStatusBadgeVariant,
  effectiveCanManageDrawings,
  extractDrawingErrorCode,
  isDrawingArchivedError,
  isDrawingHasImmutableRevisionsError,
  isDrawingImageMime,
  isDrawingNumberTakenError,
  isDrawingPdfMime,
  isDrawingRevisionAlreadySupersededError,
  isDrawingRevisionCodeTakenError,
  isDrawingRevisionImmutableError,
  isDrawingRevisionLimitError,
  isDrawingRevisionStaleError,
  isDrawingStaleError,
  isValidProjectDrawingCode,
  matchesDrawingIfcFilter,
  projectDrawingRevisionDownloadPath,
  projectDrawingRevisionUploadPath,
  shortSha256,
  validateProjectDrawingRevisionFile,
} from '../src/lib/project-drawings.ts';
import { downloadProjectPortalDrawingRevision } from '../src/lib/project-portal.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      keys.push(path);
    } else if (v && typeof v === 'object') {
      keys.push(...collectLeafKeys(v as Record<string, unknown>, path));
    }
  }
  return keys.sort();
}

describe('project-drawings file validation and MIME helpers', () => {
  it('accepts PDF, PNG, JPEG, and WebP up to 25 MiB', () => {
    expect(
      validateProjectDrawingRevisionFile({
        name: 'A-101-Rev-A.pdf',
        size: 1024,
        type: 'application/pdf',
      }),
    ).toEqual({ ok: true });
    expect(
      validateProjectDrawingRevisionFile({
        name: 'plan.png',
        size: PROJECT_DRAWING_REVISION_MAX_BYTES,
        type: 'image/png',
      }),
    ).toEqual({ ok: true });
    expect(
      validateProjectDrawingRevisionFile({
        name: 'site.jpg',
        size: 512,
        type: 'image/jpeg',
      }),
    ).toEqual({ ok: true });
    expect(
      validateProjectDrawingRevisionFile({
        name: 'render.webp',
        size: 2048,
        type: 'image/webp',
      }),
    ).toEqual({ ok: true });
  });

  it('rejects empty, oversized, SVG, HTML, XML, JS, and unknown files', () => {
    expect(
      validateProjectDrawingRevisionFile({
        name: 'empty.pdf',
        size: 0,
        type: 'application/pdf',
      }),
    ).toEqual({ ok: false, reason: 'empty' });

    expect(
      validateProjectDrawingRevisionFile({
        name: 'huge.pdf',
        size: PROJECT_DRAWING_REVISION_MAX_BYTES + 1,
        type: 'application/pdf',
      }),
    ).toEqual({ ok: false, reason: 'tooLarge' });

    for (const blocked of [
      { name: 'xss.svg', size: 100, type: 'image/svg+xml' },
      { name: 'xss.html', size: 100, type: 'text/html' },
      { name: 'xss.xml', size: 100, type: 'application/xml' },
      { name: 'xss.js', size: 100, type: 'application/javascript' },
      { name: 'disguised.pdf', size: 100, type: 'image/svg+xml' },
    ]) {
      expect(validateProjectDrawingRevisionFile(blocked)).toEqual({
        ok: false,
        reason: 'blockedExtension',
      });
    }

    expect(
      validateProjectDrawingRevisionFile({
        name: 'archive.zip',
        size: 200,
        type: 'application/zip',
      }),
    ).toEqual({ ok: false, reason: 'unsupportedType' });
  });

  it('classifies MIME types and formats short SHA-256 fingerprints', () => {
    expect(isDrawingPdfMime('application/pdf')).toBe(true);
    expect(isDrawingPdfMime('image/png')).toBe(false);
    expect(isDrawingImageMime('image/png')).toBe(true);
    expect(isDrawingImageMime('image/jpeg')).toBe(true);
    expect(isDrawingImageMime('image/webp')).toBe(true);
    expect(isDrawingImageMime('image/svg+xml')).toBe(false);
    expect(drawingMimeShortLabel('application/pdf')).toBe('PDF');
    expect(drawingMimeShortLabel('image/jpeg')).toBe('JPEG');
    expect(shortSha256('abcdef0123456789ffff')).toBe('abcdef012345');
  });

  it('validates ASCII no-whitespace drawing numbers and revision codes', () => {
    expect(PROJECT_DRAWING_CODE_PATTERN).toBe(CONTRACT_DRAWING_CODE_PATTERN);
    expect(isValidProjectDrawingCode('A-101')).toBe(true);
    expect(isValidProjectDrawingCode('REV-A')).toBe(true);
    expect(isValidProjectDrawingCode('R01.2/IFC')).toBe(true);
    expect(isValidProjectDrawingCode('  REV-B  ')).toBe(true);
    expect(isValidProjectDrawingCode('')).toBe(false);
    expect(isValidProjectDrawingCode('Rev A')).toBe(false);
    expect(isValidProjectDrawingCode('Bản vẽ 1')).toBe(false);
  });
});

describe('project-drawings RBAC, lifecycle guards, and filters', () => {
  const managerActive = { canManage: true, projectStatus: 'active' as const, isTemplate: false };
  const viewerActive = { canManage: false, projectStatus: 'active' as const, isTemplate: false };
  const managerArchived = {
    canManage: true,
    projectStatus: 'archived' as const,
    isTemplate: false,
  };
  const managerTemplate = { canManage: true, projectStatus: 'active' as const, isTemplate: true };

  it('enforces read-only mode for viewers, archived projects, and templates', () => {
    expect(effectiveCanManageDrawings(managerActive)).toBe(true);
    expect(effectiveCanManageDrawings(viewerActive)).toBe(false);
    expect(effectiveCanManageDrawings(managerArchived)).toBe(false);
    expect(effectiveCanManageDrawings(managerTemplate)).toBe(false);

    expect(canMutateDrawing({ status: 'active' }, managerActive)).toBe(true);
    expect(canMutateDrawing({ status: 'archived' }, managerActive)).toBe(false);
    expect(canMutateDrawing({ status: 'active' }, viewerActive)).toBe(false);
  });

  it('enforces revision immutability and per-drawing revision cap', () => {
    const active = { status: 'active' as const };
    expect(canApproveIfcRevision(active, { status: 'draft' }, managerActive)).toBe(true);
    expect(canApproveIfcRevision(active, { status: 'in_review' }, managerActive)).toBe(true);
    expect(canApproveIfcRevision(active, { status: 'approved_ifc' }, managerActive)).toBe(false);
    expect(canApproveIfcRevision(active, { status: 'superseded' }, managerActive)).toBe(false);

    expect(canDeleteDrawingRevision(active, { status: 'draft' }, managerActive)).toBe(true);
    expect(canDeleteDrawingRevision(active, { status: 'in_review' }, managerActive)).toBe(true);
    expect(canDeleteDrawingRevision(active, { status: 'approved_ifc' }, managerActive)).toBe(false);
    expect(canDeleteDrawingRevision(active, { status: 'superseded' }, managerActive)).toBe(false);

    expect(canSupersedeRevision(active, { status: 'approved_ifc' }, managerActive)).toBe(true);
    expect(canSupersedeRevision(active, { status: 'superseded' }, managerActive)).toBe(false);

    expect(canDeleteDrawing([{ status: 'draft' }, { status: 'in_review' }], managerActive)).toBe(
      true,
    );
    expect(canDeleteDrawing([{ status: 'approved_ifc' }], managerActive)).toBe(false);
    expect(canDeleteDrawing([{ status: 'superseded' }], managerActive)).toBe(false);

    expect(
      canUploadDrawingRevision(active, PROJECT_DRAWING_REVISIONS_MAX_PER_DRAWING - 1, managerActive),
    ).toBe(true);
    expect(
      canUploadDrawingRevision(active, PROJECT_DRAWING_REVISIONS_MAX_PER_DRAWING, managerActive),
    ).toBe(false);
  });

  it('matches IFC readiness filters and badge variants', () => {
    const fakeRev = (status: 'draft' | 'in_review' | 'approved_ifc' | 'superseded') =>
      ({ status }) as never;

    const withIfc = {
      status: 'active' as const,
      currentRevision: fakeRev('approved_ifc'),
    };
    const missingIfcActive = {
      status: 'active' as const,
      currentRevision: null,
    };
    const archivedNoIfc = {
      status: 'archived' as const,
      currentRevision: null,
    };

    expect(matchesDrawingIfcFilter(withIfc, 'all')).toBe(true);
    expect(matchesDrawingIfcFilter(withIfc, 'has_ifc')).toBe(true);
    expect(matchesDrawingIfcFilter(withIfc, 'missing_ifc')).toBe(false);
    expect(matchesDrawingIfcFilter(missingIfcActive, 'has_ifc')).toBe(false);
    expect(matchesDrawingIfcFilter(missingIfcActive, 'missing_ifc')).toBe(true);
    expect(matchesDrawingIfcFilter(archivedNoIfc, 'missing_ifc')).toBe(false);

    expect(drawingStatusBadgeVariant('active')).toBe('success');
    expect(drawingStatusBadgeVariant('archived')).toBe('outline');
    expect(drawingRevisionStatusBadgeVariant('approved_ifc')).toBe('success');
    expect(drawingRevisionStatusBadgeVariant('in_review')).toBe('warning');
    expect(drawingRevisionStatusBadgeVariant('draft')).toBe('brand');
    expect(drawingRevisionStatusBadgeVariant('superseded')).toBe('outline');
  });

  it('maps domain error codes and builds URL paths cleanly', () => {
    expect(extractDrawingErrorCode({ data: { code: 'PROJECT_DRAWING_STALE' } })).toBe(
      'PROJECT_DRAWING_STALE',
    );
    expect(isDrawingStaleError({ code: 'PROJECT_DRAWING_STALE' })).toBe(true);
    expect(isDrawingRevisionStaleError({ code: 'PROJECT_DRAWING_REVISION_STALE' })).toBe(true);
    expect(isDrawingNumberTakenError({ code: 'PROJECT_DRAWING_NUMBER_TAKEN' })).toBe(true);
    expect(isDrawingArchivedError({ code: 'PROJECT_DRAWING_ARCHIVED' })).toBe(true);
    expect(
      isDrawingHasImmutableRevisionsError({ code: 'PROJECT_DRAWING_HAS_IMMUTABLE_REVISIONS' }),
    ).toBe(true);
    expect(isDrawingRevisionCodeTakenError({ code: 'PROJECT_DRAWING_REVISION_CODE_TAKEN' })).toBe(
      true,
    );
    expect(isDrawingRevisionImmutableError({ code: 'PROJECT_DRAWING_REVISION_IMMUTABLE' })).toBe(
      true,
    );
    expect(isDrawingRevisionLimitError({ code: 'PROJECT_DRAWING_REVISION_LIMIT' })).toBe(true);
    expect(
      isDrawingRevisionAlreadySupersededError({ code: 'PROJECT_DRAWING_REVISION_ALREADY_SUPERSEDED' }),
    ).toBe(true);

    expect(projectDrawingRevisionUploadPath('p1', 'd1')).toBe(
      '/api/projects/p1/drawings/d1/revisions',
    );
    expect(projectDrawingRevisionDownloadPath('r1')).toBe('/api/projects/drawings/revisions/r1');
  });
});

describe('portal drawing download helper', () => {
  const validToken = 'a'.repeat(43);

  it('rejects malformed tokens without calling fetch', async () => {
    let called = false;
    const res = await downloadProjectPortalDrawingRevision('short', 'rev-1', async () => {
      called = true;
      return new Response();
    });
    expect(called).toBe(false);
    expect(res).toEqual({ kind: 'invalidLink' });
  });

  it('blocks SVG/HTML response types as defense-in-depth and handles 401 OTP required', async () => {
    const blockedRes = await downloadProjectPortalDrawingRevision(
      validToken,
      'rev-1',
      async () =>
        new Response('<svg/>', {
          status: 200,
          headers: { 'content-type': 'image/svg+xml' },
        }),
    );
    expect(blockedRes).toEqual({
      kind: 'error',
      code: 'UNSUPPORTED_FILE_TYPE',
      message: 'Blocked content type',
    });

    const otpRes = await downloadProjectPortalDrawingRevision(
      validToken,
      'rev-1',
      async () => new Response(null, { status: 401 }),
    );
    expect(otpRes).toEqual({ kind: 'otpRequired' });
  });
});

describe('project-drawings i18n parity and Vy-only slot boundary', () => {
  it('keeps vi.ts and en.ts 100% aligned for projects.drawings and portal drawings', () => {
    expect(viMessages.projects.detail.viewDrawings).toBeTruthy();
    expect(en.projects.detail.viewDrawings).toBeTruthy();

    expect(collectLeafKeys(viMessages.projects.drawings as Record<string, unknown>)).toEqual(
      collectLeafKeys(en.projects.drawings as Record<string, unknown>),
    );
    expect(
      collectLeafKeys(viMessages.projects.portal.public.drawings as Record<string, unknown>),
    ).toEqual(collectLeafKeys(en.projects.portal.public.drawings as Record<string, unknown>));
  });

  it('reserves drawings-advisor-slot without adding coworker chat buttons', () => {
    const panelSrc = readFileSync(
      resolve(HERE, '../src/components/projects/project-drawings-panel.tsx'),
      'utf8',
    );
    expect(panelSrc).toContain('data-testid="drawings-advisor-slot"');
    expect(panelSrc).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty|Hy)/);
  });
});
