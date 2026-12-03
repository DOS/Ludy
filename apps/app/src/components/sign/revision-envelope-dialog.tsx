// SPDX-License-Identifier: AGPL-3.0-only
// 1-click Tracked Revision Envelope Dialog (#6022, Slice 7c-2):
// Clones an uncompleted non-meeting-minutes envelope into a new tracked draft revision
// (cloning documents, signers, fields/formulas/conditions, and deposit configuration with a
// fresh memo token), with optional replacement PDF/.docx upload and optional parent voiding.
import { useMutation } from '@tanstack/react-query';
import { useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { SignDocxToPdfWarning } from '@ludy/kernel-contract';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { FormDialog } from '../form-dialog.tsx';
import { ErrorText } from '../ui.tsx';
import { errorMessage, queryClient } from '../../lib/api.ts';
import {
  SIGN_UPLOAD_ACCEPT,
  convertSignDocx,
  isSignDocxFile,
  signApi,
  uploadSignPdf,
  type SignDocxConvertCompletedResult,
} from '../../lib/sign-api.ts';
import { toast } from '../../lib/toast.ts';
import {
  DocxConversionNotice,
  inspectSelectedSignUploadFile,
  type DocxConversionStatus,
} from './docx-conversion-notice.tsx';

export interface RevisionEnvelopeDialogProps {
  parentEnvelopeId: string;
  parentTitle: string;
  parentCanVoid: boolean;
  onClose: () => void;
  onCreated: (envelopeId: string, docxWarnings?: readonly SignDocxToPdfWarning[]) => void;
}

export function RevisionEnvelopeDialog(props: RevisionEnvelopeDialogProps) {
  const t = useTranslations('sign.revision');

  const [initialTitle] = useState(() => t('defaultTitle', { parentTitle: props.parentTitle }).slice(0, 280));
  const [title, setTitle] = useState(initialTitle);
  const [message, setMessage] = useState('');
  const [voidParent, setVoidParent] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [checkingFile, setCheckingFile] = useState(false);
  const [hasInvalidFile, setHasInvalidFile] = useState(false);
  const fileCheckGenRef = useRef(0);
  const [docxStatus, setDocxStatus] = useState<DocxConversionStatus>('idle');
  const [docxResult, setDocxResult] = useState<SignDocxConvertCompletedResult | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const createMutation = useMutation({
    mutationFn: async () => {
      const trimmedTitle = title.trim();
      if (!trimmedTitle) {
        throw new Error(t('validationTitleRequired'));
      }
      let sourceFileId: string | undefined;
      let sourceDocxSha256: string | undefined;
      let warnings: readonly SignDocxToPdfWarning[] = [];
      if (selectedFile) {
        if (isSignDocxFile(selectedFile)) {
          setDocxStatus('converting');
          setDocxResult(null);
          const converted = await convertSignDocx(selectedFile);
          if (!converted.fileId) {
            throw new Error(t('uploadInvalidFile'));
          }
          setDocxStatus('ready');
          setDocxResult(converted);
          sourceFileId = converted.fileId;
          sourceDocxSha256 = converted.sourceDocxSha256;
          warnings = converted.warnings;
        } else {
          const uploaded = await uploadSignPdf(selectedFile);
          if (!uploaded.fileId) {
            throw new Error(t('uploadInvalidFile'));
          }
          sourceFileId = uploaded.fileId;
        }
      }
      const created = await signApi.createRevisionEnvelope({
        parentEnvelopeId: props.parentEnvelopeId,
        title: trimmedTitle,
        ...(message.trim() ? { message: message.trim() } : {}),
        ...(sourceFileId ? { sourceFileId } : {}),
        ...(sourceDocxSha256 ? { sourceDocxSha256 } : {}),
        voidParent: props.parentCanVoid ? voidParent : false,
      });
      return { created, warnings };
    },
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['sign'] });
      toast(t('createdToast'));
      props.onCreated(res.created.envelopeId, res.warnings);
    },
    onError: (err) => {
      setDocxStatus((prev) => (prev === 'converting' ? 'error' : prev));
      setLocalError(errorMessage(err));
    },
  });

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    const gen = ++fileCheckGenRef.current;
    setDocxStatus('idle');
    setDocxResult(null);
    setLocalError(null);
    if (!file) {
      setSelectedFile(null);
      setHasInvalidFile(false);
      setCheckingFile(false);
      return;
    }
    setSelectedFile(null);
    setHasInvalidFile(false);
    setCheckingFile(true);
    try {
      const checked = await inspectSelectedSignUploadFile(file);
      if (gen !== fileCheckGenRef.current) return;
      if (!checked.ok) {
        setSelectedFile(null);
        setHasInvalidFile(true);
        setLocalError(t('uploadInvalidFile'));
        return;
      }
      setSelectedFile(file);
      setHasInvalidFile(false);
    } catch {
      if (gen !== fileCheckGenRef.current) return;
      setSelectedFile(null);
      setHasInvalidFile(true);
      setLocalError(t('uploadInvalidFile'));
    } finally {
      if (gen === fileCheckGenRef.current) {
        setCheckingFile(false);
      }
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (checkingFile || hasInvalidFile || createMutation.isPending) return;
    setLocalError(null);
    createMutation.mutate();
  };

  const dirty =
    title !== initialTitle ||
    message.trim().length > 0 ||
    selectedFile !== null ||
    voidParent;

  return (
    <FormDialog
      title={t('dialogTitle')}
      description={t('dialogDescription', { parentTitle: props.parentTitle })}
      testId="sign-revision-dialog"
      submitTestId="revision-submit-btn"
      submitLabel={createMutation.isPending ? t('creatingButton') : t('createButton')}
      busy={createMutation.isPending}
      dirty={dirty}
      submitDisabled={checkingFile || hasInvalidFile || !title.trim()}
      onClose={props.onClose}
      onSubmit={handleSubmit}
    >
      <div className="space-y-3">
        <div className="space-y-1">
          <Label htmlFor="revision-title-input">{t('titleLabel')}</Label>
          <Input
            id="revision-title-input"
            value={title}
            maxLength={300}
            disabled={createMutation.isPending}
            onChange={(e) => setTitle(e.target.value)}
            data-testid="revision-title-input"
          />
        </div>

        <div className="space-y-1">
          <Label htmlFor="revision-file-input">{t('replacementFileLabel')}</Label>
          <Input
            id="revision-file-input"
            type="file"
            accept={SIGN_UPLOAD_ACCEPT}
            disabled={createMutation.isPending}
            onChange={(e) => void handleFileChange(e)}
            data-testid="revision-file-input"
          />
          <p className="text-xs text-muted-foreground">{t('replacementFileHint')}</p>
          <DocxConversionNotice status={docxStatus} result={docxResult} />
        </div>

        <div className="space-y-1">
          <Label htmlFor="revision-message-input">{t('messageLabel')}</Label>
          <Textarea
            id="revision-message-input"
            value={message}
            maxLength={5000}
            rows={2}
            disabled={createMutation.isPending}
            onChange={(e) => setMessage(e.target.value)}
            placeholder={t('messagePlaceholder')}
            data-testid="revision-message-input"
          />
        </div>

        {props.parentCanVoid ? (
          <label htmlFor="revision-void-parent" className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
            <Checkbox
              id="revision-void-parent"
              checked={voidParent}
              disabled={createMutation.isPending}
              onCheckedChange={(checked) => setVoidParent(Boolean(checked))}
              data-testid="revision-void-parent-checkbox"
            />
            <span>{t('voidParentLabel')}</span>
          </label>
        ) : null}

        {localError ? <ErrorText>{localError}</ErrorText> : null}
      </div>
    </FormDialog>
  );
}
