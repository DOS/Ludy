// SPDX-License-Identifier: AGPL-3.0-only
// Reusable accessible Granola-style Vy Recipes (/) slash command palette, 1-click quick chips,
// and inline personal custom recipe manager for Ask Vy surfaces (#12056).
// Strictly Vy (gm) branding, WCAG AA listbox/combobox semantics, IME-safe keyboard handling,
// and >= 44px mobile touch targets (max-md:min-h-11) on every interactive button.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { ASK_QUESTION_MAX, ASK_QUESTION_MIN } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { isImeComposing } from '../lib/ime.ts';
import {
  VY_RECIPE_LABEL_MAX,
  VY_RECIPE_MAX_CUSTOM,
  VY_RECIPE_SLUG_MAX,
  filterVyRecipes,
  getBuiltinVyRecipes,
  parseSlashQuery,
  readCustomVyRecipes,
  readCustomVyRecipesResult,
  resolveSlashCommandInput,
  resolveVyRecipePrompt,
  resolveVyRecipeScopeState,
  safeQueryKey,
  validateCustomRecipeInput,
  vyRecipeStorageKey,
  writeCustomVyRecipes,
  type CustomVyRecipeError,
  type CustomVyRecipeInput,
  type CustomVyRecipeValidationResult,
  type QueryDataReader,
  type VyRecipe,
} from '../lib/meeting-vy-recipes.ts';

interface QueryCacheLike {
  subscribe: (listener: () => void) => () => void;
}

export interface ScopeQueryClientLike extends QueryDataReader {
  getQueryCache?: () => QueryCacheLike;
}

/**
 * Derives an org+user scope key from cached `org.get` and `me.get` data and re-renders only when
 * the resolved scope changes (e.g. once cold-load prefetches settle or after an org switch),
 * without firing extra RPCs or throwing under minimal SSR/unit-test mocks.
 */
export function useVyRecipeScopeKey(options: {
  readonly queryClient?: ScopeQueryClientLike | null | undefined;
  readonly readOrgQueryKey: () => readonly unknown[] | undefined;
  readonly readMeQueryKey: () => readonly unknown[] | undefined;
  readonly fallbackOrgSlug?: string | null | undefined;
  readonly explicitScopeKey?: string | null | undefined;
}): { readonly scopeKey: string; readonly provisional: boolean } {
  const orgQueryKey = safeQueryKey(options.readOrgQueryKey);
  const meQueryKey = safeQueryKey(options.readMeQueryKey);
  const current = resolveVyRecipeScopeState({
    queryClient: options.queryClient,
    orgQueryKey,
    meQueryKey,
    fallbackOrgSlug: options.fallbackOrgSlug,
    explicitScopeKey: options.explicitScopeKey,
  });

  const [, setCacheTick] = useState(0);
  const latestRef = useRef({
    queryClient: options.queryClient,
    orgQueryKey,
    meQueryKey,
    fallbackOrgSlug: options.fallbackOrgSlug,
    explicitScopeKey: options.explicitScopeKey,
    currentScope: current.scopeKey,
    currentProvisional: current.provisional,
  });
  useEffect(() => {
    latestRef.current = {
      queryClient: options.queryClient,
      orgQueryKey,
      meQueryKey,
      fallbackOrgSlug: options.fallbackOrgSlug,
      explicitScopeKey: options.explicitScopeKey,
      currentScope: current.scopeKey,
      currentProvisional: current.provisional,
    };
  });

  useEffect(() => {
    if (typeof options.explicitScopeKey === 'string' && options.explicitScopeKey.trim() !== '') {
      return;
    }
    const getQueryCache = options.queryClient?.getQueryCache;
    if (typeof getQueryCache !== 'function') return;
    let cache: QueryCacheLike | undefined;
    try {
      cache = getQueryCache.call(options.queryClient);
    } catch {
      return;
    }
    if (!cache || typeof cache.subscribe !== 'function') return;
    const sync = () => {
      const snap = latestRef.current;
      const next = resolveVyRecipeScopeState({
        queryClient: snap.queryClient,
        orgQueryKey: snap.orgQueryKey,
        meQueryKey: snap.meQueryKey,
        fallbackOrgSlug: snap.fallbackOrgSlug,
        explicitScopeKey: snap.explicitScopeKey,
      });
      if (next.scopeKey !== snap.currentScope || next.provisional !== snap.currentProvisional) {
        snap.currentScope = next.scopeKey;
        snap.currentProvisional = next.provisional;
        setCacheTick((t) => t + 1);
      }
    };
    sync();
    return cache.subscribe(sync);
  }, [options.queryClient, options.explicitScopeKey, current.scopeKey, current.provisional]);

  return current;
}

