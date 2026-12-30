'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { ModalFrame } from '@/components/ui';
import type { SmartAudioProfile } from '@/types/client';
import {
  buildGeminiModelSelectOptions,
  shiftFallbackChainForNewPrimary,
  filterModelsByTier,
  findNewerModelInSameTier,
  GEMINI_MODEL_TIER_META,
  GEMINI_MODEL_TIER_ORDER,
  getLatestModelForTier,
  isSafeGeminiModelId,
  type GeminiGeneratorModelPatch,
  type GeminiModelCatalogEntry,
  type GeminiModelTier,
} from '@/lib/shared/gemini-model-catalog';
import {
  fetchGeminiModelsCatalog,
  notifyGeminiModelsUpdated,
  notifySmartAudioProfilesUpdated,
  useGeminiModelCatalog,
} from '@/hooks/useGeminiModelCatalog';

type BulkScope = 'both-same' | 'both-separate' | 'cleanup-only' | 'pronunciation-only';

type ProfileDraft = {
  aiModel: string;
  aiModelFallbacks?: string[];
  pronunciationAiModel: string;
  pronunciationAiModelFallbacks?: string[];
};

const WORKER_MODE_LABELS: Readonly<Record<string, string>> = {
  standard: 'Standard',
  scholar: 'Scholar',
  'bibliography-catcher': 'Bibliography',
  'multi-voice': 'Multi-Voice',
  'drama-gemini-tts': 'Audio Drama',
};

const TIER_PILLS: Array<{ id: GeminiModelTier | 'all'; label: string }> = [
  { id: 'all', label: 'All' },
  ...GEMINI_MODEL_TIER_ORDER.filter((tier) => tier !== 'other').map((tier) => ({
    id: tier,
    label: GEMINI_MODEL_TIER_META[tier].shortLabel,
  })),
];

