// SPDX-License-Identifier: AGPL-3.0-only
// Rich inline email composer and reply bar for Ludy Mail:
// - To/Cc/Bcc recipient chip inputs with linear-time validation
// - Subject, body editor (@ludy/ui Textarea), attachment strip, Markdown signature selector (@ludy/ui NativeSelect)
// - 409 DRAFT_CONFLICT reload/overwrite banner
// - Explicit human "Gửi email" CTA (never auto-sends; tainted drafts always carry a visible warning)
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import {
  applyPlainTextList,
  computeMinimalTextDiff,
  extractDroppedFiles,
  hasDraggedFiles,
  insertPlainTextLink,
  validateMailLinkUrl,
  type MailLinkValidationError,
  type TextEditResult,
} from './mail-composer-format.ts';
import {
  MAIL_CONTACT_SOURCE_LABELS,
  extractActiveRecipientToken,
  filterMailContactSuggestions,
  mergeMailContactSuggestions,
  splitRecipientInputPrefix,
  type MailContactSuggestion,
} from './mail-contact-suggestions.ts';
import { useMailRecipientSearch } from './mail-recipient-search-context.ts';
import {
  MailAlertIcon,
  MailLinkIcon,
  MailListIcon,
  MailListOrderedIcon,
  MailPaperclipIcon,
  MailSendIcon,
  MailTrashIcon,
  MailUploadIcon,
} from './mail-icons.tsx';
import {
  MAIL_MAX_RECIPIENTS,
  formatAttachmentSize,
  parseEmailInputList,
  sanitizeAttachmentFilename,
} from './mail-utils.ts';
import type {
  MailComposerDraft,
  MailComposerMode,
  MailComposerSendPayload,
  MailDraftConflict,
  MailDraftVisibility,
  MailSignatureOption,
} from './types.ts';

export interface MailComposerLabels {
  formatToolbarLabel: string;
  bulletListLabel: string;
  bulletListAria: string;
  numberedListLabel: string;
  numberedListAria: string;
  insertLinkLabel: string;
  insertLinkAria: string;
  plainTextNote: string;
  linkPanelLabel: string;
  linkUrlLabel: string;
  linkUrlPlaceholder: string;
  linkTextLabel: string;
  linkTextPlaceholder: string;
  linkInsertSubmit: string;
  linkCancel: string;
  linkErrorEmpty: string;
  linkErrorControlChars: string;
  linkErrorInvalidScheme: string;
  linkErrorInvalidUrl: string;
  quoteToggle: string;
  quoteShow: string;
  quoteHide: string;
  quoteRegion: string;
  dropzoneTitle: string;
  dropzoneHint: string;
}

const DEFAULT_COMPOSER_LABELS: MailComposerLabels = {
  formatToolbarLabel: 'Định dạng văn bản thuần',
  bulletListLabel: 'Danh sách',
  bulletListAria: 'Chèn hoặc bỏ danh sách dấu đầu dòng',
  numberedListLabel: 'Đánh số',
  numberedListAria: 'Chèn hoặc bỏ danh sách đánh số',
  insertLinkLabel: 'Liên kết',
  insertLinkAria: 'Chèn liên kết (Cmd/Ctrl+K)',
  plainTextNote: 'Văn bản thuần',
  linkPanelLabel: 'Chèn liên kết vào nội dung email',
  linkUrlLabel: 'Đường dẫn URL',
  linkUrlPlaceholder: 'https://example.com hoặc mailto:name@example.com',
  linkTextLabel: 'Tên hiển thị (tùy chọn)',
  linkTextPlaceholder: 'VD: Báo giá tháng 12',
  linkInsertSubmit: 'Chèn liên kết',
  linkCancel: 'Đóng',
  linkErrorEmpty: 'Vui lòng nhập đường dẫn URL.',
  linkErrorControlChars: 'Đường dẫn chứa ký tự điều khiển hoặc khoảng trắng không hợp lệ.',
  linkErrorInvalidScheme: 'Chỉ hỗ trợ liên kết https:, http: hoặc mailto:.',
  linkErrorInvalidUrl: 'Đường dẫn URL không hợp lệ.',
  quoteToggle: 'Kèm nội dung thư gốc',
  quoteShow: 'Xem nội dung thư gốc',
  quoteHide: 'Ẩn nội dung thư gốc',
  quoteRegion: 'Nội dung thư gốc sẽ gửi kèm',
  dropzoneTitle: 'Thả tệp vào đây để đính kèm',
  dropzoneHint: 'Tối đa 25 MB tệp cho mỗi email.',
};

export interface MailComposerProps {
  initialDraft: MailComposerDraft;
  signatures?: MailSignatureOption[] | undefined;
  contactSuggestions?: readonly MailContactSuggestion[] | undefined;
  conflict?: MailDraftConflict | null | undefined;
  aiEnabled?: boolean | undefined;
  aiDraftLoading?: boolean | undefined;
  aiDraftLabel?: string | undefined;
  sending?: boolean | undefined;
  saving?: boolean | undefined;
  readOnly?: boolean | undefined;
  /** The draft is in a shared mailbox the person can send from, so it can be shared with its members (#13987). */
  shareable?: boolean | undefined;
  currentUserId?: string | null | undefined;
  attachmentSlot?: ReactNode | undefined;
  labels?: Partial<MailComposerLabels> | undefined;
  onSend: (payload: MailComposerSendPayload) => void;
  onSaveDraft?: ((draft: MailComposerDraft) => void) | undefined;
  onDraftChange?: ((draft: MailComposerDraft) => void) | undefined;
  onReloadDraft?: (() => void) | undefined;
  onOverwriteDraft?: ((draft: MailComposerDraft) => void) | undefined;
  onAttachFiles?: (() => void) | undefined;
  onDropFiles?: ((files: File[]) => void) | undefined;
  onRemoveAttachment?: ((attachmentId: string) => void) | undefined;
  onRequestAiDraft?: (() => void) | undefined;
  /** Asks to delete this draft. Closing the composer keeps it. */
  onDiscard?: (() => void) | undefined;
  onClose?: (() => void) | undefined;
  className?: string | undefined;
}

type RecipientFieldKey = 'to' | 'cc' | 'bcc';

const MODE_TITLES: Record<MailComposerMode, string> = {
  new: 'Soạn thư mới',
  reply: 'Trả lời',
  reply_all: 'Trả lời tất cả',
  forward: 'Chuyển tiếp',
};