export interface UseVyRecipesOptions {
  readonly scopeKey: string;
  readonly provisionalScope?: boolean | undefined;
  readonly resetKey?: string | undefined;
  readonly text: string;
  readonly disabled: boolean;
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly onExecuteRecipe: (resolvedPrompt: string, recipe: VyRecipe) => void;
}

export interface VyRecipeComboboxProps {
  readonly role?: 'combobox';
  readonly 'aria-autocomplete'?: 'list';
  readonly 'aria-expanded'?: boolean;
  readonly 'aria-controls'?: string;
  readonly 'aria-activedescendant'?: string;
}

export interface UseVyRecipesResult {
  readonly builtinRecipes: readonly VyRecipe[];
  readonly customRecipes: readonly VyRecipe[];
  readonly allRecipes: readonly VyRecipe[];
  readonly paletteOpen: boolean;
  readonly matches: readonly VyRecipe[];
  readonly activeIndex: number;
  readonly setActiveIndex: (index: number) => void;
  readonly listboxId: string;
  readonly comboboxProps: VyRecipeComboboxProps;
  readonly managerOpen: boolean;
  readonly toggleManager: () => void;
  readonly storageUnavailable: boolean;
  readonly handleTextareaKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  readonly selectRecipe: (recipe: VyRecipe) => void;
  readonly selectPaletteRecipe: (recipe: VyRecipe) => void;
  readonly resolveSubmitText: (rawText: string) => string;
  readonly addCustomRecipe: (input: CustomVyRecipeInput) => CustomVyRecipeValidationResult;
  readonly removeCustomRecipe: (slug: string) => void;
  readonly resetPalette: () => void;
}

