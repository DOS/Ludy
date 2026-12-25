// SPDX-License-Identifier: AGPL-3.0-only
// Accessible workspace team roster picker for Bulk Send Step 2 (#12485, Wave 43B Slice 134).
import { SIGN_BULK_MAX_RECIPIENTS } from '@ludy/kernel-contract';
import { useMemo } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  BULK_TEAM_ROLES,
  countTeamMembersByRole,
  filterTeamMembers,
  resolveTeamMemberDisplayName,
  type BulkTeamMemberCandidate,
  type BulkTeamRoleFilter,
} from '../../features/sign/bulk-team-roster.ts';

export interface SignBulkTeamPickerProps {
  members: readonly BulkTeamMemberCandidate[];
  skippedDuplicateEmails: number;
  selectedIds: readonly string[];
  roleFilter: BulkTeamRoleFilter;
  onRoleFilterChange: (role: BulkTeamRoleFilter) => void;
  search: string;
  onSearchChange: (search: string) => void;
  onSelectAllActive: () => void;
  onSelectFiltered: () => void;
  onClearSelection: () => void;
  onToggleMember: (userId: string) => void;
  capHit: boolean;
  hasMergeVariables: boolean;
}

export function SignBulkTeamPicker({
  members,
  skippedDuplicateEmails,
  selectedIds,
  roleFilter,
  onRoleFilterChange,
  search,
  onSearchChange,
  onSelectAllActive,
  onSelectFiltered,
  onClearSelection,
  onToggleMember,
  capHit,
  hasMergeVariables,
}: SignBulkTeamPickerProps) {
  const t = useTranslations('sign.bulk');

  const roleCounts = useMemo(() => countTeamMembersByRole(members), [members]);
  const filteredMembers = useMemo(
    () => filterTeamMembers(members, { role: roleFilter, search }),
    [members, roleFilter, search],
  );
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const activeSelectedCount = useMemo(
    () => members.filter((m) => selectedSet.has(m.userId)).length,
    [members, selectedSet],
  );
  const hasActiveFilter = roleFilter !== 'all' || search.trim().length > 0;
  const excludedCount = Math.max(0, members.length - activeSelectedCount);
  const showCapNotice = capHit || members.length > SIGN_BULK_MAX_RECIPIENTS;

  return (
    <div className="space-y-3 border-t border-border pt-4" data-testid="sign-bulk-team-picker">
      {members.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('teamEmptyHint')}</p>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="sign-bulk-team-search">{t('teamSearchLabel')}</Label>
              <Input
                id="sign-bulk-team-search"
                className="min-h-11"
                value={search}
                placeholder={t('teamSearchPlaceholder')}
                onChange={(e) => onSearchChange(e.target.value)}
                data-testid="sign-bulk-team-search"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sign-bulk-team-role-filter">{t('teamRoleFilterLabel')}</Label>
              <NativeSelect
                id="sign-bulk-team-role-filter"
                className="min-h-11"
                value={roleFilter}
                onChange={(e) => onRoleFilterChange(e.target.value as BulkTeamRoleFilter)}
                data-testid="sign-bulk-team-role-filter"
              >
                <NativeSelectOption value="all">
                  {t('teamRoleAll', { count: String(roleCounts.all) })}
                </NativeSelectOption>
                {BULK_TEAM_ROLES.map((role) => (
                  <NativeSelectOption key={role} value={role}>
                    {t('teamRoleOption', {
                      role: t(`teamRoles.${role}`),
                      count: String(roleCounts[role]),
                    })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={onSelectAllActive}
              data-testid="sign-bulk-team-select-all-active"
            >
              {t('teamSelectAllActive', {
                count: String(Math.min(members.length, SIGN_BULK_MAX_RECIPIENTS)),
              })}
            </Button>
            {hasActiveFilter && filteredMembers.length > 0 ? (
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={onSelectFiltered}
                data-testid="sign-bulk-team-select-filtered"
              >
                {t('teamSelectFiltered', { count: String(filteredMembers.length) })}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              onClick={onClearSelection}
              data-testid="sign-bulk-team-clear"
            >
              {t('teamClearSelection')}
            </Button>
          </div>

          <p className="text-xs text-muted-foreground" aria-live="polite" data-testid="sign-bulk-team-selected-count">
            {t('teamSelectedCount', {
              count: String(activeSelectedCount),
              excluded: String(excludedCount),
            })}
          </p>

          {showCapNotice ? (
            <Alert data-testid="sign-bulk-team-cap-alert">
              <AlertDescription>{t('teamCapNotice')}</AlertDescription>
            </Alert>
          ) : null}

          {skippedDuplicateEmails > 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="sign-bulk-team-dedupe-hint">
              {t('teamDuplicateEmailSkippedHint', { count: String(skippedDuplicateEmails) })}
            </p>
          ) : null}

          {hasMergeVariables ? (
            <p className="text-xs text-muted-foreground">{t('teamMergeHint')}</p>
          ) : null}

          {filteredMembers.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('teamFilteredEmptyHint')}</p>
          ) : (
            <div className="max-h-72 space-y-1.5 overflow-y-auto pr-1">
              {filteredMembers.map((member) => {
                const isChecked = selectedSet.has(member.userId);
                const boxId = `sign-bulk-team-${member.userId}`;
                const displayName = resolveTeamMemberDisplayName(member, true) || member.email;
                return (
                  <label
                    key={member.userId}
                    htmlFor={boxId}
                    className="flex min-h-11 cursor-pointer flex-col items-start gap-1.5 rounded-md border border-border px-3 py-2 text-sm hover:bg-muted/30 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
                  >
                    <span className="flex w-full min-w-0 items-center gap-3 sm:w-auto">
                      <Checkbox
                        id={boxId}
                        checked={isChecked}
                        onCheckedChange={() => onToggleMember(member.userId)}
                        data-testid={`sign-bulk-team-checkbox-${member.userId}`}
                      />
                      <span className="min-w-0 truncate font-medium text-foreground">{displayName}</span>
                      <Badge variant="outline" className="shrink-0 text-xs">
                        {t(`teamRoles.${member.role}`)}
                      </Badge>
                    </span>
                    <span className="min-w-0 max-w-full pl-7 text-xs text-muted-foreground [overflow-wrap:anywhere] sm:shrink-0 sm:pl-0">
                      {member.email || t('crmNoEmailNote')}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
