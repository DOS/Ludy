// SPDX-License-Identifier: AGPL-3.0-only
// Modular Custom Questions Builder for Project Intake Forms v2 (#8703, Wave 19A Slice 3).
// Shared across Create and In-Place Edit dialogs: up to 8 typed fields (text, textarea, select, date, url),
// auto-derived deduplicated ASCII slug keys, keyboard-accessible up/down reorder, and WCAG 2.2 AA touch targets.
import { useTranslations } from 'use-intl';
import {
  PROJECT_INTAKE_CUSTOM_QUESTION_LABEL_MAX,
  PROJECT_INTAKE_CUSTOM_QUESTION_OPTION_MAX,
  PROJECT_INTAKE_CUSTOM_QUESTION_OPTIONS_MAX,
  PROJECT_INTAKE_CUSTOM_QUESTION_OPTIONS_MIN,
  PROJECT_INTAKE_CUSTOM_QUESTION_PLACEHOLDER_MAX,
  PROJECT_INTAKE_CUSTOM_QUESTION_TYPES,
  PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX,
  type ProjectIntakeCustomQuestionType,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  createEmptyIntakeCustomQuestionDraft,
  deriveIntakeCustomQuestionKey,
  type IntakeCustomQuestionDraft,
  type IntakeCustomQuestionValidationErrorCode,
} from '../../lib/project-portal.ts';
import { ErrorText } from '../ui.tsx';

let draftUidSeq = 0;

function nextDraftUid(): string {
  draftUidSeq += 1;
  return `draft-q-${draftUidSeq}`;
}

