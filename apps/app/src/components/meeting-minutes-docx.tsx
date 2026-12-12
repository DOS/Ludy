// SPDX-License-Identifier: AGPL-3.0-only
// "Tải về Word (.docx)" on the biên bản page (#4774): the published minutes as a Word file, for the office that prints, stamps or files them from Word. The file is built on the server from the PUBLISHED
// rows only and under the reader's own row security (meetings.minutes_docx.download, a sensitive read that leaves an audit row), so this button only asks and saves what comes back; it is shown when
// something is published, and the server refuses (MINUTES_NOT_PUBLISHED) otherwise. The place is the one typed on the page, not stored. No AI.
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { MeetingLanguage, MinutesDocx } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc } from '../lib/api.ts';

/** The bytes of a base64 string. */
export function bytesOfBase64(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Saves the answer as a file through the browser: a link to a Blob, clicked once and let go. */
export function saveDocx(file: MinutesDocx): void {
  const url = URL.createObjectURL(new Blob([bytesOfBase64(file.contentBase64)], { type: file.mimeType }));
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = file.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    // Let go of the address a moment later: some browsers have not started the save when click() returns.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}

type DocxMode = { kind: 'original' } | { kind: 'language'; language: MeetingLanguage } | { kind: 'bilingual' };

export function MinutesDocxButton({
  meetingId,
  place,
  originalLanguage = 'vi',
  availableLanguages = [],
  disabled = false,
}: {
  meetingId: string;
  place: string;
  originalLanguage?: MeetingLanguage | undefined;
  availableLanguages?: readonly MeetingLanguage[] | undefined;
  disabled?: boolean | undefined;
}) {
  const t = useTranslations('meetings.minutes');
  const tt = useTranslations('meetings.translationTargets');
  const [failure, setFailure] = useState<string | null>(null);
  const [selection, setSelection] = useState<{ meetingId: string; originalLanguage: MeetingLanguage; mode: DocxMode } | null>(null);
  const extraLanguages = availableLanguages.filter((lang) => lang !== originalLanguage);
  const selectedMode =
    selection !== null && selection.meetingId === meetingId && selection.originalLanguage === originalLanguage
      ? selection.mode
      : null;
  const activeMode: DocxMode =
    selectedMode === null
      ? { kind: 'original' }
      : selectedMode.kind === 'bilingual'
        ? extraLanguages.length > 0
          ? { kind: 'bilingual' }
          : { kind: 'original' }
        : selectedMode.kind === 'language' && extraLanguages.includes(selectedMode.language)
          ? selectedMode
          : { kind: 'original' };
  const languageNames: Record<MeetingLanguage, string> = { vi: tt('names.vi'), en: tt('names.en') };
  const download = useMutation({
    mutationFn: () =>
      orpc.meetings.minutesDocx.download.call({
        meetingId,
        place: place.trim(),
        ...(activeMode.kind === 'bilingual'
          ? { bilingual: true }
          : activeMode.kind === 'language'
            ? { language: activeMode.language }
            : {}),
      }),
    onSuccess: (file) => {
      setFailure(null);
      saveDocx(file);
    },
    onError: (error) => setFailure(errorMessage(error)),
  });
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        {extraLanguages.length > 0 && (
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t('docxLanguageLabel')} data-testid="minutes-docx-language">
            <Button
              type="button"
              size="sm"
              className="min-h-11"
              variant={activeMode.kind === 'original' ? 'secondary' : 'outline'}
              aria-pressed={activeMode.kind === 'original'}
              disabled={download.isPending || disabled}
              onClick={() => setSelection(null)}
              data-testid="minutes-docx-lang-original"
            >
              {t('docxOriginal', { lang: languageNames[originalLanguage] })}
            </Button>
            {extraLanguages.map((lang) => (
              <Button
                key={lang}
                type="button"
                size="sm"
                className="min-h-11"
                variant={activeMode.kind === 'language' && activeMode.language === lang ? 'secondary' : 'outline'}
                aria-pressed={activeMode.kind === 'language' && activeMode.language === lang}
                lang={lang}
                disabled={download.isPending || disabled}
                onClick={() => setSelection({ meetingId, originalLanguage, mode: { kind: 'language', language: lang } })}
                data-testid={`minutes-docx-lang-${lang}`}
              >
                {languageNames[lang]}
              </Button>
            ))}
            <Button
              type="button"
              size="sm"
              className="min-h-11"
              variant={activeMode.kind === 'bilingual' ? 'secondary' : 'outline'}
              aria-pressed={activeMode.kind === 'bilingual'}
              disabled={download.isPending || disabled}
              onClick={() => setSelection({ meetingId, originalLanguage, mode: { kind: 'bilingual' } })}
              data-testid="minutes-docx-lang-bilingual"
            >
              {t('docxBilingual')}
            </Button>
          </div>
        )}
        <Button type="button" variant="outline" className="min-h-11" loading={download.isPending} disabled={disabled} onClick={() => download.mutate()} data-testid="minutes-docx">
          {t('docx')}
        </Button>
      </div>
      {failure && <ErrorText>{failure}</ErrorText>}
    </div>
  );
}