export function useVyRecipes({
  scopeKey,
  provisionalScope = false,
  resetKey,
  text,
  disabled,
  containerRef,
  onExecuteRecipe,
}: UseVyRecipesOptions): UseVyRecipesResult {
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const listboxId = useId();
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  const [prevProvisionalScope, setPrevProvisionalScope] = useState(provisionalScope);
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  const [customRecipes, setCustomRecipes] = useState<VyRecipe[]>(() => readCustomVyRecipes(scopeKey));
  const [provisionalSaves, setProvisionalSaves] = useState<VyRecipe[]>([]);
  const [pendingMigration, setPendingMigration] = useState<{
    readonly fromScopeKey: string;
    readonly toScopeKey: string;
    readonly merged: VyRecipe[];
  } | null>(null);
  const [dismissedSlashText, setDismissedSlashText] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [prevSlashQuery, setPrevSlashQuery] = useState<string | null>(null);
  const [managerOpen, setManagerOpen] = useState(false);
  const [storageUnavailable, setStorageUnavailable] = useState(false);

  // Reload personal recipes and reset ephemeral UI state synchronously on org/user scope change.
  // When upgrading from a cold-load provisional scope (`<slug>:anon`) to the settled `<orgId>:<userId>`
  // on the same screen (`resetKey === prevResetKey`), preserve recipes created in this session.
  if (scopeKey !== prevScopeKey) {
    const isSameScreenResolution =
      resetKey === prevResetKey && prevProvisionalScope && !provisionalScope && provisionalSaves.length > 0;
    const targetStored = readCustomVyRecipes(scopeKey);
    if (isSameScreenResolution) {
      const seen = new Set(targetStored.map((r) => r.slug));
      const merged = [...targetStored];
      for (const saved of provisionalSaves) {
        if (merged.length >= VY_RECIPE_MAX_CUSTOM) break;
        if (seen.has(saved.slug)) continue;
        seen.add(saved.slug);
        merged.push(saved);
      }
      setCustomRecipes(merged);
      setPendingMigration({ fromScopeKey: prevScopeKey, toScopeKey: scopeKey, merged });
    } else {
      setCustomRecipes(targetStored);
      setManagerOpen(false);
    }
    setProvisionalSaves([]);
    setPrevScopeKey(scopeKey);
    setPrevProvisionalScope(provisionalScope);
    setPrevResetKey(resetKey);
    setDismissedSlashText(null);
    setActiveIndex(0);
    setPrevSlashQuery(null);
    setStorageUnavailable(false);
  } else if (provisionalScope !== prevProvisionalScope) {
    setPrevProvisionalScope(provisionalScope);
    if (!provisionalScope && provisionalSaves.length > 0) {
      setProvisionalSaves([]);
    }
  } else if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey);
    setProvisionalSaves([]);
    setDismissedSlashText(null);
    setActiveIndex(0);
    setPrevSlashQuery(null);
    setManagerOpen(false);
  }

  useEffect(() => {
    if (!pendingMigration) return;
    const persisted = writeCustomVyRecipes(pendingMigration.toScopeKey, pendingMigration.merged);
    if (persisted) {
      writeCustomVyRecipes(pendingMigration.fromScopeKey, []);
    }
    setStorageUnavailable(!persisted);
    setPendingMigration(null);
  }, [pendingMigration]);

  const slashQuery = parseSlashQuery(text);
  const currentQuery = slashQuery ? slashQuery.query : null;

  // Clear dismissal when the user leaves slash mode so typing `/` again reopens the palette.
  if (slashQuery === null && dismissedSlashText !== null) {
    setDismissedSlashText(null);
  }
  if (currentQuery !== prevSlashQuery) {
    setPrevSlashQuery(currentQuery);
    setActiveIndex(0);
  }

  const builtinRecipes = getBuiltinVyRecipes(locale);
  const allRecipes = useMemo<readonly VyRecipe[]>(
    () => [...builtinRecipes, ...customRecipes],
    [builtinRecipes, customRecipes],
  );

  const paletteOpen = !disabled && slashQuery !== null && dismissedSlashText !== text;
  const matches = useMemo<readonly VyRecipe[]>(
    () => (paletteOpen && slashQuery !== null ? filterVyRecipes(allRecipes, slashQuery.query) : []),
    [allRecipes, paletteOpen, slashQuery],
  );
  const clampedActiveIndex = matches.length > 0 ? Math.min(Math.max(0, activeIndex), matches.length - 1) : 0;

  const textRef = useRef(text);
  useEffect(() => {
    textRef.current = text;
  }, [text]);

  useEffect(() => {
    if (!paletteOpen || typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
      return;
    }
    const handleOutside = (event: Event) => {
      const container = containerRef.current;
      const target = event.target as Node | null;
      if (!container || !target) return;
      if (typeof container.contains === 'function' && container.contains(target)) return;
      setDismissedSlashText(textRef.current);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('touchstart', handleOutside, { passive: true });
    document.addEventListener('focusin', handleOutside);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
      document.removeEventListener('focusin', handleOutside);
    };
  }, [paletteOpen, containerRef]);

  // Keep personal custom recipes synced when another browser tab updates the same storage key.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const expectedKey = vyRecipeStorageKey(scopeKey);
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== expectedKey) return;
      const latest = readCustomVyRecipesResult(scopeKey);
      if (latest.ok) {
        setCustomRecipes(latest.recipes);
        setStorageUnavailable(false);
      }
    };
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener('storage', handleStorage);
    };
  }, [scopeKey]);

  const selectRecipe = (recipe: VyRecipe) => {
    if (disabled) return;
    setDismissedSlashText(null);
    setActiveIndex(0);
    const resolved = resolveVyRecipePrompt(recipe);
    onExecuteRecipe(resolved, recipe);
  };

  const selectPaletteRecipe = (recipe: VyRecipe) => {
    if (disabled) return;
    setDismissedSlashText(null);
    setActiveIndex(0);
    const trimmed = text.trim();
    let resolved = resolveVyRecipePrompt(recipe);
    if (trimmed.startsWith('/')) {
      const fromSlash = resolveSlashCommandInput(trimmed, [recipe]);
      if (fromSlash !== trimmed) {
        resolved = fromSlash;
      }
    }
    onExecuteRecipe(resolved, recipe);
  };

  const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!paletteOpen || isImeComposing(e)) return false;
    if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      setDismissedSlashText(text);
      return true;
    }
    if (matches.length === 0) return false;
    if (e.key === 'ArrowDown' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      setActiveIndex((clampedActiveIndex + 1) % matches.length);
      return true;
    }
    if (e.key === 'ArrowUp' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      setActiveIndex((clampedActiveIndex + matches.length - 1) % matches.length);
      return true;
    }
    const isSelectEnter = e.key === 'Enter' && !e.altKey && !e.shiftKey;
    const isPlainTab = e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
    if (isSelectEnter || isPlainTab) {
      e.preventDefault();
      const chosen = matches[clampedActiveIndex] ?? matches[0];
      if (chosen) selectPaletteRecipe(chosen);
      return true;
    }
    return false;
  };

  const resolveSubmitText = (rawText: string): string => resolveSlashCommandInput(rawText, allRecipes);

  const addCustomRecipe = (input: CustomVyRecipeInput): CustomVyRecipeValidationResult => {
    const latest = readCustomVyRecipesResult(scopeKey);
    const base = latest.ok && !storageUnavailable ? latest.recipes : customRecipes;
    const result = validateCustomRecipeInput(input, base, builtinRecipes);
    if (!result.ok) {
      if (latest.ok && !storageUnavailable) setCustomRecipes(base);
      return result;
    }
    const next = [...base, result.recipe];
    setCustomRecipes(next);
    if (provisionalScope) {
      setProvisionalSaves((prev) => [...prev.filter((r) => r.slug !== result.recipe.slug), result.recipe]);
    }
    const persisted = writeCustomVyRecipes(scopeKey, next);
    setStorageUnavailable(!persisted);
    return result;
  };

  const removeCustomRecipe = (slug: string) => {
    const latest = readCustomVyRecipesResult(scopeKey);
    const base = latest.ok && !storageUnavailable ? latest.recipes : customRecipes;
    const next = base.filter((recipe) => recipe.slug !== slug);
    setCustomRecipes(next);
    if (provisionalScope) {
      setProvisionalSaves((prev) => prev.filter((r) => r.slug !== slug));
    }
    const persisted = writeCustomVyRecipes(scopeKey, next);
    setStorageUnavailable(!persisted);
  };

  const resetPalette = () => {
    setDismissedSlashText(null);
    setActiveIndex(0);
    setManagerOpen(false);
  };

  const comboboxProps: VyRecipeComboboxProps = paletteOpen
    ? {
        role: 'combobox',
        'aria-autocomplete': 'list',
        'aria-expanded': matches.length > 0,
        ...(matches.length > 0
          ? {
              'aria-controls': listboxId,
              'aria-activedescendant': `${listboxId}-opt-${clampedActiveIndex}`,
            }
          : {}),
      }
    : {};

  return {
    builtinRecipes,
    customRecipes,
    allRecipes,
    paletteOpen,
    matches,
    activeIndex: clampedActiveIndex,
    setActiveIndex,
    listboxId,
    comboboxProps,
    managerOpen,
    toggleManager: () => setManagerOpen((open) => !open),
    storageUnavailable,
    handleTextareaKeyDown,
    selectRecipe,
    selectPaletteRecipe,
    resolveSubmitText,
    addCustomRecipe,
    removeCustomRecipe,
    resetPalette,
  };
}