export function ProjectIntakeCustomQuestionsEditor({
  questions,
  onChange,
  disabled = false,
  idPrefix,
  testIdPrefix,
  error,
}: {
  questions: readonly IntakeCustomQuestionDraft[];
  onChange: (next: IntakeCustomQuestionDraft[]) => void;
  disabled?: boolean | undefined;
  idPrefix: string;
  testIdPrefix: string;
  error?: string | null | undefined;
}) {
  const t = useTranslations('projects.intake.admin.customQuestions');

  const canAdd = questions.length < PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX;

  const handleAdd = () => {
    if (!canAdd || disabled) return;
    const existingKeys = new Set(questions.map((q) => q.key));
    const draft = createEmptyIntakeCustomQuestionDraft(existingKeys, questions.length + 1, nextDraftUid());
    onChange([...questions, draft]);
  };

  const handleRemove = (index: number) => {
    if (disabled) return;
    onChange(questions.filter((_, i) => i !== index));
  };

  const handleMove = (index: number, delta: -1 | 1) => {
    if (disabled) return;
    const target = index + delta;
    if (target < 0 || target >= questions.length) return;
    const next = [...questions];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(target, 0, moved);
    onChange(next);
  };

  const handleLabelChange = (index: number, nextLabel: string) => {
    const otherKeys = new Set(questions.filter((_, i) => i !== index).map((q) => q.key));
    onChange(
      questions.map((item, i) => {
        if (i !== index) return item;
        const nextKey = item.keyLocked
          ? item.key
          : deriveIntakeCustomQuestionKey(nextLabel, otherKeys, i + 1);
        return { ...item, label: nextLabel, key: nextKey };
      }),
    );
  };

  const handleTypeChange = (index: number, nextType: ProjectIntakeCustomQuestionType) => {
    onChange(
      questions.map((item, i) => {
        if (i !== index) return item;
        const nextOptions =
          nextType === 'select'
            ? item.options.length >= PROJECT_INTAKE_CUSTOM_QUESTION_OPTIONS_MIN
              ? item.options
              : ['', '']
            : item.options;
        return { ...item, type: nextType, options: nextOptions };
      }),
    );
  };

  const handleRequiredChange = (index: number, required: boolean) => {
    onChange(questions.map((item, i) => (i === index ? { ...item, required } : item)));
  };

  const handlePlaceholderChange = (index: number, placeholder: string) => {
    onChange(questions.map((item, i) => (i === index ? { ...item, placeholder } : item)));
  };

  const handleOptionChange = (questionIndex: number, optionIndex: number, value: string) => {
    onChange(
      questions.map((item, i) => {
        if (i !== questionIndex) return item;
        const nextOptions = item.options.map((opt, j) => (j === optionIndex ? value : opt));
        return { ...item, options: nextOptions };
      }),
    );
  };

  const handleAddOption = (questionIndex: number) => {
    onChange(
      questions.map((item, i) => {
        if (i !== questionIndex) return item;
        if (item.options.length >= PROJECT_INTAKE_CUSTOM_QUESTION_OPTIONS_MAX) return item;
        return { ...item, options: [...item.options, ''] };
      }),
    );
  };

  const handleRemoveOption = (questionIndex: number, optionIndex: number) => {
    onChange(
      questions.map((item, i) => {
        if (i !== questionIndex) return item;
        if (item.options.length <= PROJECT_INTAKE_CUSTOM_QUESTION_OPTIONS_MIN) return item;
        return { ...item, options: item.options.filter((_, j) => j !== optionIndex) };
      }),
    );
  };

  return (
    <fieldset
      className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
      data-testid={`${testIdPrefix}-builder`}
    >
      <legend className="sr-only">{t('heading')}</legend>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-foreground" aria-hidden="true">
            {t('heading')}
          </span>
          <Badge variant="outline" className="tabular-nums" data-testid={`${testIdPrefix}-count`}>
            {t('countBadge', { count: questions.length, max: PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX })}
          </Badge>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 gap-1.5"
          disabled={disabled || !canAdd}
          data-testid={`${testIdPrefix}-add-btn`}
          onClick={handleAdd}
        >
          <ProjectIcon name="plus" className="size-3.5" />
          <span>{t('addBtn')}</span>
        </Button>
      </div>

      <p className="text-xs text-muted-foreground">{t('hint', { max: PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX })}</p>

      {error && <ErrorText>{error}</ErrorText>}

      {questions.length > 0 && (
        <div className="space-y-3" data-testid={`${testIdPrefix}-list`}>
          {questions.map((q, index) => {
            const labelId = `${idPrefix}-q-${index}-label`;
            const typeId = `${idPrefix}-q-${index}-type`;
            const placeholderId = `${idPrefix}-q-${index}-placeholder`;
            const requiredId = `${idPrefix}-q-${index}-required`;

            return (
              <div
                key={q.uid}
                className="space-y-3 rounded-lg border border-border bg-card p-3"
                data-testid={`${testIdPrefix}-item-${index}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      {t('questionIndex', { index: index + 1 })}
                    </span>
                    <span
                      className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
                      data-testid={`${testIdPrefix}-key-${index}`}
                    >
                      {q.key}
                    </span>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="min-h-11 min-w-11 px-2 md:min-h-8 md:min-w-8"
                      disabled={disabled || index === 0}
                      aria-label={t('moveUpAria', { index: index + 1 })}
                      data-testid={`${testIdPrefix}-move-up-${index}`}
                      onClick={() => handleMove(index, -1)}
                    >
                      <ProjectIcon name="arrowUp" className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="min-h-11 min-w-11 px-2 md:min-h-8 md:min-w-8"
                      disabled={disabled || index === questions.length - 1}
                      aria-label={t('moveDownAria', { index: index + 1 })}
                      data-testid={`${testIdPrefix}-move-down-${index}`}
                      onClick={() => handleMove(index, 1)}
                    >
                      <ProjectIcon name="arrowDown" className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="min-h-11 min-w-11 px-2 text-destructive hover:text-destructive md:min-h-8 md:min-w-8"
                      disabled={disabled}
                      aria-label={t('removeAria', { index: index + 1 })}
                      data-testid={`${testIdPrefix}-remove-${index}`}
                      onClick={() => handleRemove(index)}
                    >
                      <ProjectIcon name="trash" className="size-3.5" />
                    </Button>
                  </div>
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor={labelId}>{t('labelField')}</Label>
                    <Input
                      id={labelId}
                      data-testid={`${testIdPrefix}-label-${index}`}
                      maxLength={PROJECT_INTAKE_CUSTOM_QUESTION_LABEL_MAX}
                      value={q.label}
                      disabled={disabled}
                      placeholder={t('labelPlaceholder')}
                      onChange={(e) => handleLabelChange(index, e.target.value)}
                      className="min-h-11"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={typeId}>{t('typeField')}</Label>
                    <NativeSelect
                      id={typeId}
                      data-testid={`${testIdPrefix}-type-${index}`}
                      value={q.type}
                      disabled={disabled}
                      onChange={(e) => handleTypeChange(index, e.target.value as ProjectIntakeCustomQuestionType)}
                      className="w-full [&>select]:min-h-11"
                    >
                      {PROJECT_INTAKE_CUSTOM_QUESTION_TYPES.map((typeOption) => (
                        <NativeSelectOption key={typeOption} value={typeOption}>
                          {t(`types.${typeOption}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                </div>

                <div className="grid gap-3 sm:grid-cols-2 sm:items-end">
                  <div className="space-y-1.5">
                    <Label htmlFor={placeholderId}>{t('placeholderField')}</Label>
                    <Input
                      id={placeholderId}
                      data-testid={`${testIdPrefix}-placeholder-${index}`}
                      maxLength={PROJECT_INTAKE_CUSTOM_QUESTION_PLACEHOLDER_MAX}
                      value={q.placeholder}
                      disabled={disabled}
                      placeholder={t('placeholderHint')}
                      onChange={(e) => handlePlaceholderChange(index, e.target.value)}
                      className="min-h-11"
                    />
                  </div>
                  <label
                    htmlFor={requiredId}
                    className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground"
                  >
                    <Checkbox
                      id={requiredId}
                      checked={q.required}
                      disabled={disabled}
                      onCheckedChange={(checked) => handleRequiredChange(index, Boolean(checked))}
                      data-testid={`${testIdPrefix}-required-${index}`}
                    />
                    <span>{t('requiredField')}</span>
                  </label>
                </div>

                {q.type === 'select' && (
                  <div className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-medium text-foreground">{t('optionsLabel')}</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 gap-1 text-xs md:min-h-8"
                        disabled={disabled || q.options.length >= PROJECT_INTAKE_CUSTOM_QUESTION_OPTIONS_MAX}
                        data-testid={`${testIdPrefix}-add-option-${index}`}
                        onClick={() => handleAddOption(index)}
                      >
                        <ProjectIcon name="plus" className="size-3" />
                        <span>{t('addOptionBtn')}</span>
                      </Button>
                    </div>
                    <div className="space-y-2">
                      {q.options.map((opt, optIndex) => {
                        const optId = `${idPrefix}-q-${index}-opt-${optIndex}`;
                        return (
                          <div key={optId} className="flex items-center gap-2">
                            <Input
                              id={optId}
                              aria-label={t('optionInputAria', { index: optIndex + 1 })}
                              data-testid={`${testIdPrefix}-option-${index}-${optIndex}`}
                              maxLength={PROJECT_INTAKE_CUSTOM_QUESTION_OPTION_MAX}
                              value={opt}
                              disabled={disabled}
                              placeholder={t('optionPlaceholder', { index: optIndex + 1 })}
                              onChange={(e) => handleOptionChange(index, optIndex, e.target.value)}
                              className="min-h-11 flex-1"
                            />
                            {q.options.length > PROJECT_INTAKE_CUSTOM_QUESTION_OPTIONS_MIN && (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="min-h-11 min-w-11 px-2 text-destructive hover:text-destructive md:min-h-8 md:min-w-8"
                                disabled={disabled}
                                aria-label={t('removeOptionAria', { index: optIndex + 1 })}
                                data-testid={`${testIdPrefix}-remove-option-${index}-${optIndex}`}
                                onClick={() => handleRemoveOption(index, optIndex)}
                              >
                                <ProjectIcon name="remove" className="size-3.5" />
                              </Button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </fieldset>
  );
}

export function customQuestionValidationMessage(
  code: IntakeCustomQuestionValidationErrorCode,
  questionIndex: number | undefined,
  t: (key: string, values?: Record<string, string | number>) => string,
): string {
  const pos = (questionIndex ?? 0) + 1;
  switch (code) {
    case 'maxQuestions':
      return t('errors.maxQuestions', { max: PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX });
    case 'labelRequired':
      return t('errors.labelRequired', { index: pos });
    case 'labelTooLong':
      return t('errors.labelTooLong', { index: pos, max: PROJECT_INTAKE_CUSTOM_QUESTION_LABEL_MAX });
    case 'placeholderTooLong':
      return t('errors.placeholderTooLong', { index: pos, max: PROJECT_INTAKE_CUSTOM_QUESTION_PLACEHOLDER_MAX });
    case 'optionsMin':
      return t('errors.optionsMin', { index: pos, min: PROJECT_INTAKE_CUSTOM_QUESTION_OPTIONS_MIN });
    case 'optionsMax':
      return t('errors.optionsMax', { index: pos, max: PROJECT_INTAKE_CUSTOM_QUESTION_OPTIONS_MAX });
    case 'optionEmpty':
      return t('errors.optionEmpty', { index: pos });
    case 'optionTooLong':
      return t('errors.optionTooLong', { index: pos, max: PROJECT_INTAKE_CUSTOM_QUESTION_OPTION_MAX });
    case 'optionDuplicate':
      return t('errors.optionDuplicate', { index: pos });
    case 'duplicateKey':
      return t('errors.duplicateKey', { index: pos });
    case 'payloadTooLarge':
      return t('errors.payloadTooLarge');
    default:
      return t('errors.invalidKey', { index: pos });
  }
}
