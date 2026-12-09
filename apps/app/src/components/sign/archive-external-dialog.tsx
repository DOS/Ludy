// SPDX-License-Identifier: AGPL-3.0-only
// Calm dialog for archiving externally signed paper PDFs into Contract Vault (Slice 29, #7833).
import { useState, type FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import type { SignFolderSummary } from '@ludy/kernel-contract';
import { FormDialog } from '../form-dialog.tsx';
import { ErrorText } from '../ui.tsx';
import { errorMessage } from '../../lib/api.ts';
import { signApi, uploadSignPdf } from '../../lib/sign-api.ts';

function stripPdfExtension(filename: string): string {
  return filename.replace(/\.pdf$/i, '').trim();
}

function isPdfFile(file: File): boolean {
  return file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
}

export interface ArchiveExternalDialogProps {
  orgSlug?: string | undefined;
  folders?: readonly SignFolderSummary[] | undefined;
  onClose: () => void;
  onArchived: (envelopeId: string) => void | Promise<void>;
}

export function ArchiveExternalDialog({
  orgSlug,
  folders = [],
  onClose,
  onArchived,
}: ArchiveExternalDialogProps) {
  const t = useTranslations('sign');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [signedDate, setSignedDate] = useState('');
  const [folderId, setFolderId] = useState('');
  const [notes, setNotes] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const archiveMutation = useMutation({
    mutationFn: async (input: {
      file: File;
      title: string;
      signedAt: string | null;
      folderId: string | null;
      notes: string | null;
    }) => {
      const uploaded = await uploadSignPdf(input.file, orgSlug);
      return signApi.archiveExternalEnvelope({
        title: input.title,
        sourceFileId: uploaded.fileId,
        signedAt: input.signedAt,
        folderId: input.folderId,
        notes: input.notes,
      });
    },
    onSuccess: async (res) => {
      setFormError(null);
      await onArchived(res.envelopeId);
    },
    onError: (err) => {
      setFormError(errorMessage(err));
    },
  });

  const handleFileChange = (file: File | null) => {
    setFormError(null);
    if (!file) {
      setSelectedFile(null);
      return;
    }
    if (!isPdfFile(file)) {
      setSelectedFile(null);
      setFormError(t('externalArchive.pdfTypeError'));
      return;
    }
    setSelectedFile(file);
    if (title.trim() === '') {
      setTitle(stripPdfExtension(file.name));
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedFile) {
      setFormError(t('externalArchive.pdfRequiredError'));
      return;
    }
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setFormError(t('externalArchive.titleRequiredError'));
      return;
    }
    let signedAtIso: string | null = null;
    if (signedDate.trim() !== '') {
      const parsed = new Date(`${signedDate.trim()}T00:00:00.000Z`);
      if (!Number.isNaN(parsed.getTime())) {
        signedAtIso = parsed.toISOString();
      }
    }
    setFormError(null);
    archiveMutation.mutate({
      file: selectedFile,
      title: trimmedTitle,
      signedAt: signedAtIso,
      folderId: folderId || null,
      notes: notes.trim() || null,
    });
  };

  return (
    <FormDialog
      title={t('externalArchive.dialogTitle')}
      description={t('externalArchive.dialogDescription')}
      busy={archiveMutation.isPending}
      submitDisabled={archiveMutation.isPending}
      dirty={selectedFile !== null || title.trim() !== '' || signedDate !== '' || folderId !== '' || notes.trim() !== ''}
      submitLabel={t('externalArchive.submitButton')}
      submitTestId="sign-archive-external-submit-btn"
      onClose={onClose}
      onSubmit={handleSubmit}
    >
      {formError ? <ErrorText id="sign-archive-external-error">{formError}</ErrorText> : null}

      <div className="space-y-1.5">
        <Label htmlFor="sign-archive-external-pdf">{t('externalArchive.pdfLabel')}</Label>
        <Input
          id="sign-archive-external-pdf"
          type="file"
          accept="application/pdf,.pdf"
          autoFocus
          className="min-h-11 sm:min-h-9"
          onChange={(e) => handleFileChange(e.target.files?.[0] ?? null)}
          data-testid="sign-archive-external-pdf-input"
        />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="sign-archive-external-title">{t('externalArchive.titleLabel')}</Label>
        <Input
          id="sign-archive-external-title"
          placeholder={t('externalArchive.titlePlaceholder')}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          required
          className="min-h-11 sm:min-h-9"
          data-testid="sign-archive-external-title-input"
        />
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="sign-archive-external-signed-date">{t('externalArchive.signedDateLabel')}</Label>
          <Input
            id="sign-archive-external-signed-date"
            type="date"
            value={signedDate}
            onChange={(e) => setSignedDate(e.target.value)}
            className="min-h-11 sm:min-h-9"
            data-testid="sign-archive-external-date-input"
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="sign-archive-external-folder">{t('externalArchive.folderLabel')}</Label>
          <NativeSelect
            id="sign-archive-external-folder"
            value={folderId}
            onChange={(e) => setFolderId(e.target.value)}
            className="min-h-11 w-full sm:min-h-9"
            data-testid="sign-archive-external-folder-select"
          >
            <NativeSelectOption value="">{t('externalArchive.folderNoneOption')}</NativeSelectOption>
            {folders.map((folder) => (
              <NativeSelectOption key={folder.id} value={folder.id}>
                {folder.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="sign-archive-external-notes">{t('externalArchive.notesLabel')}</Label>
        <Textarea
          id="sign-archive-external-notes"
          rows={2}
          placeholder={t('externalArchive.notesPlaceholder')}
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          data-testid="sign-archive-external-notes-input"
        />
      </div>
    </FormDialog>
  );
}