function RecipientChipField({
  fieldKey,
  label,
  chips,
  excludeEmails,
  contactSuggestions,
  inputValue,
  errorText,
  disabled,
  onInputChange,
  onCommitInput,
  onPickSuggestion,
  onRemoveChip,
}: {
  fieldKey: RecipientFieldKey;
  label: string;
  chips: string[];
  excludeEmails: string[];
  contactSuggestions: readonly MailContactSuggestion[];
  inputValue: string;
  errorText: string | null;
  disabled: boolean;
  onInputChange: (val: string) => void;
  onCommitInput: (rawOverride?: string) => void;
  onPickSuggestion: (email: string) => void;
  onRemoveChip: (email: string) => void;
}) {
  const inputId = useId();
  const errorId = `${inputId}-error`;
  const listboxId = `${inputId}-suggestions`;
  const [dropdownOpen, setDropdownOpen] = useState(false);
  // Kept by email, not by position: a server result that arrives late must not move the highlight to another person.
  const [activeEmail, setActiveEmail] = useState<string | null>(null);
  const { onTokenChange, found } = useMailRecipientSearch();

  const filteredSuggestions = useMemo(
    () =>
      disabled
        ? []
        : filterMailContactSuggestions(
            mergeMailContactSuggestions(contactSuggestions, found),
            inputValue,
            excludeEmails,
            8,
          ),
    [contactSuggestions, disabled, excludeEmails, found, inputValue],
  );
  const activeIndex = filteredSuggestions.findIndex((item) => item.email === activeEmail);
  const showSuggestions = dropdownOpen && filteredSuggestions.length > 0;

  useEffect(() => {
    // Keep nothing highlighted until the user explicitly navigates with Arrow keys or hovers,
    // so pressing Enter on a valid typed email (e.g. "an@example.com") never swaps in a substring match ("lan@example.com").
    setActiveEmail(null);
  }, [inputValue]);

  const handleSelectSuggestion = (item: MailContactSuggestion) => {
    onPickSuggestion(item.email);
    onTokenChange('');
    setDropdownOpen(false);
    setActiveEmail(null);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent?.isComposing) return;
    if (showSuggestions && event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveEmail(filteredSuggestions[(activeIndex + 1) % filteredSuggestions.length]!.email);
      return;
    }
    if (showSuggestions && event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveEmail(
        filteredSuggestions[activeIndex <= 0 ? filteredSuggestions.length - 1 : activeIndex - 1]!.email,
      );
      return;
    }
    if (showSuggestions && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setDropdownOpen(false);
      setActiveEmail(null);
      return;
    }
    if (event.key === 'Enter' || event.key === ',' || event.key === ';') {
      event.preventDefault();
      if (showSuggestions && event.key === 'Enter' && activeIndex >= 0 && filteredSuggestions[activeIndex]) {
        handleSelectSuggestion(filteredSuggestions[activeIndex]!);
        return;
      }
      onCommitInput(event.currentTarget.value);
      setDropdownOpen(false);
    } else if (event.key === 'Backspace' && event.currentTarget.value.length === 0 && chips.length > 0) {
      const last = chips[chips.length - 1];
      if (last) onRemoveChip(last);
    }
  };

  const activeOptionId =
    showSuggestions && activeIndex >= 0 && filteredSuggestions[activeIndex]
      ? `${listboxId}-opt-${activeIndex}`
      : undefined;

  return (
    <div className="relative flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-field-border bg-background px-2 py-1.5 focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/40">
        <label htmlFor={inputId} className="w-10 shrink-0 text-xs font-medium text-muted-foreground">
          {label}
        </label>
        {chips.map((email) => (
          <span
            key={email}
            data-testid={`mail-chip-${fieldKey}-${email}`}
            className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-secondary px-2 py-0.5 text-xs text-secondary-foreground"
          >
            <span className="truncate">{email}</span>
            {!disabled && (
              <button
                type="button"
                aria-label={`Xóa người nhận ${email}`}
                data-testid={`mail-chip-remove-${fieldKey}-${email}`}
                onClick={() => onRemoveChip(email)}
                className="inline-flex size-4 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground max-md:min-h-11 max-md:min-w-11"
              >
                <NavIcon name="close" className="size-3" />
              </button>
            )}
          </span>
        ))}
        <Input
          id={inputId}
          type="text"
          role="combobox"
          autoComplete="off"
          aria-autocomplete="list"
          aria-expanded={showSuggestions}
          aria-controls={showSuggestions ? listboxId : undefined}
          aria-activedescendant={activeOptionId}
          value={inputValue}
          disabled={disabled}
          aria-invalid={errorText ? true : undefined}
          aria-describedby={errorText ? errorId : undefined}
          placeholder="Nhập email rồi nhấn Enter..."
          data-testid={`mail-composer-${fieldKey}-input`}
          onFocus={() => {
            setDropdownOpen(true);
            onTokenChange(extractActiveRecipientToken(inputValue));
          }}
          onChange={(e) => {
            onInputChange(e.target.value);
            onTokenChange(extractActiveRecipientToken(e.target.value));
            setDropdownOpen(true);
          }}
          onKeyDown={handleKeyDown}
          onBlur={(e) => {
            setDropdownOpen(false);
            setActiveEmail(null);
            onTokenChange('');
            onCommitInput(e.currentTarget.value);
          }}
          className="h-7 min-w-40 flex-1 border-0 bg-transparent px-1 py-0 shadow-none focus-visible:ring-0 focus-visible:outline-none dark:bg-transparent"
        />
      </div>
      {showSuggestions && (
        <ul
          id={listboxId}
          role="listbox"
          aria-label={`Gợi ý người nhận ${label}`}
          data-testid={`mail-composer-${fieldKey}-suggestions`}
          className="absolute top-full left-0 right-0 z-30 mt-1 max-h-56 overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-sm"
        >
          {filteredSuggestions.map((item, idx) => {
            const isActive = idx === activeIndex;
            return (
              <li
                key={item.email}
                id={`${listboxId}-opt-${idx}`}
                role="option"
                aria-selected={isActive}
                data-testid={`mail-composer-${fieldKey}-suggestion-${item.email}`}
                onMouseDown={(event) => {
                  // Keep focus inside the input so onBlur does not commit the partial text first.
                  event.preventDefault();
                }}
                onMouseMove={() => {
                  if (!isActive) setActiveEmail(item.email);
                }}
                onClick={() => handleSelectSuggestion(item)}
                className={cn(
                  'flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-xs transition-colors max-md:min-h-11',
                  isActive ? 'bg-accent text-accent-foreground' : 'hover:bg-muted/70',
                )}
              >
                <span className="flex min-w-0 flex-col">
                  {item.name && (
                    <span className="truncate font-medium text-foreground">{item.name}</span>
                  )}
                  <span className="truncate text-muted-foreground">{item.email}</span>
                </span>
                <Badge variant="outline" className="shrink-0">
                  {MAIL_CONTACT_SOURCE_LABELS[item.source]}
                </Badge>
              </li>
            );
          })}
        </ul>
      )}
      {errorText && (
        <p id={errorId} role="alert" className="text-xs text-destructive" data-testid={`mail-composer-${fieldKey}-error`}>
          {errorText}
        </p>
      )}
    </div>
  );
}

