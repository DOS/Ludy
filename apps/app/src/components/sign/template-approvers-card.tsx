// SPDX-License-Identifier: AGPL-3.0-only
// Template default pre-send internal approvers configuration card (#6347, Slice 9b).
import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  SIGN_APPROVAL_MODES,
  SIGN_MAX_APPROVERS,
  type SignApprovalMode,
  type SignTemplateApproverRecord,
} from '../../lib/sign-api.ts';

export interface ApprovalOrgMemberOption {
  userId: string;
  displayName: string | null;
  email: string;
  role: string;
}

export interface TemplateApproversCardProps {
  templateId: string;
  initialMode: SignApprovalMode;
  initialApprovers: readonly SignTemplateApproverRecord[];
  members: readonly ApprovalOrgMemberOption[];
  editable: boolean;
  saving?: boolean | undefined;
  onSave: (input: {
    approvalMode: SignApprovalMode;
    approvers: Array<{ userId: string; stepOrder: number }>;
  }) => Promise<unknown>;
}

export function memberOptionLabel(member: Pick<ApprovalOrgMemberOption, 'displayName' | 'email' | 'userId'>): string {
  const name = member.displayName?.trim();
  if (name && member.email) return `${name} (${member.email})`;
  return name || member.email || member.userId;
}

export function TemplateApproversCard({
  templateId,
  initialMode,
  initialApprovers,
  members,
  editable,
  saving = false,
  onSave,
}: TemplateApproversCardProps) {
  const t = useTranslations('sign.templates.approvers');
  const tMode = useTranslations('sign.approval.modes');

  const assignableMembers = useMemo(
    () => members.filter((m) => m.role === 'owner' || m.role === 'admin' || m.role === 'member'),
    [members],
  );

  const memberNameById = useMemo(
    () => new Map(assignableMembers.map((m) => [m.userId, memberOptionLabel(m)])),
    [assignableMembers],
  );

  const [mode, setMode] = useState<SignApprovalMode>(initialMode);
  const [approvers, setApprovers] = useState<Array<{ userId: string; label: string }>>(() =>
    [...initialApprovers]
      .sort((a, b) => a.stepOrder - b.stepOrder)
      .map((a) => ({ userId: a.approverUserId, label: a.approverName })),
  );
  const [selectedUserId, setSelectedUserId] = useState('');
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    setDirty(false);
    setSelectedUserId('');
  }, [templateId]);

  useEffect(() => {
    if (dirty) return;
    setMode(initialMode);
    setApprovers(
      [...initialApprovers]
        .sort((a, b) => a.stepOrder - b.stepOrder)
        .map((a) => ({ userId: a.approverUserId, label: a.approverName })),
    );
  }, [templateId, initialMode, initialApprovers, dirty]);

  const availableMembers = useMemo(() => {
    const used = new Set(approvers.map((a) => a.userId));
    return assignableMembers.filter((m) => !used.has(m.userId));
  }, [assignableMembers, approvers]);

  useEffect(() => {
    if (selectedUserId && availableMembers.some((m) => m.userId === selectedUserId)) return;
    setSelectedUserId(availableMembers[0]?.userId ?? '');
  }, [availableMembers, selectedUserId]);

  const handleAdd = () => {
    if (!editable || !selectedUserId || approvers.length >= SIGN_MAX_APPROVERS) return;
    const member = assignableMembers.find((m) => m.userId === selectedUserId);
    const label = member ? memberOptionLabel(member) : selectedUserId;
    setApprovers((prev) => [...prev, { userId: selectedUserId, label }]);
    setDirty(true);
  };

  const handleRemove = (index: number) => {
    if (!editable) return;
    setApprovers((prev) => prev.filter((_, i) => i !== index));
    setDirty(true);
  };

  const handleMove = (index: number, delta: -1 | 1) => {
    if (!editable) return;
    const target = index + delta;
    if (target < 0 || target >= approvers.length) return;
    setApprovers((prev) => {
      const next = [...prev];
      const current = next[index]!;
      next[index] = next[target]!;
      next[target] = current;
      return next;
    });
    setDirty(true);
  };

  const handleSave = async () => {
    try {
      await onSave({
        approvalMode: mode,
        approvers: approvers.map((a, idx) => ({ userId: a.userId, stepOrder: idx + 1 })),
      });
      setDirty(false);
    } catch {
      // Parent mutation handler toasts the error; keep dirty state so user can retry.
    }
  };

  return (
    <Card className="min-w-0" data-testid="sign-tpl-approvers-card">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-2">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-base">{t('title')}</CardTitle>
            {approvers.length > 0 ? (
              <Badge variant="secondary" data-testid="sign-tpl-approvers-count-badge">
                {t('countBadge', { count: String(approvers.length) })}
              </Badge>
            ) : null}
          </div>
          <CardDescription className="text-xs">{t('description')}</CardDescription>
        </div>
        {editable ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            loading={saving}
            disabled={saving || !dirty}
            onClick={() => void handleSave()}
            data-testid="sign-tpl-save-approvers-btn"
          >
            {t('saveButton')}
          </Button>
        ) : null}
      </CardHeader>

      <CardContent className="space-y-3 text-xs">
        {approvers.length > 0 ? (
          <Alert data-testid="sign-tpl-approvers-autosend-notice">
            <AlertDescription>{t('autoSendDisabledNotice')}</AlertDescription>
          </Alert>
        ) : null}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="min-w-0 space-y-1">
            <Label htmlFor="sign-tpl-approval-mode">{t('modeLabel')}</Label>
            <NativeSelect
              id="sign-tpl-approval-mode"
              disabled={!editable || saving}
              className="min-h-11 w-full [&_select]:min-h-11"
              value={mode}
              onChange={(e) => {
                setMode(e.target.value as SignApprovalMode);
                setDirty(true);
              }}
              data-testid="sign-tpl-approval-mode-select"
            >
              {SIGN_APPROVAL_MODES.map((m) => (
                <NativeSelectOption key={m} value={m}>
                  {tMode(m)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          {editable ? (
            <div className="min-w-0 space-y-1">
              <Label htmlFor="sign-tpl-approver-picker">{t('addLabel')}</Label>
              <div className="flex min-w-0 items-center gap-2">
                <NativeSelect
                  id="sign-tpl-approver-picker"
                  disabled={saving || availableMembers.length === 0 || approvers.length >= SIGN_MAX_APPROVERS}
                  className="min-h-11 min-w-0 flex-1 [&_select]:min-h-11 [&_select]:w-full [&_select]:min-w-0"
                  value={selectedUserId}
                  onChange={(e) => setSelectedUserId(e.target.value)}
                  data-testid="sign-tpl-approver-select"
                >
                  {availableMembers.length === 0 ? (
                    <NativeSelectOption value="">{t('noMoreMembersOption')}</NativeSelectOption>
                  ) : (
                    availableMembers.map((m) => (
                      <NativeSelectOption key={m.userId} value={m.userId}>
                        {memberOptionLabel(m)}
                      </NativeSelectOption>
                    ))
                  )}
                </NativeSelect>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 shrink-0"
                  disabled={saving || !selectedUserId || approvers.length >= SIGN_MAX_APPROVERS}
                  onClick={handleAdd}
                  data-testid="sign-tpl-add-approver-btn"
                >
                  {t('addButton')}
                </Button>
              </div>
            </div>
          ) : null}
        </div>

        {approvers.length === 0 ? (
          <p className="text-muted-foreground" data-testid="sign-tpl-approvers-empty">
            {t('emptyHint')}
          </p>
        ) : (
          <ul className="space-y-2" data-testid="sign-tpl-approvers-list">
            {approvers.map((item, idx) => (
              <li
                key={item.userId}
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 p-2.5"
                data-testid={`sign-tpl-approver-row-${idx}`}
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <Badge variant="outline">#{idx + 1}</Badge>
                  <span className="min-w-0 flex-1 font-medium text-foreground [overflow-wrap:anywhere]">
                    {memberNameById.get(item.userId) ?? item.label}
                  </span>
                </div>
                {editable ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {mode === 'sequential' ? (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="min-h-11"
                          disabled={saving || idx === 0}
                          onClick={() => handleMove(idx, -1)}
                          aria-label={t('moveUpAria', { name: memberNameById.get(item.userId) ?? item.label })}
                          data-testid={`sign-tpl-approver-up-${idx}`}
                        >
                          {t('moveUp')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="min-h-11"
                          disabled={saving || idx === approvers.length - 1}
                          onClick={() => handleMove(idx, 1)}
                          aria-label={t('moveDownAria', { name: memberNameById.get(item.userId) ?? item.label })}
                          data-testid={`sign-tpl-approver-down-${idx}`}
                        >
                          {t('moveDown')}
                        </Button>
                      </>
                    ) : null}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="min-h-11 text-destructive hover:text-destructive"
                      disabled={saving}
                      onClick={() => handleRemove(idx)}
                      aria-label={t('removeAria', { name: memberNameById.get(item.userId) ?? item.label })}
                      data-testid={`sign-tpl-approver-remove-${idx}`}
                    >
                      {t('remove')}
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