function formatDateLabel(timestamp: number | null | undefined): string {
  if (!timestamp || timestamp <= 0) return 'Not refreshed yet';
  return new Date(timestamp).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function formatNextRefreshLabel(nextRefreshAt: number | null | undefined): string {
  if (!nextRefreshAt || nextRefreshAt <= 0) return 'Refreshes on next API check';
  const remainingMs = nextRefreshAt - Date.now();
  if (remainingMs <= 0) return 'Refresh due now';
  const days = Math.ceil(remainingMs / (24 * 60 * 60 * 1000));
  return days === 1 ? 'Next auto-refresh in 1 day' : `Next auto-refresh in ${days} days`;
}

function buildInitialDrafts(profiles: readonly SmartAudioProfile[]): Record<string, ProfileDraft> {
  const drafts: Record<string, ProfileDraft> = {};
  for (const profile of profiles) {
    drafts[profile.id] = {
      aiModel: profile.aiModel,
      pronunciationAiModel: profile.pronunciationAiModel || profile.aiModel,
    };
  }
  return drafts;
}

function computeShiftedDraftFallbacks(
  origPrimary: string,
  origFallbacks: readonly string[] | undefined,
  nextPrimary: string,
  shouldShiftFallbacks: boolean,
): string[] | undefined {
  if (!shouldShiftFallbacks) return undefined;
  const trimmedNext = nextPrimary.trim();
  const trimmedOrig = origPrimary.trim();
  if (!trimmedNext || trimmedNext === trimmedOrig) return undefined;
  return shiftFallbackChainForNewPrimary(trimmedOrig, origFallbacks, trimmedNext);
}

function isProfileDirty(profile: SmartAudioProfile, draft: ProfileDraft | undefined): boolean {
  if (!draft) return false;
  const origPron = profile.pronunciationAiModel || profile.aiModel;
  return draft.aiModel !== profile.aiModel
    || draft.pronunciationAiModel !== origPron
    || draft.aiModelFallbacks !== undefined
    || draft.pronunciationAiModelFallbacks !== undefined;
}

export interface GeminiModelUpdateModalProps {
  mode: 'auto' | 'manual';
  open?: boolean;
  onClose?: () => void;
  onResolved?: () => void;
  onApplied?: (updatedProfiles: SmartAudioProfile[]) => void;
}

export function GeminiModelUpdateModal({
  mode,
  open = true,
  onClose,
  onResolved,
  onApplied,
}: GeminiModelUpdateModalProps) {
  const shouldBeActive = mode === 'auto' || open;
  const {
    models,
    catalog,
    offer,
    profiles,
    statusNotice,
    isRefreshing,
    hasFetched,
    reload,
    refreshNow,
  } = useGeminiModelCatalog({ enabled: shouldBeActive });

  const [initialized, setInitialized] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [drafts, setDrafts] = useState<Record<string, ProfileDraft>>({});
  const [tierFilter, setTierFilter] = useState<GeminiModelTier | 'all'>('all');
  const [includePreview, setIncludePreview] = useState(false);
  const [bulkScope, setBulkScope] = useState<BulkScope>('both-same');
  const [bulkPrimaryModel, setBulkPrimaryModel] = useState('');
  const [bulkCustomPrimary, setBulkCustomPrimary] = useState('');
  const [bulkCleanupModel, setBulkCleanupModel] = useState('');
  const [bulkCustomCleanup, setBulkCustomCleanup] = useState('');
  const [bulkPronunciationModel, setBulkPronunciationModel] = useState('');
  const [bulkCustomPronunciation, setBulkCustomPronunciation] = useState('');
  const [updateFallbacks, setUpdateFallbacks] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState('');

  const closeModal = useCallback(() => {
    if (mode === 'auto') onResolved?.();
    else onClose?.();
  }, [mode, onClose, onResolved]);

  // Ensure fresh server data whenever manual modal opens.
  useEffect(() => {
    if (!shouldBeActive) {
      setInitialized(false);
      return;
    }
    if (mode === 'manual') {
      void reload();
    } else if (!hasFetched) {
      void fetchGeminiModelsCatalog(false);
    }
  }, [shouldBeActive, mode, reload, hasFetched]);

  // In auto mode, close immediately if there is no pending offer after loading.
  useEffect(() => {
    if (mode !== 'auto') return;
    if (!hasFetched) return;
    if (!offer?.autoPromptAvailable) {
      onResolved?.();
    }
  }, [mode, hasFetched, offer, onResolved]);

  // Initialize profile selections & draft values once profiles load.
  useEffect(() => {
    if (!shouldBeActive || !hasFetched || profiles.length === 0 || initialized) return;
    setSelectedIds(new Set(profiles.map((profile) => profile.id)));
    setDrafts(buildInitialDrafts(profiles));
    setError('');
    setInitialized(true);
  }, [shouldBeActive, hasFetched, profiles, initialized]);

  const filteredModels = useMemo(
    () => filterModelsByTier(models, tierFilter, { includePreview }),
    [models, tierFilter, includePreview],
  );

  const filteredOptions = useMemo(
    () => buildGeminiModelSelectOptions(filteredModels, catalog?.newlyDiscoveredModelIds ?? []),
    [filteredModels, catalog?.newlyDiscoveredModelIds],
  );

  const allOptions = useMemo(
    () => buildGeminiModelSelectOptions(
      filterModelsByTier(models, 'all', { includePreview: true }),
      catalog?.newlyDiscoveredModelIds ?? [],
    ),
    [models, catalog?.newlyDiscoveredModelIds],
  );

  // Keep bulk dropdown selections valid when sort filter or preview toggle changes.
  useEffect(() => {
    if (filteredModels.length === 0) return;
    const validIds = new Set(filteredModels.map((model) => model.id));
    if (bulkPrimaryModel !== 'custom' && (!bulkPrimaryModel || !validIds.has(bulkPrimaryModel))) {
      setBulkPrimaryModel(filteredModels[0].id);
    }
    if (bulkCleanupModel !== 'custom' && (!bulkCleanupModel || !validIds.has(bulkCleanupModel))) {
      const lite = filteredModels.find((model) => model.tier === 'flash-lite');
      setBulkCleanupModel((lite ?? filteredModels[0]).id);
    }
    if (bulkPronunciationModel !== 'custom' && (!bulkPronunciationModel || !validIds.has(bulkPronunciationModel))) {
      const flash = filteredModels.find((model) => model.tier === 'flash');
      setBulkPronunciationModel((flash ?? filteredModels[0]).id);
    }
  }, [filteredModels, bulkPrimaryModel, bulkCleanupModel, bulkPronunciationModel]);

  const latestByTier = useMemo(() => {
    const pick = (tier: GeminiModelTier): GeminiModelCatalogEntry | null =>
      getLatestModelForTier(models, tier, { includePreview });
    return {
      flash: pick('flash'),
      'flash-lite': pick('flash-lite'),
      pro: pick('pro'),
      gemma: pick('gemma'),
    };
  }, [models, includePreview]);

  const applySingleModelToSelected = useCallback((
    targetModelId: string,
    scope: 'both' | 'cleanup' | 'pronunciation',
  ) => {
    const cleanId = targetModelId.trim();
    if (!cleanId || selectedIds.size === 0) return;

    setDrafts((current) => {
      const next = { ...current };
      for (const profile of profiles) {
        if (!selectedIds.has(profile.id)) continue;
        const origPron = profile.pronunciationAiModel || profile.aiModel;
        const prev = next[profile.id] ?? {
          aiModel: profile.aiModel,
          pronunciationAiModel: origPron,
        };
        const nextCleanupFallbacks = computeShiftedDraftFallbacks(
          profile.aiModel,
          profile.aiModelFallbacks,
          cleanId,
          updateFallbacks,
        );
        const nextPronFallbacks = computeShiftedDraftFallbacks(
          origPron,
          profile.pronunciationAiModelFallbacks,
          cleanId,
          updateFallbacks,
        );
        next[profile.id] = {
          ...prev,
          ...(scope === 'both' || scope === 'cleanup'
            ? {
              aiModel: cleanId,
              aiModelFallbacks: nextCleanupFallbacks,
            }
            : {}),
          ...(scope === 'both' || scope === 'pronunciation'
            ? {
              pronunciationAiModel: cleanId,
              pronunciationAiModelFallbacks: nextPronFallbacks,
            }
            : {}),
        };
      }
      return next;
    });
    setError('');
  }, [selectedIds, updateFallbacks, profiles]);

  const applyUpgradeEachInCurrentSort = useCallback(() => {
    if (selectedIds.size === 0) return;
    let changedCount = 0;
    setDrafts((current) => {
      const next = { ...current };
      for (const profile of profiles) {
        if (!selectedIds.has(profile.id)) continue;
        const origPron = profile.pronunciationAiModel || profile.aiModel;
        const prev = next[profile.id] ?? {
          aiModel: profile.aiModel,
          pronunciationAiModel: origPron,
        };
        const newerCleanup = findNewerModelInSameTier(models, prev.aiModel, { includePreview });
        const newerPron = findNewerModelInSameTier(models, prev.pronunciationAiModel, { includePreview });
        if (!newerCleanup && !newerPron) continue;
        changedCount += 1;
        next[profile.id] = {
          ...prev,
          ...(newerCleanup
            ? {
              aiModel: newerCleanup.id,
              aiModelFallbacks: computeShiftedDraftFallbacks(
                profile.aiModel,
                profile.aiModelFallbacks,
                newerCleanup.id,
                updateFallbacks,
              ),
            }
            : {}),
          ...(newerPron
            ? {
              pronunciationAiModel: newerPron.id,
              pronunciationAiModelFallbacks: computeShiftedDraftFallbacks(
                origPron,
                profile.pronunciationAiModelFallbacks,
                newerPron.id,
                updateFallbacks,
              ),
            }
            : {}),
        };
      }
      return next;
    });
    if (changedCount === 0) {
      toast('Selected generators are already on the latest model in their current sort.');
    } else {
      toast.success(`Staged same-sort upgrades for ${changedCount} generator${changedCount === 1 ? '' : 's'}.`);
    }
    setError('');
  }, [selectedIds, profiles, models, includePreview, updateFallbacks]);

  const handleApplyBulkSelector = useCallback(() => {
    if (selectedIds.size === 0) {
      setError('Select at least one AI generator below before applying a bulk update.');
      return;
    }

    if (bulkScope === 'both-separate') {
      const cleanup = bulkCleanupModel === 'custom' ? bulkCustomCleanup.trim() : bulkCleanupModel.trim();
      const pron = bulkPronunciationModel === 'custom' ? bulkCustomPronunciation.trim() : bulkPronunciationModel.trim();
      if (!isSafeGeminiModelId(cleanup) || !isSafeGeminiModelId(pron)) {
        setError('Enter valid Gemini model IDs for both cleanup and pronunciation.');
        return;
      }
      setDrafts((current) => {
        const next = { ...current };
        for (const profile of profiles) {
          if (!selectedIds.has(profile.id)) continue;
          const origPron = profile.pronunciationAiModel || profile.aiModel;
          const cleanupFallbacks = computeShiftedDraftFallbacks(
            profile.aiModel,
            profile.aiModelFallbacks,
            cleanup,
            updateFallbacks,
          );
          const pronFallbacks = computeShiftedDraftFallbacks(
            origPron,
            profile.pronunciationAiModelFallbacks,
            pron,
            updateFallbacks,
          );
          next[profile.id] = {
            aiModel: cleanup,
            aiModelFallbacks: cleanupFallbacks,
            pronunciationAiModel: pron,
            pronunciationAiModelFallbacks: pronFallbacks,
          };
        }
        return next;
      });
      setError('');
      return;
    }

    const chosen = bulkPrimaryModel === 'custom' ? bulkCustomPrimary.trim() : bulkPrimaryModel.trim();
    if (!isSafeGeminiModelId(chosen)) {
      setError('Enter a valid Gemini model ID before applying.');
      return;
    }
    const targetScope = bulkScope === 'cleanup-only'
      ? 'cleanup'
      : bulkScope === 'pronunciation-only'
        ? 'pronunciation'
        : 'both';
    applySingleModelToSelected(chosen, targetScope);
  }, [
    selectedIds,
    bulkScope,
    bulkCleanupModel,
    bulkCustomCleanup,
    bulkPronunciationModel,
    bulkCustomPronunciation,
    bulkPrimaryModel,
    bulkCustomPrimary,
    updateFallbacks,
    profiles,
    applySingleModelToSelected,
  ]);

  const handleRefresh = useCallback(async () => {
    setError('');
    const result = await refreshNow();
    if (!result) {
      toast.error('Failed to refresh Gemini models.');
      return;
    }
    if (result.refreshed) {
      const count = result.newlyDiscoveredCount ?? 0;
      toast.success(
        count > 0
          ? `Refreshed ${result.catalog.models.length} models (${count} new).`
          : `Refreshed ${result.catalog.models.length} models (all up to date).`,
      );
    } else if (result.statusNotice?.message) {
      toast(result.statusNotice.message);
    }
  }, [refreshNow]);

  const dirtyPatches = useMemo((): GeminiGeneratorModelPatch[] => {
    const patches: GeminiGeneratorModelPatch[] = [];
    for (const profile of profiles) {
      const draft = drafts[profile.id];
      if (!draft || !isProfileDirty(profile, draft)) continue;
      patches.push({
        profileId: profile.id,
        aiModel: draft.aiModel,
        ...(draft.aiModelFallbacks !== undefined ? { aiModelFallbacks: draft.aiModelFallbacks } : {}),
        pronunciationAiModel: draft.pronunciationAiModel,
        ...(draft.pronunciationAiModelFallbacks !== undefined
          ? { pronunciationAiModelFallbacks: draft.pronunciationAiModelFallbacks }
          : {}),
      });
    }
    return patches;
  }, [profiles, drafts]);

  const handleSave = useCallback(async () => {
    if (isSaving || dirtyPatches.length === 0) return;
    setIsSaving(true);
    setError('');
    try {
      const response = await fetch('/api/gemini-models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'apply',
          catalogVersion: catalog?.catalogVersion,
          updates: dirtyPatches,
        }),
      });
      const result = await response.json().catch(() => ({})) as {
        error?: string;
        updatedProfileCount?: number;
        smartAudioProfiles?: SmartAudioProfile[];
      };
      if (!response.ok) {
        throw new Error(result.error || 'Could not save model updates.');
      }
      const updatedProfiles = Array.isArray(result.smartAudioProfiles) ? result.smartAudioProfiles : [];
      notifySmartAudioProfilesUpdated();
      notifyGeminiModelsUpdated();
      toast.success(
        `Updated ${result.updatedProfileCount ?? dirtyPatches.length} AI generator${(result.updatedProfileCount ?? dirtyPatches.length) === 1 ? '' : 's'}.`,
      );
      onApplied?.(updatedProfiles);
      closeModal();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save model updates.');
    } finally {
      setIsSaving(false);
    }
  }, [isSaving, dirtyPatches, catalog?.catalogVersion, onApplied, closeModal]);

  const handleDismiss = useCallback(async () => {
    if (isSaving) return;
    setIsSaving(true);
    setError('');
    try {
      const response = await fetch('/api/gemini-models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'dismiss',
          catalogVersion: catalog?.catalogVersion,
        }),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(result.error || 'Could not save your model choice.');
      }
      notifyGeminiModelsUpdated();
      closeModal();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save your model choice.');
    } finally {
      setIsSaving(false);
    }
  }, [isSaving, catalog?.catalogVersion, closeModal]);

  const allSelected = profiles.length > 0 && selectedIds.size === profiles.length;
  const toggleSelectAll = () => {
    if (allSelected) setSelectedIds(new Set());
    else setSelectedIds(new Set(profiles.map((profile) => profile.id)));
  };

  if (!shouldBeActive) return null;
  if (mode === 'auto' && (!hasFetched || !offer?.autoPromptAvailable)) return null;

  const newModelIds = offer?.newlyDiscoveredModelIds ?? catalog?.newlyDiscoveredModelIds ?? [];
  const showUpdateTitle = mode === 'auto' || Boolean(offer?.autoPromptAvailable) || newModelIds.length > 0;

  return (
    <ModalFrame open onClose={mode === 'auto' ? () => undefined : closeModal} size="xl">
      <div className="flex max-h-[88vh] flex-col bg-surface text-foreground">
        {/* Header */}
        <div className="flex flex-col gap-3 border-b border-line px-6 py-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-foreground">
              {showUpdateTitle ? 'Gemini Model Updates Available' : 'Update AI Generator Models'}
            </h2>
            <p className="mt-1 text-xs text-soft">
              Auto-refreshes every 30 days · Last refreshed: {formatDateLabel(catalog?.fetchedAt)} · {formatNextRefreshLabel(catalog?.nextRefreshAt)}
            </p>
            {newModelIds.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <span className="text-xs font-medium text-accent">New models:</span>
                {newModelIds.slice(0, 6).map((id) => (
                  <span
                    key={id}
                    className="rounded border border-accent-line bg-accent-wash px-2 py-0.5 font-mono text-xs text-accent"
                  >
                    {id}
                  </span>
                ))}
                {newModelIds.length > 6 && (
                  <span className="text-xs text-faint">+{newModelIds.length - 6} more</span>
                )}
              </div>
            )}
          </div>
          <button
            type="button"
            disabled={isRefreshing || isSaving}
            onClick={() => void handleRefresh()}
            className="shrink-0 rounded border border-line bg-surface-raised px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent-wash disabled:opacity-50"
          >
            {isRefreshing ? 'Refreshing…' : 'Refresh Models Now'}
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-4">
          {statusNotice && (
            <div className="rounded border border-line bg-surface-sunken px-3 py-2 text-xs text-warning">
              {statusNotice.message}
            </div>
          )}

          {/* Bulk Controls */}
          <section className="space-y-4 rounded-lg border border-line bg-surface-sunken p-4">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h3 className="text-sm font-semibold text-foreground">Update All Generators at Once</h3>
                <p className="text-xs text-soft">
                  Pick a model sort and apply it to every checked AI generator below, then review before saving.
                </p>
              </div>
              <label className="flex items-center gap-2 text-xs text-soft">
                <input
                  type="checkbox"
                  checked={includePreview}
                  onChange={(event) => setIncludePreview(event.target.checked)}
                />
                Include preview models
              </label>
            </div>

            {/* Sort filter pills */}
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-xs font-medium text-soft">Sort:</span>
              {TIER_PILLS.map((pill) => {
                const active = tierFilter === pill.id;
                return (
                  <button
                    key={pill.id}
                    type="button"
                    onClick={() => setTierFilter(pill.id)}
                    className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                      active
                        ? 'border-accent-line bg-accent text-background'
                        : 'border-line bg-surface text-foreground hover:bg-accent-wash'
                    }`}
                  >
                    {pill.label}
                  </button>
                );
              })}
            </div>

            {/* One-click presets */}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={selectedIds.size === 0}
                onClick={applyUpgradeEachInCurrentSort}
                className="rounded border border-accent-line bg-accent-wash px-3 py-1.5 text-xs font-medium text-accent transition-colors hover:bg-surface disabled:opacity-50"
              >
                Upgrade each to latest in its current sort
              </button>
              {latestByTier.flash && (
                <button
                  type="button"
                  disabled={selectedIds.size === 0}
                  onClick={() => applySingleModelToSelected(latestByTier.flash!.id, 'both')}
                  className="rounded border border-line bg-surface px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent-wash disabled:opacity-50"
                >
                  All → {latestByTier.flash.id}
                </button>
              )}
              {latestByTier['flash-lite'] && (
                <button
                  type="button"
                  disabled={selectedIds.size === 0}
                  onClick={() => applySingleModelToSelected(latestByTier['flash-lite']!.id, 'both')}
                  className="rounded border border-line bg-surface px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent-wash disabled:opacity-50"
                >
                  All → {latestByTier['flash-lite'].id}
                </button>
              )}
              {latestByTier.pro && (
                <button
                  type="button"
                  disabled={selectedIds.size === 0}
                  onClick={() => applySingleModelToSelected(latestByTier.pro!.id, 'both')}
                  className="rounded border border-line bg-surface px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent-wash disabled:opacity-50"
                >
                  All → {latestByTier.pro.id}
                </button>
              )}
              {latestByTier.gemma && (
                <button
                  type="button"
                  disabled={selectedIds.size === 0}
                  onClick={() => applySingleModelToSelected(latestByTier.gemma!.id, 'both')}
                  className="rounded border border-line bg-surface px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent-wash disabled:opacity-50"
                >
                  All → {latestByTier.gemma.id}
                </button>
              )}
            </div>

            {/* Custom bulk model selector */}
            <div className="grid grid-cols-1 gap-3 border-t border-line-soft pt-3 md:grid-cols-12 md:items-end">
              <label className="block space-y-1 md:col-span-4">
                <span className="text-xs font-medium text-soft">Apply to</span>
                <select
                  aria-label="Bulk update target"
                  value={bulkScope}
                  onChange={(event) => setBulkScope(event.target.value as BulkScope)}
                  className="w-full rounded border border-line bg-surface px-2.5 py-2 text-xs text-foreground"
                >
                  <option value="both-same">Both Cleanup &amp; Pronunciation (same model)</option>
                  <option value="both-separate">Separate Cleanup &amp; Pronunciation</option>
                  <option value="cleanup-only">Cleanup only</option>
                  <option value="pronunciation-only">Pronunciation only</option>
                </select>
              </label>

              {bulkScope === 'both-separate' ? (
                <>
                  <div className="space-y-1 md:col-span-3">
                    <label className="block text-xs font-medium text-soft">Cleanup model</label>
                    <select
                      aria-label="Bulk cleanup model"
                      value={bulkCleanupModel}
                      onChange={(event) => setBulkCleanupModel(event.target.value)}
                      className="w-full rounded border border-line bg-surface px-2.5 py-2 text-xs text-foreground"
                    >
                      {filteredOptions.map((option) => (
                        <option key={option.id} value={option.id}>{option.name}</option>
                      ))}
                      <option value="custom">Custom model ID…</option>
                    </select>
                    {bulkCleanupModel === 'custom' && (
                      <input
                        type="text"
                        placeholder="e.g. gemini-4.0-flash-lite"
                        value={bulkCustomCleanup}
                        onChange={(event) => setBulkCustomCleanup(event.target.value)}
                        className="w-full rounded border border-line bg-surface px-2.5 py-1.5 font-mono text-xs text-foreground"
                      />
                    )}
                  </div>
                  <div className="space-y-1 md:col-span-3">
                    <label className="block text-xs font-medium text-soft">Pronunciation model</label>
                    <select
                      aria-label="Bulk pronunciation model"
                      value={bulkPronunciationModel}
                      onChange={(event) => setBulkPronunciationModel(event.target.value)}
                      className="w-full rounded border border-line bg-surface px-2.5 py-2 text-xs text-foreground"
                    >
                      {filteredOptions.map((option) => (
                        <option key={option.id} value={option.id}>{option.name}</option>
                      ))}
                      <option value="custom">Custom model ID…</option>
                    </select>
                    {bulkPronunciationModel === 'custom' && (
                      <input
                        type="text"
                        placeholder="e.g. gemini-4.0-flash"
                        value={bulkCustomPronunciation}
                        onChange={(event) => setBulkCustomPronunciation(event.target.value)}
                        className="w-full rounded border border-line bg-surface px-2.5 py-1.5 font-mono text-xs text-foreground"
                      />
                    )}
                  </div>
                </>
              ) : (
                <div className="space-y-1 md:col-span-6">
                  <label className="block text-xs font-medium text-soft">
                    Selected model ({tierFilter === 'all' ? 'All sorts' : GEMINI_MODEL_TIER_META[tierFilter].shortLabel})
                  </label>
                  <select
                    aria-label="Bulk selected model"
                    value={bulkPrimaryModel}
                    onChange={(event) => setBulkPrimaryModel(event.target.value)}
                    className="w-full rounded border border-line bg-surface px-2.5 py-2 text-xs text-foreground"
                  >
                    {filteredOptions.map((option) => (
                      <option key={option.id} value={option.id}>{option.name}</option>
                    ))}
                    <option value="custom">Custom model ID…</option>
                  </select>
                  {bulkPrimaryModel === 'custom' && (
                    <input
                      type="text"
                      placeholder="Enter Gemini model ID"
                      value={bulkCustomPrimary}
                      onChange={(event) => setBulkCustomPrimary(event.target.value)}
                      className="w-full rounded border border-line bg-surface px-2.5 py-1.5 font-mono text-xs text-foreground"
                    />
                  )}
                </div>
              )}

              <div className="md:col-span-2">
                <button
                  type="button"
                  disabled={selectedIds.size === 0}
                  onClick={handleApplyBulkSelector}
                  className="w-full rounded bg-accent px-3 py-2 text-xs font-semibold text-background transition-colors hover:opacity-90 disabled:opacity-50"
                >
                  Apply to Selected
                </button>
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs text-soft">
              <input
                type="checkbox"
                checked={updateFallbacks}
                onChange={(event) => {
                  const checked = event.target.checked;
                  setUpdateFallbacks(checked);
                  setDrafts((current) => {
                    const next = { ...current };
                    for (const profile of profiles) {
                      const prev = current[profile.id];
                      if (!prev) continue;
                      const origPron = profile.pronunciationAiModel || profile.aiModel;
                      next[profile.id] = {
                        ...prev,
                        aiModelFallbacks: computeShiftedDraftFallbacks(
                          profile.aiModel,
                          profile.aiModelFallbacks,
                          prev.aiModel,
                          checked,
                        ),
                        pronunciationAiModelFallbacks: computeShiftedDraftFallbacks(
                          origPron,
                          profile.pronunciationAiModelFallbacks,
                          prev.pronunciationAiModel,
                          checked,
                        ),
                      };
                    }
                    return next;
                  });
                }}
              />
              Shift previous primary model into fallback slots
            </label>
          </section>

          {/* Per-generator review table */}
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-foreground">AI Generator Models</h3>
              <span className="text-xs text-soft">
                {selectedIds.size} of {profiles.length} selected · {dirtyPatches.length} modified
              </span>
            </div>
            <div className="overflow-x-auto rounded-lg border border-line">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-line bg-surface-sunken text-soft">
                  <tr>
                    <th className="w-10 px-3 py-2.5">
                      <input
                        type="checkbox"
                        aria-label="Select all AI generators"
                        checked={allSelected}
                        onChange={toggleSelectAll}
                      />
                    </th>
                    <th className="px-3 py-2.5 font-medium">Generator</th>
                    <th className="px-3 py-2.5 font-medium">Cleanup Model</th>
                    <th className="px-3 py-2.5 font-medium">Pronunciation Model</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-soft">
                  {profiles.map((profile) => {
                    const checked = selectedIds.has(profile.id);
                    const draft = drafts[profile.id] ?? {
                      aiModel: profile.aiModel,
                      pronunciationAiModel: profile.pronunciationAiModel || profile.aiModel,
                    };
                    const origPron = profile.pronunciationAiModel || profile.aiModel;
                    const cleanupChanged = draft.aiModel !== profile.aiModel;
                    const pronChanged = draft.pronunciationAiModel !== origPron;
                    const displayedCleanupFallbacks = draft.aiModelFallbacks ?? profile.aiModelFallbacks ?? [];
                    const displayedPronFallbacks = draft.pronunciationAiModelFallbacks ?? profile.pronunciationAiModelFallbacks ?? [];
                    const cleanupOptions = allOptions.some((o) => o.id === draft.aiModel)
                      ? allOptions
                      : [{ id: draft.aiModel, name: `${draft.aiModel} (Current)`, tier: 'other' as const, isPreview: false, isNew: false }, ...allOptions];
                    const pronOptions = allOptions.some((o) => o.id === draft.pronunciationAiModel)
                      ? allOptions
                      : [{ id: draft.pronunciationAiModel, name: `${draft.pronunciationAiModel} (Current)`, tier: 'other' as const, isPreview: false, isNew: false }, ...allOptions];

                    return (
                      <tr key={profile.id} className="hover:bg-surface-raised">
                        <td className="px-3 py-2.5 align-top">
                          <input
                            type="checkbox"
                            aria-label={`Select generator ${profile.name}`}
                            checked={checked}
                            onChange={(event) => {
                              setSelectedIds((current) => {
                                const next = new Set(current);
                                if (event.target.checked) next.add(profile.id);
                                else next.delete(profile.id);
                                return next;
                              });
                            }}
                          />
                        </td>
                        <td className="px-3 py-2.5 align-top">
                          <div className="font-medium text-foreground">{profile.name}</div>
                          <div className="mt-0.5 text-faint">
                            {WORKER_MODE_LABELS[profile.workerMode || 'standard'] || 'Standard'}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 align-top">
                          <select
                            aria-label={`Cleanup model for ${profile.name}`}
                            value={draft.aiModel}
                            onChange={(event) => {
                              const value = event.target.value;
                              setDrafts((current) => ({
                                ...current,
                                [profile.id]: {
                                  ...(current[profile.id] ?? draft),
                                  aiModel: value,
                                  aiModelFallbacks: computeShiftedDraftFallbacks(
                                    profile.aiModel,
                                    profile.aiModelFallbacks,
                                    value,
                                    updateFallbacks,
                                  ),
                                },
                              }));
                            }}
                            className="w-full min-w-44 rounded border border-line bg-surface px-2 py-1.5 text-xs text-foreground"
                          >
                            {cleanupOptions.map((option) => (
                              <option key={option.id} value={option.id}>{option.name}</option>
                            ))}
                          </select>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-faint">
                            <span>Current: {profile.aiModel}</span>
                            {cleanupChanged && (
                              <span className="font-medium text-success">Changed</span>
                            )}
                          </div>
                          {(draft.aiModelFallbacks !== undefined || displayedCleanupFallbacks.length > 0) && (
                            <div className="mt-0.5 font-mono text-faint">
                              Fallbacks: {displayedCleanupFallbacks.join(' → ') || 'none'}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2.5 align-top">
                          <select
                            aria-label={`Pronunciation model for ${profile.name}`}
                            value={draft.pronunciationAiModel}
                            onChange={(event) => {
                              const value = event.target.value;
                              setDrafts((current) => ({
                                ...current,
                                [profile.id]: {
                                  ...(current[profile.id] ?? draft),
                                  pronunciationAiModel: value,
                                  pronunciationAiModelFallbacks: computeShiftedDraftFallbacks(
                                    origPron,
                                    profile.pronunciationAiModelFallbacks,
                                    value,
                                    updateFallbacks,
                                  ),
                                },
                              }));
                            }}
                            className="w-full min-w-44 rounded border border-line bg-surface px-2 py-1.5 text-xs text-foreground"
                          >
                            {pronOptions.map((option) => (
                              <option key={option.id} value={option.id}>{option.name}</option>
                            ))}
                          </select>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-faint">
                            <span>Current: {origPron}</span>
                            {pronChanged && (
                              <span className="font-medium text-success">Changed</span>
                            )}
                          </div>
                          {(draft.pronunciationAiModelFallbacks !== undefined || displayedPronFallbacks.length > 0) && (
                            <div className="mt-0.5 font-mono text-faint">
                              Fallbacks: {displayedPronFallbacks.join(' → ') || 'none'}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {error && (
            <p role="alert" className="rounded border border-line bg-danger-wash px-3 py-2 text-xs text-danger">
              {error}
            </p>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-col gap-3 border-t border-line px-6 py-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs text-soft">
            Prompts, API keys, and pronunciation dictionaries stay unchanged.
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            {mode === 'auto' ? (
              <>
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={closeModal}
                  className="rounded border border-line bg-surface px-3 py-2 text-xs font-medium text-soft transition-colors hover:bg-surface-raised hover:text-foreground disabled:opacity-50"
                >
                  Remind Me Later
                </button>
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => void handleDismiss()}
                  className="rounded border border-line bg-surface px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-surface-raised disabled:opacity-50"
                >
                  Keep Current Models
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={isSaving}
                onClick={closeModal}
                className="rounded border border-line bg-surface px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-surface-raised disabled:opacity-50"
              >
                Cancel
              </button>
            )}
            <button
              type="button"
              disabled={isSaving || dirtyPatches.length === 0}
              onClick={() => void handleSave()}
              className="rounded bg-accent px-4 py-2 text-xs font-semibold text-background transition-colors hover:opacity-90 disabled:opacity-50"
            >
              {isSaving
                ? 'Saving…'
                : `Save Updates (${dirtyPatches.length} ${dirtyPatches.length === 1 ? 'generator' : 'generators'})`}
            </button>
          </div>
        </div>
      </div>
    </ModalFrame>
  );
}
