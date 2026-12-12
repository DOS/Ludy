// SPDX-License-Identifier: AGPL-3.0-only
// 1-Click Multi-File Vietnamese SME Contract Bundle Starter Gallery (Slice 53, #8069).
import { useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import { ErrorText } from '../ui.tsx';
import { errorMessage, queryClient } from '../../lib/api.ts';
import { SIGN_PACKET_MAX_BYTES, signApi, uploadSignPdf } from '../../lib/sign-api.ts';
import {
  SIGN_STARTER_BUNDLES,
  buildBundleDocDraftVariables,
  buildBundleDraftEnvelopeFields,
  buildBundleTemplateFields,
  buildBundleTemplateRoles,
  validateBundleTotalBytes,
  type SignStarterBundleDef,
  type SignStarterBundleId,
} from '../../lib/sign-starter-bundles.ts';
import { base64ToPdfBytes, buildOfflineStarterContractPdfBytes } from '../../lib/sign-starter-pdf.ts';
import { toast } from '../../lib/toast.ts';
import { SignBundleComposerDialog } from './sign-bundle-composer-dialog.tsx';

interface SignBundleStarterGalleryProps {
  /** Only writers (owner/admin/member) can create bundle templates or drafts. Defaults to true. */
  canWrite?: boolean | undefined;
  /** Organization display name used to prefill Party A in rendered starter PDFs. */
  orgName?: string | null | undefined;
  /** Compact padding when shown above an existing template list. */
  compact?: boolean | undefined;
  /** Render a collapsible header toggle. */
  collapsible?: boolean | undefined;
  /** Initial expanded state when `collapsible` is true. */
  defaultExpanded?: boolean | undefined;
  /** Called after a multi-file draft template is created. */
  onTemplateCreated?: ((templateId: string, bundleId: SignStarterBundleId) => void | Promise<void>) | undefined;
  /** Called after a multi-file draft envelope is created so caller can navigate to it. */
  onDraftCreated?: ((envelopeId: string, bundleId: SignStarterBundleId) => void | Promise<void>) | undefined;
  /** Optional test ID override for the root section. */
  testId?: string | undefined;
}

interface RenderedBundleDoc {
  readonly docLabel: string;
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly pageCount: number;
}

interface UploadedBundleDoc {
  readonly docLabel: string;
  readonly fileId: string;
  readonly pageCount: number;
}

type BundleActionMode = 'template' | 'draft';

async function renderBundleDocuments(
  bundle: SignStarterBundleDef,
  opts: { isVi: boolean; orgName?: string | null | undefined },
): Promise<RenderedBundleDoc[]> {
  const renderedDocs: RenderedBundleDoc[] = [];
  for (let idx = 0; idx < bundle.documents.length; idx += 1) {
    const doc = bundle.documents[idx]!;
    const docLabel = opts.isVi ? doc.labelVi : doc.labelEn;
    const variables = buildBundleDocDraftVariables(doc, {
      isVi: opts.isVi,
      orgName: opts.orgName,
    });
    try {
      const rendered = await signApi.renderStarterContractPdf(variables);
      renderedDocs.push({
        docLabel,
        filename: rendered.filename,
        bytes: base64ToPdfBytes(rendered.pdfBase64),
        pageCount: Math.max(1, rendered.pageCount),
      });
    } catch {
      const fallbackFilename = `${doc.kind.replace(/_/g, '-')}-${idx + 1}.pdf`;
      renderedDocs.push({
        docLabel,
        filename: fallbackFilename,
        bytes: buildOfflineStarterContractPdfBytes(variables),
        pageCount: 1,
      });
    }
  }
  return renderedDocs;
}

async function uploadRenderedBundleDocs(renderedDocs: readonly RenderedBundleDoc[]): Promise<UploadedBundleDoc[]> {
  const uploadedDocs: UploadedBundleDoc[] = [];
  for (const doc of renderedDocs) {
    const copy = new Uint8Array(doc.bytes.byteLength);
    copy.set(doc.bytes);
    const pdfFile = new File([copy], doc.filename, { type: 'application/pdf' });
    const uploaded = await uploadSignPdf(pdfFile);
    uploadedDocs.push({
      docLabel: doc.docLabel,
      fileId: uploaded.fileId,
      pageCount: doc.pageCount,
    });
  }
  return uploadedDocs;
}

export function SignBundleStarterGallery({
  canWrite = true,
  orgName,
  compact = false,
  collapsible = false,
  defaultExpanded = true,
  onTemplateCreated,
  onDraftCreated,
  testId = 'sign-bundle-starter-gallery',
}: SignBundleStarterGalleryProps) {
  const t = useTranslations('sign.bundleStarters');
  const tComposer = useTranslations('sign.bundleComposer');
  const locale = useLocale();
  const isVi = locale.toLowerCase().startsWith('vi');
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [composerOpen, setComposerOpen] = useState(false);
  const [activeAction, setActiveAction] = useState<{
    bundleId: SignStarterBundleId;
    mode: BundleActionMode;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const busyRef = useRef(false);

  const runBundleAction = async (bundle: SignStarterBundleDef, mode: BundleActionMode) => {
    if (!canWrite || busyRef.current) return;
    busyRef.current = true;
    setActionError(null);
    setActiveAction({ bundleId: bundle.id, mode });

    try {
      const renderedDocs = await renderBundleDocuments(bundle, { isVi, orgName });
      const sizeCheck = validateBundleTotalBytes(
        renderedDocs.map((d) => d.bytes.byteLength),
        SIGN_PACKET_MAX_BYTES,
      );
      if (!sizeCheck.ok) {
        const msg = t('sizeLimitExceeded', { maxMb: '25' });
        setActionError(msg);
        toast(msg, 'error');
        return;
      }

      const uploadedDocs = await uploadRenderedBundleDocs(renderedDocs);
      const firstDoc = uploadedDocs[0];
      if (!firstDoc) {
        throw new Error('EMPTY_BUNDLE_DOCUMENTS');
      }

      const bundleTitle = isVi ? bundle.titleVi : bundle.titleEn;
      const bundleDescription = isVi ? bundle.descriptionVi : bundle.descriptionEn;

      if (mode === 'template') {
        // Keep template in draft status while background PDF inspection runs; never promote to active immediately.
        const created = await signApi.createTemplate({
          title: bundleTitle,
          description: bundleDescription,
          routingMode: 'parallel',
          sourceFileId: firstDoc.fileId,
          copyRolesAndFields: false,
          status: 'draft',
        });

        for (let idx = 1; idx < uploadedDocs.length; idx += 1) {
          const doc = uploadedDocs[idx]!;
          await signApi.addTemplateDocument({
            templateId: created.templateId,
            sourceFileId: doc.fileId,
            title: doc.docLabel,
          });
        }

        await signApi.setTemplateRoles(created.templateId, buildBundleTemplateRoles(bundle, isVi), 'parallel');
        await signApi.setTemplateFields(
          created.templateId,
          buildBundleTemplateFields(
            uploadedDocs.map((doc, idx) => ({ docIndex: idx + 1, pageNumber: doc.pageCount })),
            isVi,
          ),
        );

        await queryClient.invalidateQueries({ queryKey: ['sign', 'templates'] });
        toast(
          t('templateCreatedToast', {
            title: bundleTitle,
            docs: String(uploadedDocs.length),
          }),
        );
        await onTemplateCreated?.(created.templateId, bundle.id);
        return;
      }

      const createdEnvelope = await signApi.createEnvelope({
        title: bundleTitle,
        routingMode: 'parallel',
        sourceFileId: firstDoc.fileId,
      });

      const docTargets: Array<{ documentId: string | null; docIndex: number; pageNumber: number }> = [
        { documentId: null, docIndex: 1, pageNumber: firstDoc.pageCount },
      ];
      for (let idx = 1; idx < uploadedDocs.length; idx += 1) {
        const doc = uploadedDocs[idx]!;
        const added = await signApi.addEnvelopeDocument({
          envelopeId: createdEnvelope.envelopeId,
          sourceFileId: doc.fileId,
          title: doc.docLabel,
        });
        docTargets.push({
          documentId: added.documentId,
          docIndex: idx + 1,
          pageNumber: doc.pageCount,
        });
      }

      const partyALabel = isVi ? bundle.partyALabelVi : bundle.partyALabelEn;
      const partyBLabel = isVi ? bundle.partyBLabelVi : bundle.partyBLabelEn;
      const partyAName = orgName?.trim() || partyALabel;

      const partyASigner = await signApi.addSigner({
        envelopeId: createdEnvelope.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: partyALabel,
        name: partyAName.slice(0, 200),
        deliveryMode: 'link',
        requireEmailOtp: false,
      });
      const partyBSigner = await signApi.addSigner({
        envelopeId: createdEnvelope.envelopeId,
        routingOrder: 2,
        signerRole: 'signer',
        roleLabel: partyBLabel,
        name: partyBLabel.slice(0, 200),
        deliveryMode: 'link',
        requireEmailOtp: false,
      });

      await signApi.setFields(
        createdEnvelope.envelopeId,
        buildBundleDraftEnvelopeFields(
          docTargets,
          { partyASignerId: partyASigner.signerId, partyBSignerId: partyBSigner.signerId },
          isVi,
        ),
      );

      await queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
      toast(
        t('draftCreatedToast', {
          title: bundleTitle,
          docs: String(uploadedDocs.length),
        }),
      );
      await onDraftCreated?.(createdEnvelope.envelopeId, bundle.id);
    } catch (err) {
      const msg = errorMessage(err);
      setActionError(msg);
      toast(msg, 'error');
    } finally {
      busyRef.current = false;
      setActiveAction(null);
    }
  };

  const isBusy = activeAction !== null;

  return (
    <section
      className={cn(
        'w-full min-w-0 rounded-xl border border-border bg-card',
        compact ? 'p-3' : 'p-3.5 sm:p-4',
      )}
      data-testid={testId}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="truncate text-sm font-semibold text-foreground">{t('title')}</h2>
          <Badge variant="secondary">{t('countBadge', { count: String(SIGN_STARTER_BUNDLES.length) })}</Badge>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canWrite && (!collapsible || expanded) ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 shrink-0"
              disabled={isBusy}
              onClick={() => setComposerOpen(true)}
              data-testid="bundle-composer-open-btn"
            >
              {tComposer('openButton')}
            </Button>
          ) : null}

          {collapsible ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 shrink-0 md:min-h-0"
              aria-expanded={expanded}
              onClick={() => setExpanded((prev) => !prev)}
              data-testid={`${testId}-toggle`}
            >
              {expanded ? t('collapseButton') : t('expandButton')}
            </Button>
          ) : null}
        </div>
      </div>

      {actionError ? (
        <div className="mt-2.5" data-testid={`${testId}-error`}>
          <ErrorText>{actionError}</ErrorText>
        </div>
      ) : null}

      {!collapsible || expanded ? (
        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
          {SIGN_STARTER_BUNDLES.map((bundle) => {
            const title = isVi ? bundle.titleVi : bundle.titleEn;
            const description = isVi ? bundle.descriptionVi : bundle.descriptionEn;
            const isCreatingTemplate =
              activeAction?.bundleId === bundle.id && activeAction.mode === 'template';
            const isCreatingDraft =
              activeAction?.bundleId === bundle.id && activeAction.mode === 'draft';

            return (
              <Card
                key={bundle.id}
                className="flex min-w-0 flex-col justify-between border-border bg-background"
                data-testid={`bundle-starter-card-${bundle.id}`}
              >
                <CardHeader className="space-y-1.5 p-3 pb-2">
                  <div className="flex items-start justify-between gap-2">
                    <CardTitle className="min-w-0 flex-1 text-sm font-semibold text-foreground">
                      {title}
                    </CardTitle>
                    <Badge variant="outline" className="shrink-0 text-xs">
                      {t('docCountBadge', { count: String(bundle.documents.length) })}
                    </Badge>
                  </div>
                  <CardDescription className="line-clamp-2 text-xs text-muted-foreground">
                    {description}
                  </CardDescription>
                  <div className="flex flex-wrap gap-1 pt-0.5" data-testid={`bundle-starter-files-${bundle.id}`}>
                    {bundle.documents.map((doc) => (
                      <Badge
                        key={`${bundle.id}-${doc.kind}`}
                        variant="secondary"
                        className="max-w-full truncate text-xs font-normal"
                      >
                        {isVi ? doc.labelVi : doc.labelEn}
                      </Badge>
                    ))}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t('metaSummary', {
                      roles: String(bundle.defaultRolesCount),
                      fields: String(bundle.defaultFieldsCount),
                    })}
                  </p>
                </CardHeader>

                {canWrite ? (
                  <CardContent className="flex flex-wrap items-center gap-2 p-3 pt-1">
                    <Button
                      type="button"
                      size="sm"
                      className="max-md:min-h-11"
                      loading={isCreatingTemplate}
                      disabled={isBusy}
                      onClick={() => void runBundleAction(bundle, 'template')}
                      data-testid={`bundle-create-template-${bundle.id}`}
                    >
                      {t('createTemplateButton')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="max-md:min-h-11"
                      loading={isCreatingDraft}
                      disabled={isBusy}
                      onClick={() => void runBundleAction(bundle, 'draft')}
                      data-testid={`bundle-create-draft-${bundle.id}`}
                    >
                      {t('createDraftButton')}
                    </Button>
                  </CardContent>
                ) : null}
              </Card>
            );
          })}
        </div>
      ) : null}

      {canWrite ? (
        <SignBundleComposerDialog
          open={composerOpen}
          onOpenChange={setComposerOpen}
          canWrite={canWrite}
          orgName={orgName}
          onTemplateCreated={async (templateId) => {
            await onTemplateCreated?.(templateId, 'service_nda');
          }}
          onDraftCreated={async (envelopeId) => {
            await onDraftCreated?.(envelopeId, 'service_nda');
          }}
        />
      ) : null}
    </section>
  );
}
