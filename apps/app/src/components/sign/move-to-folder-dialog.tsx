// SPDX-License-Identifier: AGPL-3.0-only
// Move-to-Folder dialog with instant deterministic AI-off suggestion and optional Vy suggestion (#7483, Slice 15b).
import { useMutation } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { cn } from '@ludy/ui/lib/utils';
import { AiActionButton } from '../ai-action-button.tsx';
import { ErrorText } from '../ui.tsx';
import { errorMessage } from '../../lib/api.ts';
import {
  signApi,
  type SignEnvelopeSummary,
  type SignFolderSuggestResult,
  type SignFolderSummary,
} from '../../lib/sign-api.ts';
import { toast } from '../../lib/toast.ts';
import { FolderIcon, FolderPlusIcon } from './sign-icons.tsx';

function normalizeMatch(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export interface FolderSuggestionView {
  folderId: string | null;
  suggestedName: string;
  reason: string;
  proposedByAi: boolean;
}

export function buildClientDeterministicFolderSuggestion(
  envelope: Pick<SignEnvelopeSummary, 'title' | 'sourceKind'>,
  folders: readonly Pick<SignFolderSummary, 'id' | 'name'>[],
  language: 'vi' | 'en',
): FolderSuggestionView {
  const isEn = language === 'en';
  const normTitle = normalizeMatch(envelope.title);
  const normalizedFolders = folders.map((f) => ({ id: f.id, name: f.name, norm: normalizeMatch(f.name) }));

  let bestDirect: { id: string; name: string; norm: string } | null = null;
  for (const folder of normalizedFolders) {
    if (folder.norm.length < 2) continue;
    if (` ${normTitle} `.includes(` ${folder.norm} `)) {
      if (!bestDirect || folder.norm.length > bestDirect.norm.length) {
        bestDirect = folder;
      }
    }
  }
  if (bestDirect) {
    return {
      folderId: bestDirect.id,
      suggestedName: bestDirect.name,
      reason: isEn
        ? `Matches existing folder "${bestDirect.name}" by document title.`
        : `Khớp với thư mục hiện có "${bestDirect.name}" theo tiêu đề hồ sơ.`,
      proposedByAi: false,
    };
  }

  const buckets = {
    hr: {
      vi: 'Nhân sự',
      en: 'HR',
      aliases: ['nhan su', 'lao dong', 'hdld', 'hr', 'thu viec'],
      reasonVi: 'Phù hợp với hồ sơ hợp đồng lao động và nhân sự.',
      reasonEn: 'Matches employment and HR contract records.',
    },
    sales: {
      vi: 'Kinh doanh',
      en: 'Sales',
      aliases: ['kinh doanh', 'bao gia', 'don hang', 'sales', 'quote', 'order'],
      reasonVi: 'Phù hợp với báo giá, đơn hàng và hợp đồng kinh doanh.',
      reasonEn: 'Matches quotes, orders, and commercial sales contracts.',
    },
    minutes: {
      vi: 'Biên bản họp',
      en: 'Meeting Minutes',
      aliases: ['bien ban', 'bien ban hop', 'nghiem thu', 'minutes'],
      reasonVi: 'Phù hợp với biên bản họp và biên bản nghiệm thu.',
      reasonEn: 'Matches meeting minutes and handover records.',
    },
    lease: {
      vi: 'Thuê mặt bằng',
      en: 'Office Lease',
      aliases: ['thue', 'mat bang', 'van phong', 'lease'],
      reasonVi: 'Phù hợp với hợp đồng thuê văn phòng và mặt bằng.',
      reasonEn: 'Matches office and premises lease agreements.',
    },
    nda: {
      vi: 'Bảo mật',
      en: 'Confidentiality',
      aliases: ['nda', 'bao mat', 'confidential'],
      reasonVi: 'Phù hợp với thỏa thuận bảo mật thông tin (NDA).',
      reasonEn: 'Matches confidentiality and non-disclosure agreements.',
    },
    services: {
      vi: 'Dịch vụ',
      en: 'Services',
      aliases: ['dich vu', 'cung cap', 'service', 'supplier'],
      reasonVi: 'Phù hợp với hợp đồng cung cấp dịch vụ và đối tác.',
      reasonEn: 'Matches service and supplier agreements.',
    },
    general: {
      vi: 'Hợp đồng chung',
      en: 'General Contracts',
      aliases: ['hop dong chung', 'hop dong', 'general'],
      reasonVi: 'Thư mục mặc định để phân loại các hồ sơ ký chung.',
      reasonEn: 'Default folder for general signing documents.',
    },
  } as const;

  let key: keyof typeof buckets = 'general';
  if (envelope.sourceKind === 'hr_contract') key = 'hr';
  else if (envelope.sourceKind === 'crm_quote' || envelope.sourceKind === 'crm_order') key = 'sales';
  else if (envelope.sourceKind === 'meeting_minutes') key = 'minutes';
  else if (/\b(?:thue|mat bang|van phong|nha xuong|lease|rent)\b/.test(normTitle)) key = 'lease';
  else if (/\b(?:nda|bao mat|confidential|non disclosure)\b/.test(normTitle)) key = 'nda';
  else if (/\b(?:dich vu|cung cap|nha cung cap|service|supplier|vendor)\b/.test(normTitle)) key = 'services';
  else if (/\b(?:lao dong|nhan su|thu viec|hdld|hr|employment)\b/.test(normTitle)) key = 'hr';
  else if (/\b(?:bao gia|don hang|kinh doanh|mua ban|sales|quote)\b/.test(normTitle)) key = 'sales';
  else if (/\b(?:bien ban|nghiem thu|ban giao|meeting|minutes)\b/.test(normTitle)) key = 'minutes';

  const bucket = buckets[key];
  const matchedExisting = normalizedFolders.find((f) =>
    bucket.aliases.some((alias) => f.norm === alias || ` ${f.norm} `.includes(` ${alias} `)),
  );
  if (matchedExisting) {
    return {
      folderId: matchedExisting.id,
      suggestedName: matchedExisting.name,
      reason: isEn ? bucket.reasonEn : bucket.reasonVi,
      proposedByAi: false,
    };
  }
  return {
    folderId: null,
    suggestedName: isEn ? bucket.en : bucket.vi,
    reason: isEn ? bucket.reasonEn : bucket.reasonVi,
    proposedByAi: false,
  };
}

export interface MoveToFolderDialogProps {
  envelope: Pick<SignEnvelopeSummary, 'id' | 'title' | 'sourceKind' | 'folderId'>;
  folders: readonly SignFolderSummary[];
  canAskVy: boolean;
  onClose: () => void;
  onMoved: () => Promise<void> | void;
}

type FolderSelection = { kind: 'unfiled' } | { kind: 'existing'; folderId: string } | { kind: 'create'; name: string };

export function MoveToFolderDialog({
  envelope,
  folders,
  canAskVy,
  onClose,
  onMoved,
}: MoveToFolderDialogProps) {
  const t = useTranslations('sign');
  const common = useTranslations('common');
  const locale = useLocale();
  const language: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';

  const deterministicSuggestion = useMemo(
    () => buildClientDeterministicFolderSuggestion(envelope, folders, language),
    [envelope, folders, language],
  );
  const [vyResult, setVyResult] = useState<SignFolderSuggestResult | null>(null);
  const [selection, setSelection] = useState<FolderSelection>(() =>
    envelope.folderId ? { kind: 'existing', folderId: envelope.folderId } : { kind: 'unfiled' },
  );
  const [activeError, setActiveError] = useState<string | null>(null);

  const activeSuggestion: FolderSuggestionView = vyResult
    ? {
        folderId: vyResult.folderId,
        suggestedName: vyResult.suggestedName,
        reason: vyResult.reason,
        proposedByAi: vyResult.proposedByAi,
      }
    : deterministicSuggestion;

  const vySuggestMutation = useMutation({
    mutationFn: () => signApi.suggestFolder({ envelopeId: envelope.id, language }),
    onSuccess: (res) => {
      setActiveError(null);
      setVyResult(res);
      if (res.folderId) {
        setSelection({ kind: 'existing', folderId: res.folderId });
      } else if (res.suggestedName.trim()) {
        setSelection({ kind: 'create', name: res.suggestedName.trim() });
      }
    },
    onError: (err) => setActiveError(errorMessage(err)),
  });

  const applyMutation = useMutation({
    mutationFn: async (target: FolderSelection) => {
      if (target.kind === 'unfiled') {
        await signApi.setEnvelopeFolder({ envelopeId: envelope.id, folderId: null });
        return;
      }
      if (target.kind === 'existing') {
        await signApi.setEnvelopeFolder({ envelopeId: envelope.id, folderId: target.folderId });
        return;
      }
      const created = await signApi.createFolder({ name: target.name });
      await signApi.setEnvelopeFolder({ envelopeId: envelope.id, folderId: created.id });
    },
    onSuccess: async () => {
      toast(t('folders.movedToast'));
      await onMoved();
      onClose();
    },
    onError: (err) => setActiveError(errorMessage(err)),
  });

  const applySuggestionChoice = (suggestion: FolderSuggestionView) => {
    if (suggestion.folderId) {
      setSelection({ kind: 'existing', folderId: suggestion.folderId });
    } else {
      setSelection({ kind: 'create', name: suggestion.suggestedName });
    }
  };

  const aiNoticeKey =
    vyResult?.ai === 'off'
      ? 'folders.aiOffNotice'
      : vyResult?.ai === 'budget'
        ? 'folders.aiBudgetNotice'
        : vyResult?.ai === 'failed' || vyResult?.ai === 'busy'
          ? 'folders.aiFailedNotice'
          : null;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !applyMutation.isPending) onClose();
      }}
    >
      <DialogContent
        className="sm:max-w-md"
        closeLabel={common('close')}
        data-testid="sign-move-folder-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('folders.moveTitle')}</DialogTitle>
          <DialogDescription>
            {t('folders.moveDescription', { title: envelope.title })}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {activeError ? <ErrorText>{activeError}</ErrorText> : null}

          <div
            className="space-y-2 rounded-lg border border-border bg-muted/30 p-3"
            data-testid="sign-folder-suggestion-card"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">
                  {t('folders.suggestionLabel')}
                </span>
                <Badge variant={activeSuggestion.proposedByAi ? 'outline' : 'secondary'}>
                  {activeSuggestion.proposedByAi
                    ? t('folders.vySuggestionBadge')
                    : t('folders.deterministicBadge')}
                </Badge>
              </div>
              {canAskVy ? (
                <AiActionButton
                  aiModule="sign"
                  type="button"
                  size="xs"
                  loading={vySuggestMutation.isPending}
                  disabled={applyMutation.isPending}
                  onClick={() => vySuggestMutation.mutate()}
                  className="max-md:min-h-11"
                  data-testid="sign-folder-vy-suggest-btn"
                >
                  {vySuggestMutation.isPending
                    ? t('folders.vySuggesting')
                    : t('folders.vySuggestButton')}
                </AiActionButton>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">{activeSuggestion.reason}</p>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => applySuggestionChoice(activeSuggestion)}
                className="max-md:min-h-11"
                data-testid="sign-folder-use-suggestion-btn"
              >
                {t('folders.useSuggestion', { name: activeSuggestion.suggestedName })}
              </Button>
            </div>
          </div>

          {aiNoticeKey ? (
            <Alert data-testid="sign-folder-ai-notice">
              <AlertDescription>{t(aiNoticeKey)}</AlertDescription>
            </Alert>
          ) : null}

          <div className="max-h-56 space-y-1.5 overflow-y-auto" role="radiogroup" aria-label={t('folders.moveTitle')}>
            <button
              type="button"
              role="radio"
              aria-checked={selection.kind === 'unfiled'}
              onClick={() => setSelection({ kind: 'unfiled' })}
              className={cn(
                'flex min-h-10 w-full items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors max-md:min-h-11',
                selection.kind === 'unfiled'
                  ? 'border-primary bg-primary/5 font-medium text-foreground'
                  : 'border-border bg-card text-muted-foreground hover:bg-muted/40',
              )}
              data-testid="sign-move-folder-option-none"
            >
              <span>{t('folders.unfiledOption')}</span>
            </button>

            {folders.map((folder) => {
              const selected = selection.kind === 'existing' && selection.folderId === folder.id;
              return (
                <button
                  key={folder.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setSelection({ kind: 'existing', folderId: folder.id })}
                  className={cn(
                    'flex min-h-10 w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors max-md:min-h-11',
                    selected
                      ? 'border-primary bg-primary/5 font-medium text-foreground'
                      : 'border-border bg-card text-foreground hover:bg-muted/40',
                  )}
                  data-testid={`sign-move-folder-option-${folder.id}`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                    <span className="truncate">{folder.name}</span>
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {folder.envelopeCount}
                  </span>
                </button>
              );
            })}

            {activeSuggestion.folderId === null ? (
              <button
                type="button"
                role="radio"
                aria-checked={selection.kind === 'create' && selection.name === activeSuggestion.suggestedName}
                onClick={() => setSelection({ kind: 'create', name: activeSuggestion.suggestedName })}
                className={cn(
                  'flex min-h-10 w-full items-center gap-2 rounded-lg border border-dashed px-3 py-2 text-left text-sm transition-colors max-md:min-h-11',
                  selection.kind === 'create' && selection.name === activeSuggestion.suggestedName
                    ? 'border-primary bg-primary/5 font-medium text-foreground'
                    : 'border-border bg-card text-muted-foreground hover:bg-muted/40',
                )}
                data-testid="sign-move-folder-create-suggested"
              >
                <FolderPlusIcon className="size-4 shrink-0" />
                <span className="truncate">{activeSuggestion.suggestedName}</span>
              </button>
            ) : null}
          </div>

          {selection.kind === 'create' ? (
            <p className="text-xs text-muted-foreground">
              {t('folders.createAndMoveHint', { name: selection.name })}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={applyMutation.isPending}
            onClick={onClose}
          >
            {common('cancel')}
          </Button>
          <Button
            type="button"
            loading={applyMutation.isPending}
            onClick={() => applyMutation.mutate(selection)}
            data-testid="sign-folder-move-submit-btn"
          >
            {t('folders.applyButton')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
