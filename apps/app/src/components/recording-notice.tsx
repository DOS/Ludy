// SPDX-License-Identifier: AGPL-3.0-only
// The recording notice kit in the consent step (Meetings A1, #3159): the fixed text, a button that copies it so the recorder
// can paste it in the call's chat, and the other language one click away. The meeting's language is the default. Ludy
// posts nothing into the call. The text lives in @ludy/meeting-recorder (notice.ts) and is a draft pending the lawyer (#2585).
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { noticeLanguageFor, noticeToCopy, otherNoticeLanguage, RECORDING_NOTICE, type RecordingNoticeLanguage } from '@ludy/meeting-recorder';
import { Button } from '@ludy/ui/components/button';

export function RecordingNotice({ meetingLanguage }: { meetingLanguage: string }) {
  const t = useTranslations('meetings');
  // The language the recorder picked by hand; until then the meeting's own language follows the form.
  const [picked, setPicked] = useState<RecordingNoticeLanguage | null>(null);
  const [note, setNote] = useState<'copied' | 'failed' | null>(null);
  const language = picked ?? noticeLanguageFor(meetingLanguage);
  const other = otherNoticeLanguage(language);
  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const prevLanguageRef = useRef(language);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (prevLanguageRef.current === language) return;
    prevLanguageRef.current = language;
    copySeqRef.current += 1;
    setNote(null);
  }, [language]);

  const copy = async () => {
    const seq = ++copySeqRef.current;
    try {
      const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
      if (!clipboard || typeof clipboard.writeText !== 'function') {
        if (mountedRef.current && copySeqRef.current === seq) setNote('failed');
        return;
      }
      await clipboard.writeText(noticeToCopy(language).text);
      if (mountedRef.current && copySeqRef.current === seq) setNote('copied');
    } catch {
      if (mountedRef.current && copySeqRef.current === seq) setNote('failed');
    }
  };

  return (
    <div className="space-y-2" data-testid="recording-notice">
      <div className="text-xs font-medium text-foreground">{t('form.noticeHeading')}</div>
      <p lang={language} className="rounded bg-muted/60 p-2 text-xs italic text-foreground" data-testid="recording-notice-text">
        {RECORDING_NOTICE.text[language]}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" className="max-md:min-h-11" data-testid="recording-notice-copy" onClick={() => void copy()}>
          {t('form.noticeCopy')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="max-md:min-h-11"
          data-testid="recording-notice-switch"
          onClick={() => {
            copySeqRef.current += 1;
            setPicked(other);
            setNote(null);
          }}
        >
          {t(other === 'en' ? 'form.noticeShowEn' : 'form.noticeShowVi')}
        </Button>
        <span
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="recording-notice-status"
          className={note ? 'text-xs text-muted-foreground' : 'sr-only'}
        >
          {note ? t(note === 'copied' ? 'form.noticeCopied' : 'form.noticeCopyFailed') : ''}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">{t('form.noticeDraft')}</p>
    </div>
  );
}