export function MailComposer({
  initialDraft,
  signatures = [],
  contactSuggestions = [],
  conflict = null,
  aiEnabled = false,
  aiDraftLoading = false,
  aiDraftLabel = 'Vy gợi ý trả lời',
  sending = false,
  saving = false,
  readOnly = false,
  shareable = false,
  currentUserId = null,
  attachmentSlot,
  labels,
  onSend,
  onSaveDraft,
  onDraftChange,
  onReloadDraft,
  onOverwriteDraft,
  onAttachFiles,
  onDropFiles,
  onRemoveAttachment,
  onRequestAiDraft,
  onDiscard,
  onClose,
  className,
}: MailComposerProps) {
  const l = useMemo(() => ({ ...DEFAULT_COMPOSER_LABELS, ...labels }), [labels]);
  const [toList, setToList] = useState<string[]>(initialDraft.to);
  const [ccList, setCcList] = useState<string[]>(initialDraft.cc);
  const [bccList, setBccList] = useState<string[]>(initialDraft.bcc);
  const [showCc, setShowCc] = useState(initialDraft.cc.length > 0);
  const [showBcc, setShowBcc] = useState(initialDraft.bcc.length > 0);
  const [toInput, setToInput] = useState('');
  const [ccInput, setCcInput] = useState('');
  const [bccInput, setBccInput] = useState('');
  const [subject, setSubject] = useState(initialDraft.subject);
  const [bodyText, setBodyText] = useState(initialDraft.bodyText);
  const [removedAttachmentIds, setRemovedAttachmentIds] = useState<string[]>([]);
  const [signatureId, setSignatureId] = useState<string>(initialDraft.signatureId ?? '');
  const [quoteOmitted, setQuoteOmitted] = useState(Boolean(initialDraft.quoteOmitted));
  const [quoteOpen, setQuoteOpen] = useState(false);
  const [visibility, setVisibility] = useState(initialDraft.visibility);
  const [visibilitySaveInFlight, setVisibilitySaveInFlight] = useState(false);
  const [unconfirmedToggle, setUnconfirmedToggle] = useState<{
    baseDraftId: string | null;
    baseVersion: number;
    baseConfirmed: MailDraftVisibility;
  } | null>(null);
  const visibilityToggleLockedRef = useRef(false);
  const effectiveConfirmedVisibility = initialDraft.confirmedVisibility ?? 'author_only';
  // A toggle whose save failed or whose response was lost stays unconfirmed even if local visibility
  // matches a stale confirmedVisibility (#14074). Comparing draftId too catches a new draft's first
  // server save, which keeps draftVersion at 1.
  const toggleStillUnconfirmed =
    unconfirmedToggle !== null &&
    (initialDraft.draftId ?? null) === unconfirmedToggle.baseDraftId &&
    initialDraft.draftVersion === unconfirmedToggle.baseVersion &&
    effectiveConfirmedVisibility === unconfirmedToggle.baseConfirmed;
  // Until the server confirms a change (and any save queued behind an earlier visibility change settles),
  // others may still see (or not yet see) the draft (#13987, #13989).
  const visibilityPending =
    visibilitySaveInFlight || toggleStillUnconfirmed || visibility !== effectiveConfirmedVisibility;
  // Lock the toggle only while a save is in flight (#14074) so a failed share can still be reverted immediately.
  const visibilityToggleBusy = saving || visibilitySaveInFlight;
  useEffect(() => {
    if (!saving && visibilitySaveInFlight) {
      setVisibilitySaveInFlight(false);
    }
  }, [saving, visibilitySaveInFlight]);
  useEffect(() => {
    if (!visibilityToggleBusy) {
      visibilityToggleLockedRef.current = false;
    }
  }, [visibilityToggleBusy]);
  useEffect(() => {
    if (unconfirmedToggle !== null && !toggleStillUnconfirmed) {
      setUnconfirmedToggle(null);
    }
  }, [unconfirmedToggle, toggleStillUnconfirmed]);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<RecipientFieldKey | 'form', string | undefined>>>({});
  const [linkPanelOpen, setLinkPanelOpen] = useState(false);
  const [linkUrlInput, setLinkUrlInput] = useState('');
  const [linkLabelInput, setLinkLabelInput] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);

  const subjectId = useId();
  const bodyId = useId();
  const signatureSelectId = useId();
  const quoteToggleId = useId();
  const quotePreviewId = useId();
  const linkUrlId = useId();
  const linkLabelId = useId();
  const linkErrorId = useId();
  const linkPanelId = useId();
  const bodyTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const linkUrlInputRef = useRef<HTMLInputElement | null>(null);
  const pendingSelectionRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
  const dragDepthRef = useRef(0);

  useEffect(() => {
    if (!isDraggingFiles) return;
    const clearDrag = () => {
      dragDepthRef.current = 0;
      setIsDraggingFiles(false);
    };
    document.addEventListener('dragend', clearDrag);
    document.addEventListener('drop', clearDrag);
    return () => {
      document.removeEventListener('dragend', clearDrag);
      document.removeEventListener('drop', clearDrag);
    };
  }, [isDraggingFiles]);

  const linkErrorText = (reason: MailLinkValidationError): string => {
    switch (reason) {
      case 'empty':
        return l.linkErrorEmpty;
      case 'control_chars':
        return l.linkErrorControlChars;
      case 'invalid_scheme':
        return l.linkErrorInvalidScheme;
      case 'invalid_url':
        return l.linkErrorInvalidUrl;
    }
  };

  const applyBodyEdit = (edit: TextEditResult) => {
    const el = bodyTextareaRef.current;
    const previous = bodyText;
    let appliedViaExec = false;

    if (
      el &&
      typeof document !== 'undefined' &&
      typeof document.execCommand === 'function' &&
      edit.text !== previous
    ) {
      const diff = computeMinimalTextDiff(previous, edit.text);
      try {
        el.focus();
        el.setSelectionRange(diff.start, diff.end);
        appliedViaExec =
          diff.replacement.length > 0
            ? document.execCommand('insertText', false, diff.replacement)
            : document.execCommand('delete', false);
      } catch {
        appliedViaExec = false;
      }
      if (appliedViaExec && el.value !== edit.text) {
        appliedViaExec = false;
      }
    }

    setBodyText(edit.text);

    if (el) {
      const restore = () => {
        el.focus();
        if (typeof el.setSelectionRange === 'function') {
          el.setSelectionRange(edit.selectionStart, edit.selectionEnd);
        }
      };
      if (appliedViaExec) {
        restore();
      } else if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(restore);
      } else {
        restore();
      }
    }
  };

  const handleApplyList = (kind: 'bullet' | 'number') => {
    if (readOnly || sending) return;
    const el = bodyTextareaRef.current;
    const current = bodyText;
    const start = typeof el?.selectionStart === 'number' ? el.selectionStart : current.length;
    const end = typeof el?.selectionEnd === 'number' ? el.selectionEnd : start;
    const edit = applyPlainTextList(current, start, end, kind);
    applyBodyEdit(edit);
  };

  const openLinkPanel = () => {
    if (readOnly || sending) return;
    const el = bodyTextareaRef.current;
    const current = bodyText;
    const start = typeof el?.selectionStart === 'number' ? el.selectionStart : current.length;
    const end = typeof el?.selectionEnd === 'number' ? el.selectionEnd : start;
    pendingSelectionRef.current = { start, end };
    const selected = current.slice(start, end).trim();
    if (selected && validateMailLinkUrl(selected).ok) {
      setLinkUrlInput(selected);
      setLinkLabelInput('');
    } else {
      setLinkUrlInput('');
      setLinkLabelInput(selected);
    }
    setLinkError(null);
    setLinkPanelOpen(true);
    const focusUrl = () => linkUrlInputRef.current?.focus();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(focusUrl);
    } else {
      focusUrl();
    }
  };

  const closeLinkPanel = (restoreFocus = true) => {
    setLinkPanelOpen(false);
    setLinkError(null);
    if (restoreFocus && bodyTextareaRef.current) {
      const { start, end } = pendingSelectionRef.current;
      const focusBody = () => {
        const el = bodyTextareaRef.current;
        if (!el) return;
        el.focus();
        if (typeof el.setSelectionRange === 'function') {
          const clampedStart = Math.max(0, Math.min(start, el.value.length));
          const clampedEnd = Math.max(clampedStart, Math.min(end, el.value.length));
          el.setSelectionRange(clampedStart, clampedEnd);
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(focusBody);
      } else {
        focusBody();
      }
    }
  };

  const handleInsertLink = () => {
    if (readOnly || sending) return;
    const validation = validateMailLinkUrl(linkUrlInput);
    if (!validation.ok) {
      setLinkError(linkErrorText(validation.reason));
      linkUrlInputRef.current?.focus();
      return;
    }
    const { start, end } = pendingSelectionRef.current;
    const current = bodyText;
    const edit = insertPlainTextLink(current, start, end, validation.url, linkLabelInput);
    setLinkPanelOpen(false);
    setLinkUrlInput('');
    setLinkLabelInput('');
    setLinkError(null);
    applyBodyEdit(edit);
  };

  const handleBodyKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (readOnly || sending) return;
    if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
      if (event.key.toLowerCase() === 'k') {
        event.preventDefault();
        event.stopPropagation();
        openLinkPanel();
      }
    }
  };

  const canDropAttachments = Boolean(onDropFiles) && !readOnly && !sending && !conflict && !visibilityPending;

  useEffect(() => {
    if (!canDropAttachments && isDraggingFiles) {
      dragDepthRef.current = 0;
      setIsDraggingFiles(false);
    }
  }, [canDropAttachments, isDraggingFiles]);

  const handleComposerDragEnter = (event: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    // Keep the composer as a drop target for file drags so disabled/sending states cannot navigate away.
    event.preventDefault();
    if (!canDropAttachments) return;
    dragDepthRef.current += 1;
    setIsDraggingFiles(true);
  };

  const handleComposerDragOver = (event: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = canDropAttachments ? 'copy' : 'none';
    }
    if (!canDropAttachments) return;
    if (!isDraggingFiles) setIsDraggingFiles(true);
  };

  const handleComposerDragLeave = () => {
    if (!canDropAttachments) return;
    if (!isDraggingFiles && dragDepthRef.current === 0) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDraggingFiles(false);
    }
  };

  const handleComposerDrop = (event: DragEvent<HTMLElement>) => {
    dragDepthRef.current = 0;
    setIsDraggingFiles(false);
    if (!hasDraggedFiles(event.dataTransfer)) return;
    // Prevent the browser from navigating away to open a dropped file even while disabled/sending.
    event.preventDefault();
    event.stopPropagation();
    if (!canDropAttachments || !onDropFiles) return;
    const files = extractDroppedFiles(event.dataTransfer);
    if (files.length > 0) {
      onDropFiles(files);
    }
  };

  // Sync attachments dynamically from initialDraft.attachments so parent-uploaded files appear immediately,
  // while still supporting local removal when onRemoveAttachment is not managed by the parent.
  const attachments = useMemo(() => {
    if (removedAttachmentIds.length === 0) return initialDraft.attachments;
    const removedSet = new Set(removedAttachmentIds);
    return initialDraft.attachments.filter((item) => !removedSet.has(item.id));
  }, [initialDraft.attachments, removedAttachmentIds]);

  // Only the author may take a shared draft back: it would disappear from everyone else.
  const canUnshare =
    initialDraft.authorUserId === undefined ||
    (currentUserId !== null && initialDraft.authorUserId === currentUserId);
  const totalRecipients = toList.length + ccList.length + bccList.length;
  const quotedText = initialDraft.quotedText ?? null;
  const activeSignature = signatures.find((sig) => sig.id === signatureId) ?? null;
  const lastNotifiedFieldsRef = useRef<string>(
    JSON.stringify([
      initialDraft.to,
      initialDraft.cc,
      initialDraft.bcc,
      initialDraft.subject,
      initialDraft.bodyText,
      initialDraft.signatureId ?? '',
      initialDraft.visibility,
      Boolean(initialDraft.quoteOmitted),
    ]),
  );

  const currentDraftState = (): MailComposerDraft => ({
    draftId: initialDraft.draftId ?? null,
    threadId: initialDraft.threadId ?? null,
    mode: initialDraft.mode,
    replyToMessageId: initialDraft.replyToMessageId ?? null,
    to: toList,
    cc: ccList,
    bcc: bccList,
    subject,
    bodyText,
    attachments,
    signatureId: signatureId || null,
    quotedText,
    quoteOmitted,
    draftVersion: initialDraft.draftVersion,
    draftContentHash: initialDraft.draftContentHash,
    visibility,
    authorUserId: initialDraft.authorUserId,
    confirmedVisibility: initialDraft.confirmedVisibility,
    tainted: initialDraft.tainted,
    cautionNote: initialDraft.cautionNote,
    resetNonce: initialDraft.resetNonce,
  });

  useEffect(() => {
    const serialized = JSON.stringify([toList, ccList, bccList, subject, bodyText, signatureId, visibility, quoteOmitted]);
    if (serialized === lastNotifiedFieldsRef.current) return;
    lastNotifiedFieldsRef.current = serialized;
    onDraftChange?.({
      draftId: initialDraft.draftId ?? null,
      threadId: initialDraft.threadId ?? null,
      mode: initialDraft.mode,
      replyToMessageId: initialDraft.replyToMessageId ?? null,
      to: toList,
      cc: ccList,
      bcc: bccList,
      subject,
      bodyText,
      attachments,
      signatureId: signatureId || null,
      quotedText,
      quoteOmitted,
      draftVersion: initialDraft.draftVersion,
      draftContentHash: initialDraft.draftContentHash,
      visibility,
      authorUserId: initialDraft.authorUserId,
      confirmedVisibility: initialDraft.confirmedVisibility,
      tainted: initialDraft.tainted,
      cautionNote: initialDraft.cautionNote,
      resetNonce: initialDraft.resetNonce,
    });
  }, [toList, ccList, bccList, subject, bodyText, signatureId, visibility, quoteOmitted]);

  const commitRecipientField = (
    field: RecipientFieldKey,
    raw: string,
    existing: string[],
    setList: (next: string[]) => void,
    setRaw: (val: string) => void,
  ): { nextList: string[]; hasInvalid: boolean } => {
    if (!raw.trim()) {
      setFieldErrors((prev) => ({ ...prev, [field]: undefined }));
      return { nextList: existing, hasInvalid: false };
    }
    const { valid, invalid } = parseEmailInputList(raw);
    const seen = new Set(existing);
    const merged = [...existing];
    for (const email of valid) {
      if (!seen.has(email)) {
        seen.add(email);
        merged.push(email);
      }
    }
    const nextTotal =
      (field === 'to' ? merged.length : toList.length) +
      (field === 'cc' ? merged.length : ccList.length) +
      (field === 'bcc' ? merged.length : bccList.length);

    if (nextTotal > MAIL_MAX_RECIPIENTS) {
      setFieldErrors((prev) => ({
        ...prev,
        [field]: `Tối đa ${MAIL_MAX_RECIPIENTS} người nhận cho mỗi thư.`,
      }));
      return { nextList: existing, hasInvalid: true };
    }

    setList(merged);
    if (invalid.length > 0) {
      setRaw(invalid.join(', '));
      setFieldErrors((prev) => ({
        ...prev,
        [field]: `Địa chỉ email không hợp lệ: ${invalid.join(', ')}`,
      }));
      return { nextList: merged, hasInvalid: true };
    }

    setRaw('');
    setFieldErrors((prev) => ({ ...prev, [field]: undefined, form: undefined }));
    return { nextList: merged, hasInvalid: false };
  };

  const handleSendClick = () => {
    if (readOnly || sending || conflict) return;

    const toRes = commitRecipientField('to', toInput, toList, setToList, setToInput);
    const ccRes = commitRecipientField('cc', ccInput, ccList, setCcList, setCcInput);
    const bccRes = commitRecipientField('bcc', bccInput, bccList, setBccList, setBccInput);

    if (toRes.hasInvalid || ccRes.hasInvalid || bccRes.hasInvalid) {
      return;
    }
    const resolvedTotalRecipients =
      toRes.nextList.length + ccRes.nextList.length + bccRes.nextList.length;
    if (resolvedTotalRecipients > MAIL_MAX_RECIPIENTS) {
      setFieldErrors((prev) => ({
        ...prev,
        to: `Tối đa ${MAIL_MAX_RECIPIENTS} người nhận cho mỗi thư.`,
      }));
      return;
    }
    if (resolvedTotalRecipients === 0) {
      setFieldErrors((prev) => ({
        ...prev,
        to: 'Vui lòng nhập ít nhất một địa chỉ người nhận hợp lệ.',
      }));
      return;
    }

    setFieldErrors({});
    onSend({
      draftId: initialDraft.draftId ?? null,
      mode: initialDraft.mode,
      replyToMessageId: initialDraft.replyToMessageId ?? null,
      to: toRes.nextList,
      cc: ccRes.nextList,
      bcc: bccRes.nextList,
      subject: subject.trim(),
      bodyText,
      attachments,
      signatureId: signatureId || null,
      quotedText: quoteOmitted ? null : quotedText,
      expectedDraftVersion: initialDraft.draftVersion,
      expectedContentHash: initialDraft.draftContentHash,
    });
  };

  const handleRemoveAttachment = (attachmentId: string) => {
    setRemovedAttachmentIds((prev) => (prev.includes(attachmentId) ? prev : [...prev, attachmentId]));
    onRemoveAttachment?.(attachmentId);
  };

  const allRecipientEmails = useMemo(
    () => [...toList, ...ccList, ...bccList],
    [bccList, ccList, toList],
  );

  const pickSuggestedRecipient = (
    field: RecipientFieldKey,
    email: string,
    rawInput: string,
    existing: string[],
    setList: (next: string[]) => void,
    setRaw: (val: string) => void,
  ) => {
    const normalized = email.trim().toLowerCase();
    if (!normalized) return;
    const { prefix } = splitRecipientInputPrefix(rawInput);
    const parsedPrefix = prefix ? parseEmailInputList(prefix) : { valid: [], invalid: [] };
    const seen = new Set(existing);
    const merged = [...existing];
    for (const addr of [...parsedPrefix.valid, normalized]) {
      if (!seen.has(addr)) {
        seen.add(addr);
        merged.push(addr);
      }
    }
    const nextTotal =
      (field === 'to' ? merged.length : toList.length) +
      (field === 'cc' ? merged.length : ccList.length) +
      (field === 'bcc' ? merged.length : bccList.length);
    if (nextTotal > MAIL_MAX_RECIPIENTS) {
      setFieldErrors((prev) => ({
        ...prev,
        [field]: `Tối đa ${MAIL_MAX_RECIPIENTS} người nhận cho mỗi thư.`,
      }));
      return;
    }
    setList(merged);
    if (parsedPrefix.invalid.length > 0) {
      setRaw(parsedPrefix.invalid.join(', '));
      setFieldErrors((prev) => ({
        ...prev,
        [field]: `Địa chỉ email không hợp lệ: ${parsedPrefix.invalid.join(', ')}`,
      }));
      return;
    }
    setRaw('');
    setFieldErrors((prev) => ({ ...prev, [field]: undefined, form: undefined }));
  };

  return (
    <section
      aria-label={MODE_TITLES[initialDraft.mode]}
      data-testid="mail-composer"
      data-drop-active={isDraggingFiles ? 'true' : undefined}
      onDragEnter={handleComposerDragEnter}
      onDragOver={handleComposerDragOver}
      onDragLeave={handleComposerDragLeave}
      onDrop={handleComposerDrop}
      className={cn(
        'relative flex flex-col gap-3 rounded-xl border border-border bg-card p-4 text-card-foreground shadow-xs transition-colors',
        isDraggingFiles && 'border-dashed border-primary bg-primary/5',
        className,
      )}
    >
      {isDraggingFiles && (
        <div
          role="status"
          aria-live="polite"
          data-testid="mail-composer-dropzone-overlay"
          className="pointer-events-none absolute inset-0 z-40 flex flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed border-primary bg-background/90 p-6 text-center text-foreground"
        >
          <MailUploadIcon className="size-6 text-primary" />
          <p className="text-sm font-medium">{l.dropzoneTitle}</p>
          <p className="text-xs text-muted-foreground">{l.dropzoneHint}</p>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">{MODE_TITLES[initialDraft.mode]}</h2>
          <span role="status">
            <Badge variant="outline" data-testid="mail-composer-visibility-badge">
              {visibilityPending ? 'Chưa lưu quyền xem' : visibility === 'shared' ? 'Nháp chung' : 'Nháp riêng tư'}
            </Badge>
          </span>
          {shareable && !readOnly && (visibility === 'author_only' || canUnshare) && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={sending || Boolean(conflict) || visibilityToggleBusy}
              onClick={() => {
                if (visibilityToggleBusy || visibilityToggleLockedRef.current) return;
                const next = visibility === 'shared' ? 'author_only' : 'shared';
                setVisibility(next);
                if (onSaveDraft) {
                  visibilityToggleLockedRef.current = true;
                  setVisibilitySaveInFlight(true);
                  setUnconfirmedToggle({
                    baseDraftId: initialDraft.draftId ?? null,
                    baseVersion: initialDraft.draftVersion,
                    baseConfirmed: effectiveConfirmedVisibility,
                  });
                  lastNotifiedFieldsRef.current = JSON.stringify([
                    toList,
                    ccList,
                    bccList,
                    subject,
                    bodyText,
                    signatureId,
                    next,
                    quoteOmitted,
                  ]);
                  // Saved at once: closing the composer drops a pending autosave.
                  onSaveDraft({ ...currentDraftState(), visibility: next });
                }
              }}
              data-testid="mail-composer-share-btn"
              className="max-md:min-h-11"
            >
              {visibility === 'shared' ? 'Đặt lại riêng tư' : 'Chia sẻ nháp'}
            </Button>
          )}
          {totalRecipients > 0 && (
            <span className="text-xs text-muted-foreground tabular-nums">
              {totalRecipients}/{MAIL_MAX_RECIPIENTS} người nhận
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          {!showCc && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={readOnly}
              onClick={() => setShowCc(true)}
              data-testid="mail-composer-show-cc-btn"
            >
              Cc
            </Button>
          )}
          {!showBcc && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={readOnly}
              onClick={() => setShowBcc(true)}
              data-testid="mail-composer-show-bcc-btn"
            >
              Bcc
            </Button>
          )}
          {onClose && (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="Đóng khung soạn thư"
              onClick={onClose}
              data-testid="mail-composer-close-btn"
            >
              <NavIcon name="close" />
            </Button>
          )}
        </div>
      </div>

      {initialDraft.tainted && (
        <div
          className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-proposal/50 bg-proposal/10 px-3 py-2 text-xs text-foreground"
          data-testid="mail-composer-ai-banner"
        >
          <Badge variant="proposal">Gợi ý AI</Badge>
          <span>
            Bản nháp do AI đề xuất{visibility === 'author_only' && !visibilityPending ? ' (chỉ mình bạn thấy)' : ''}. Hãy kiểm tra kỹ nội dung và người nhận trước khi bấm Gửi email.
            {initialDraft.cautionNote ? ` (${initialDraft.cautionNote})` : ''}
          </span>
        </div>
      )}

      {conflict && conflict.code === 'DRAFT_CONFLICT' && (
        <Alert
          variant="destructive"
          className="border-destructive/40 bg-destructive/10"
          data-testid="mail-draft-conflict-banner"
        >
          <MailAlertIcon />
          <AlertTitle>Xung đột phiên bản bản nháp (409 DRAFT_CONFLICT)</AlertTitle>
          <AlertDescription className="flex flex-col gap-2">
            <span>
              {conflict.message ||
                `Bản nháp này vừa được ${conflict.updatedByName || 'một thành viên khác'} cập nhật lên phiên bản mới hơn. Hãy chọn tải lại hoặc ghi đè trước khi gửi.`}
            </span>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {onReloadDraft && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={onReloadDraft}
                  data-testid="mail-conflict-reload-btn"
                >
                  Tải lại bản mới nhất
                </Button>
              )}
              {onOverwriteDraft && (
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  onClick={() => onOverwriteDraft(currentDraftState())}
                  data-testid="mail-conflict-overwrite-btn"
                >
                  Ghi đè bằng bản của tôi
                </Button>
              )}
            </div>
          </AlertDescription>
        </Alert>
      )}

      <div className="flex flex-col gap-2">
        <RecipientChipField
          fieldKey="to"
          label="Đến"
          chips={toList}
          excludeEmails={allRecipientEmails}
          contactSuggestions={contactSuggestions}
          inputValue={toInput}
          errorText={fieldErrors.to ?? null}
          disabled={readOnly || sending}
          onInputChange={setToInput}
          onCommitInput={(rawOverride) => {
            commitRecipientField('to', rawOverride ?? toInput, toList, setToList, setToInput);
          }}
          onPickSuggestion={(email) =>
            pickSuggestedRecipient('to', email, toInput, toList, setToList, setToInput)
          }
          onRemoveChip={(email) => setToList((prev) => prev.filter((item) => item !== email))}
        />

        {showCc && (
          <RecipientChipField
            fieldKey="cc"
            label="Cc"
            chips={ccList}
            excludeEmails={allRecipientEmails}
            contactSuggestions={contactSuggestions}
            inputValue={ccInput}
            errorText={fieldErrors.cc ?? null}
            disabled={readOnly || sending}
            onInputChange={setCcInput}
            onCommitInput={(rawOverride) => {
              commitRecipientField('cc', rawOverride ?? ccInput, ccList, setCcList, setCcInput);
            }}
            onPickSuggestion={(email) =>
              pickSuggestedRecipient('cc', email, ccInput, ccList, setCcList, setCcInput)
            }
            onRemoveChip={(email) => setCcList((prev) => prev.filter((item) => item !== email))}
          />
        )}

        {showBcc && (
          <RecipientChipField
            fieldKey="bcc"
            label="Bcc"
            chips={bccList}
            excludeEmails={allRecipientEmails}
            contactSuggestions={contactSuggestions}
            inputValue={bccInput}
            errorText={fieldErrors.bcc ?? null}
            disabled={readOnly || sending}
            onInputChange={setBccInput}
            onCommitInput={(rawOverride) => {
              commitRecipientField('bcc', rawOverride ?? bccInput, bccList, setBccList, setBccInput);
            }}
            onPickSuggestion={(email) =>
              pickSuggestedRecipient('bcc', email, bccInput, bccList, setBccList, setBccInput)
            }
            onRemoveChip={(email) => setBccList((prev) => prev.filter((item) => item !== email))}
          />
        )}

        <div className="flex flex-col gap-1">
          <label htmlFor={subjectId} className="sr-only">
            Tiêu đề email
          </label>
          <Input
            id={subjectId}
            type="text"
            value={subject}
            disabled={readOnly || sending}
            placeholder="Tiêu đề email"
            data-testid="mail-composer-subject-input"
            onChange={(e) => setSubject(e.target.value)}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-2 py-1">
            <div
              role="toolbar"
              aria-label={l.formatToolbarLabel}
              data-testid="mail-composer-format-toolbar"
              className="flex flex-wrap items-center gap-1"
            >
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={readOnly || sending}
                aria-label={l.bulletListAria}
                data-testid="mail-composer-bullet-list-btn"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => handleApplyList('bullet')}
                className="gap-1 max-md:min-h-11 max-md:min-w-11"
              >
                <MailListIcon className="size-3.5" />
                <span>{l.bulletListLabel}</span>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={readOnly || sending}
                aria-label={l.numberedListAria}
                data-testid="mail-composer-numbered-list-btn"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => handleApplyList('number')}
                className="gap-1 max-md:min-h-11 max-md:min-w-11"
              >
                <MailListOrderedIcon className="size-3.5" />
                <span>{l.numberedListLabel}</span>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={readOnly || sending}
                aria-label={l.insertLinkAria}
                aria-expanded={linkPanelOpen}
                aria-controls={linkPanelOpen ? linkPanelId : undefined}
                data-testid="mail-composer-link-btn"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  if (linkPanelOpen) {
                    closeLinkPanel(true);
                  } else {
                    openLinkPanel();
                  }
                }}
                className="gap-1 max-md:min-h-11 max-md:min-w-11"
              >
                <MailLinkIcon className="size-3.5" />
                <span>{l.insertLinkLabel}</span>
              </Button>
            </div>
            <span className="text-xs text-muted-foreground">{l.plainTextNote}</span>
          </div>

          {linkPanelOpen && (
            <div
              id={linkPanelId}
              role="region"
              aria-label={l.linkPanelLabel}
              data-testid="mail-composer-link-panel"
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  closeLinkPanel(true);
                }
              }}
              className="flex flex-col gap-2 rounded-lg border border-border bg-muted/40 p-3"
            >
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <label htmlFor={linkUrlId} className="text-xs font-medium text-foreground">
                    {l.linkUrlLabel}
                  </label>
                  <Input
                    ref={linkUrlInputRef}
                    id={linkUrlId}
                    type="url"
                    inputMode="url"
                    autoComplete="off"
                    value={linkUrlInput}
                    disabled={readOnly || sending}
                    placeholder={l.linkUrlPlaceholder}
                    aria-invalid={linkError ? true : undefined}
                    aria-describedby={linkError ? linkErrorId : undefined}
                    data-testid="mail-composer-link-url-input"
                    onChange={(event) => {
                      setLinkUrlInput(event.target.value);
                      if (linkError) setLinkError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        handleInsertLink();
                      }
                    }}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor={linkLabelId} className="text-xs font-medium text-foreground">
                    {l.linkTextLabel}
                  </label>
                  <Input
                    id={linkLabelId}
                    type="text"
                    autoComplete="off"
                    value={linkLabelInput}
                    disabled={readOnly || sending}
                    placeholder={l.linkTextPlaceholder}
                    data-testid="mail-composer-link-label-input"
                    onChange={(event) => setLinkLabelInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        handleInsertLink();
                      }
                    }}
                  />
                </div>
              </div>
              {linkError && (
                <p
                  id={linkErrorId}
                  role="alert"
                  data-testid="mail-composer-link-error"
                  className="text-xs text-destructive"
                >
                  {linkError}
                </p>
              )}
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => closeLinkPanel(true)}
                  data-testid="mail-composer-link-cancel-btn"
                  className="max-md:min-h-11"
                >
                  {l.linkCancel}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={readOnly || sending}
                  onClick={handleInsertLink}
                  data-testid="mail-composer-link-submit-btn"
                  className="max-md:min-h-11"
                >
                  {l.linkInsertSubmit}
                </Button>
              </div>
            </div>
          )}

          <label htmlFor={bodyId} className="sr-only">
            Nội dung email
          </label>
          <Textarea
            ref={bodyTextareaRef}
            id={bodyId}
            value={bodyText}
            disabled={readOnly || sending}
            placeholder="Nhập nội dung thư..."
            rows={6}
            data-testid="mail-composer-body-input"
            onChange={(e) => {
              setBodyText(e.target.value);
              if (linkPanelOpen && typeof e.target.selectionStart === 'number') {
                pendingSelectionRef.current = {
                  start: e.target.selectionStart,
                  end:
                    typeof e.target.selectionEnd === 'number'
                      ? e.target.selectionEnd
                      : e.target.selectionStart,
                };
              }
            }}
            onSelect={(e) => {
              if (!linkPanelOpen) return;
              const target = e.currentTarget;
              if (typeof target.selectionStart === 'number') {
                pendingSelectionRef.current = {
                  start: target.selectionStart,
                  end:
                    typeof target.selectionEnd === 'number'
                      ? target.selectionEnd
                      : target.selectionStart,
                };
              }
            }}
            onKeyDown={handleBodyKeyDown}
            className="min-h-36"
          />
        </div>
      </div>

      {signatures.length > 0 && (
        <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/30 p-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor={signatureSelectId} className="text-xs font-medium text-muted-foreground">
              Chữ ký
            </label>
            <NativeSelect
              id={signatureSelectId}
              size="sm"
              value={signatureId}
              disabled={readOnly || sending}
              data-testid="mail-composer-signature-select"
              onChange={(e) => setSignatureId(e.target.value)}
            >
              <NativeSelectOption value="">Không dùng chữ ký</NativeSelectOption>
              {signatures.map((sig) => (
                <NativeSelectOption key={sig.id} value={sig.id}>
                  {sig.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          {activeSignature && (
            <pre
              className="whitespace-pre-wrap break-words border-t border-border pt-2 font-sans text-xs text-muted-foreground"
              data-testid="mail-composer-signature-preview"
            >
              {activeSignature.markdown}
            </pre>
          )}
        </div>
      )}

      {quotedText && (
        <div
          className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/30 p-2.5"
          data-testid="mail-composer-quote"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 max-md:min-h-11">
              <Checkbox
                id={quoteToggleId}
                checked={!quoteOmitted}
                disabled={readOnly || sending}
                onCheckedChange={(checked) => setQuoteOmitted(checked !== true)}
                data-testid="mail-composer-quote-toggle"
              />
              <label htmlFor={quoteToggleId} className="text-xs font-medium text-muted-foreground">
                {l.quoteToggle}
              </label>
            </div>
            {!quoteOmitted && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-expanded={quoteOpen}
                aria-controls={quoteOpen ? quotePreviewId : undefined}
                onClick={() => setQuoteOpen((open) => !open)}
                data-testid="mail-composer-quote-show-btn"
                className="max-md:min-h-11"
              >
                {quoteOpen ? l.quoteHide : l.quoteShow}
              </Button>
            )}
          </div>
          {!quoteOmitted && quoteOpen && (
            <pre
              id={quotePreviewId}
              role="region"
              aria-label={l.quoteRegion}
              tabIndex={0}
              className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words border-t border-border pt-2 font-sans text-xs text-muted-foreground"
              data-testid="mail-composer-quote-preview"
            >
              {quotedText}
            </pre>
          )}
        </div>
      )}

      {(attachments.length > 0 || attachmentSlot) && (
        <div className="flex flex-col gap-2" data-testid="mail-composer-attachments">
          {attachmentSlot}
          {attachments.length > 0 && (
            <ul className="flex flex-wrap gap-2">
              {attachments.map((att) => (
                <li
                  key={att.id}
                  data-testid={`mail-composer-attachment-${att.id}`}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-muted/40 px-2.5 py-1 text-xs text-foreground"
                >
                  <MailPaperclipIcon className="size-3.5 text-muted-foreground" />
                  <span className="max-w-44 truncate">{sanitizeAttachmentFilename(att.filename)}</span>
                  <span className="text-muted-foreground">({formatAttachmentSize(att.sizeBytes)})</span>
                  {!readOnly && !sending && (
                    <button
                      type="button"
                      aria-label={`Gỡ tệp ${sanitizeAttachmentFilename(att.filename)}`}
                      data-testid={`mail-composer-attachment-remove-${att.id}`}
                      onClick={() => handleRemoveAttachment(att.id)}
                      className="inline-flex size-5 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground max-md:min-h-11 max-md:min-w-11"
                    >
                      <NavIcon name="close" className="size-3" />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {onAttachFiles && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={readOnly || sending || visibilityPending}
              onClick={onAttachFiles}
              data-testid="mail-composer-attach-btn"
            >
              <MailPaperclipIcon />
              <span>Đính kèm tệp</span>
            </Button>
          )}
          {aiEnabled && onRequestAiDraft && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              loading={aiDraftLoading}
              disabled={readOnly || sending || aiDraftLoading}
              onClick={onRequestAiDraft}
              data-testid="mail-composer-ai-draft-btn"
              className="max-md:min-h-11"
            >
              <NavIcon name="appAi" className="text-proposal" />
              <span>{aiDraftLabel}</span>
            </Button>
          )}
          {onSaveDraft && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              loading={saving}
              disabled={readOnly || sending}
              onClick={() => onSaveDraft(currentDraftState())}
              data-testid="mail-composer-save-draft-btn"
            >
              Lưu nháp
            </Button>
          )}
          {onDiscard && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={readOnly || sending || Boolean(conflict)}
              onClick={onDiscard}
              data-testid="mail-composer-discard-btn"
              className="max-md:min-h-11"
            >
              <MailTrashIcon />
              <span>Bỏ nháp</span>
            </Button>
          )}
        </div>

        <div className="flex items-center gap-2">
          {onClose && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={sending}
              onClick={onClose}
              data-testid="mail-composer-cancel-btn"
            >
              Hủy
            </Button>
          )}
          <Button
            type="button"
            variant="default"
            loading={sending}
            disabled={readOnly || Boolean(conflict)}
            onClick={handleSendClick}
            data-testid="mail-composer-send-btn"
          >
            <MailSendIcon />
            <span>Gửi email</span>
          </Button>
        </div>
      </div>
    </section>
  );
}