export function VyRecipePalette({
  open,
  matches,
  activeIndex,
  listboxId,
  testIdPrefix,
  onHighlight,
  onSelect,
}: {
  open: boolean;
  matches: readonly VyRecipe[];
  activeIndex: number;
  listboxId: string;
  testIdPrefix: string;
  onHighlight: (index: number) => void;
  onSelect: (recipe: VyRecipe) => void;
}) {
  const ta = useTranslations('meetings.ask');

  useEffect(() => {
    if (!open || matches.length === 0 || typeof document === 'undefined' || typeof document.getElementById !== 'function') {
      return;
    }
    const activeEl = document.getElementById(`${listboxId}-opt-${activeIndex}`);
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }, [open, listboxId, activeIndex, matches.length]);

  if (!open) return null;

  return (
    <div
      data-testid={`${testIdPrefix}-recipe-palette`}
      className="absolute left-0 right-0 z-20 mt-1 rounded-md border border-border bg-popover p-1.5 text-popover-foreground shadow-sm"
    >
      <p className="px-2 py-0.5 text-xs text-muted-foreground">{ta('recipes.paletteHint')}</p>
      {matches.length === 0 ? (
        <p
          role="status"
          className="px-2 py-1.5 text-xs text-muted-foreground"
          data-testid={`${testIdPrefix}-recipe-empty`}
        >
          {ta('recipes.noMatches')}
        </p>
      ) : (
        <div
          id={listboxId}
          role="listbox"
          aria-label={ta('recipes.paletteLabel')}
          className="mt-1 max-h-60 space-y-0.5 overflow-y-auto"
          data-testid={`${testIdPrefix}-recipe-listbox`}
        >
          {matches.map((recipe, index) => {
            const selected = index === activeIndex;
            return (
              <button
                key={recipe.id}
                id={`${listboxId}-opt-${index}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={selected}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => onHighlight(index)}
                onClick={() => onSelect(recipe)}
                data-testid={`${testIdPrefix}-recipe-option-${recipe.slug}`}
                className={
                  selected
                    ? 'flex w-full items-start justify-between gap-2 rounded bg-accent px-2 py-1.5 text-left text-xs text-accent-foreground max-md:min-h-11'
                    : 'flex w-full items-start justify-between gap-2 rounded px-2 py-1.5 text-left text-xs text-foreground hover:bg-muted/60 max-md:min-h-11'
                }
              >
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5 font-medium">
                    <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">
                      /{recipe.slug}
                    </code>
                    <span>{recipe.label}</span>
                    {!recipe.builtin && (
                      <span className="rounded bg-secondary px-1 py-0.5 text-xs font-normal text-secondary-foreground">
                        {ta('recipes.customBadge')}
                      </span>
                    )}
                  </span>
                  {recipe.description !== '' && (
                    <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                      {recipe.description}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function VyRecipeBar({
  allRecipes,
  customRecipes,
  disabled,
  managerOpen,
  storageUnavailable,
  testIdPrefix,
  onSelect,
  onToggleManager,
  onAddCustom,
  onRemoveCustom,
}: {
  allRecipes: readonly VyRecipe[];
  customRecipes: readonly VyRecipe[];
  disabled: boolean;
  managerOpen: boolean;
  storageUnavailable: boolean;
  testIdPrefix: string;
  onSelect: (recipe: VyRecipe) => void;
  onToggleManager: () => void;
  onAddCustom: (input: CustomVyRecipeInput) => CustomVyRecipeValidationResult;
  onRemoveCustom: (slug: string) => void;
}) {
  const ta = useTranslations('meetings.ask');
  const formBaseId = useId();
  const managerId = `${formBaseId}-manager`;
  const slugId = `${formBaseId}-slug`;
  const labelId = `${formBaseId}-label`;
  const promptId = `${formBaseId}-prompt`;
  const errorId = `${formBaseId}-error`;

  const [slugDraft, setSlugDraft] = useState('');
  const [labelDraft, setLabelDraft] = useState('');
  const [promptDraft, setPromptDraft] = useState('');
  const [formError, setFormError] = useState<CustomVyRecipeError | null>(null);
  const toggleButtonRef = useRef<HTMLButtonElement | null>(null);
  const deleteButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingDeleteFocusRef = useRef<string | null>(null);

  useEffect(() => {
    const target = pendingDeleteFocusRef.current;
    if (target === null) return;
    pendingDeleteFocusRef.current = null;
    if (target !== '__toggle__') {
      const nextBtn = deleteButtonRefs.current.get(target);
      if (nextBtn) {
        nextBtn.focus();
        return;
      }
    }
    toggleButtonRef.current?.focus();
  }, [customRecipes]);

  const errorText = (code: CustomVyRecipeError): string => {
    if (code === 'promptTooShort') return ta('recipes.errors.promptTooShort', { min: String(ASK_QUESTION_MIN) });
    if (code === 'limitReached') return ta('recipes.errors.limitReached', { max: String(VY_RECIPE_MAX_CUSTOM) });
    return ta(`recipes.errors.${code}`);
  };

  const atLimit = customRecipes.length >= VY_RECIPE_MAX_CUSTOM;

  const handleSave = () => {
    const result = onAddCustom({ slug: slugDraft, label: labelDraft, prompt: promptDraft });
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    setSlugDraft('');
    setLabelDraft('');
    setPromptDraft('');
    setFormError(null);
  };

  const closeManagerAndFocusToggle = () => {
    setFormError(null);
    onToggleManager();
    toggleButtonRef.current?.focus();
  };

  const handleFieldKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(e)) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      if (!atLimit) handleSave();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeManagerAndFocusToggle();
    }
  };

  const handlePromptKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(e)) return;
    if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      closeManagerAndFocusToggle();
    }
  };

  const handleToggle = () => {
    setFormError(null);
    onToggleManager();
  };

  return (
    <div className="space-y-2">
      <div
        className="flex flex-wrap items-center gap-1.5"
        role="group"
        aria-label={ta('recipes.groupLabel')}
        data-testid={`${testIdPrefix}-recipes`}
      >
        <span className="text-xs text-muted-foreground">{ta('recipes.groupLabel')}</span>
        {allRecipes.map((recipe) => (
          <Button
            key={recipe.id}
            type="button"
            variant={recipe.builtin ? 'outline' : 'secondary'}
            size="xs"
            className="max-md:min-h-11"
            disabled={disabled}
            onClick={() => onSelect(recipe)}
            data-testid={`${testIdPrefix}-recipe-chip-${recipe.slug}`}
          >
            <span className="font-mono">/{recipe.slug}</span>
            <span>{recipe.label}</span>
          </Button>
        ))}
        <Button
          ref={toggleButtonRef}
          type="button"
          variant="ghost"
          size="xs"
          className="max-md:min-h-11"
          aria-expanded={managerOpen}
          aria-controls={managerOpen ? managerId : undefined}
          onClick={handleToggle}
          data-testid={`${testIdPrefix}-recipe-manage-toggle`}
        >
          {managerOpen ? ta('recipes.manageClose') : ta('recipes.manageOpen')}
        </Button>
      </div>
      {managerOpen && (
        <div
          id={managerId}
          className="space-y-2.5 rounded-md border border-border bg-muted/30 p-3"
          data-testid={`${testIdPrefix}-recipe-manager`}
        >
          <p className="text-xs font-medium text-foreground">
            {ta('recipes.manageTitle', {
              count: String(customRecipes.length),
              max: String(VY_RECIPE_MAX_CUSTOM),
            })}
          </p>
          {storageUnavailable && (
            <p role="status" className="text-xs text-muted-foreground" data-testid={`${testIdPrefix}-recipe-storage-note`}>
              {ta('recipes.storageFallback')}
            </p>
          )}
          {customRecipes.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {ta('recipes.emptyCustom', { max: String(VY_RECIPE_MAX_CUSTOM) })}
            </p>
          ) : (
            <ul className="space-y-1.5" data-testid={`${testIdPrefix}-recipe-custom-list`}>
              {customRecipes.map((recipe, index) => (
                <li
                  key={recipe.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-background px-2 py-1.5 text-xs"
                  data-testid={`${testIdPrefix}-recipe-custom-item-${recipe.slug}`}
                >
                  <div className="min-w-0 flex-1">
                    <span className="font-mono font-medium">/{recipe.slug}</span>{' '}
                    <span className="font-medium">{recipe.label}</span>
                    <p className="truncate text-muted-foreground">{recipe.prompt}</p>
                  </div>
                  <Button
                    ref={(el) => {
                      if (el) deleteButtonRefs.current.set(recipe.slug, el);
                      else deleteButtonRefs.current.delete(recipe.slug);
                    }}
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="max-md:min-h-11"
                    aria-label={ta('recipes.deleteAria', { slug: recipe.slug })}
                    onClick={() => {
                      const nextFocusSlug =
                        customRecipes[index + 1]?.slug ?? customRecipes[index - 1]?.slug ?? '__toggle__';
                      pendingDeleteFocusRef.current = nextFocusSlug;
                      setFormError(null);
                      onRemoveCustom(recipe.slug);
                    }}
                    data-testid={`${testIdPrefix}-recipe-delete-${recipe.slug}`}
                  >
                    {ta('recipes.delete')}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={slugId} className="text-xs">
                {ta('recipes.slugLabel')}
              </Label>
              <Input
                id={slugId}
                type="text"
                value={slugDraft}
                maxLength={VY_RECIPE_SLUG_MAX + 1}
                placeholder={ta('recipes.slugPlaceholder')}
                disabled={atLimit}
                aria-invalid={formError === 'invalidSlug' || formError === 'reservedSlug' || formError === 'duplicateSlug' || undefined}
                aria-describedby={formError ? errorId : undefined}
                onChange={(e) => {
                  setSlugDraft(e.target.value);
                  if (formError) setFormError(null);
                }}
                onKeyDown={handleFieldKeyDown}
                data-testid={`${testIdPrefix}-recipe-slug-input`}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={labelId} className="text-xs">
                {ta('recipes.labelLabel')}
              </Label>
              <Input
                id={labelId}
                type="text"
                value={labelDraft}
                maxLength={VY_RECIPE_LABEL_MAX}
                placeholder={ta('recipes.labelPlaceholder')}
                disabled={atLimit}
                aria-invalid={formError === 'invalidLabel' || undefined}
                aria-describedby={formError ? errorId : undefined}
                onChange={(e) => {
                  setLabelDraft(e.target.value);
                  if (formError) setFormError(null);
                }}
                onKeyDown={handleFieldKeyDown}
                data-testid={`${testIdPrefix}-recipe-label-input`}
              />
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor={promptId} className="text-xs">
              {ta('recipes.promptLabel')}
            </Label>
            <Textarea
              id={promptId}
              rows={2}
              value={promptDraft}
              maxLength={ASK_QUESTION_MAX}
              placeholder={ta('recipes.promptPlaceholder')}
              disabled={atLimit}
              aria-invalid={formError === 'promptTooShort' || undefined}
              aria-describedby={formError ? errorId : undefined}
              onChange={(e) => {
                setPromptDraft(e.target.value);
                if (formError) setFormError(null);
              }}
              onKeyDown={handlePromptKeyDown}
              data-testid={`${testIdPrefix}-recipe-prompt-input`}
            />
          </div>
          {formError !== null && (
            <p
              id={errorId}
              role="alert"
              className="text-xs text-destructive"
              data-testid={`${testIdPrefix}-recipe-error`}
            >
              {errorText(formError)}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="xs"
              className="max-md:min-h-11"
              disabled={atLimit}
              onClick={handleSave}
              data-testid={`${testIdPrefix}-recipe-save`}
            >
              {ta('recipes.save')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="max-md:min-h-11"
              onClick={closeManagerAndFocusToggle}
              data-testid={`${testIdPrefix}-recipe-cancel`}
            >
              {ta('recipes.cancel')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
