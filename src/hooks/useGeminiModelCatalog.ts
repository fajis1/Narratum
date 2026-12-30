'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { SmartAudioProfile } from '@/types/client';
import {
  buildGeminiModelSelectOptions,
  getBuiltinGeminiModelCatalog,
  type GeminiModelCatalogEntry,
  type GeminiModelCatalogSnapshot,
  type GeminiModelCatalogStatusNotice,
  type GeminiModelSelectOption,
  type GeminiModelUpdateOffer,
} from '@/lib/shared/gemini-model-catalog';

export const GEMINI_MODELS_UPDATED_EVENT = 'openreader:gemini-models-updated';
export const SMART_AUDIO_PROFILES_UPDATED_EVENT = 'smart-audio-profiles-updated';

export interface GeminiModelsApiResponse {
  catalog: GeminiModelCatalogSnapshot & { refreshIntervalMs?: number };
  offer: GeminiModelUpdateOffer;
  profiles: SmartAudioProfile[];
  selectedProfileId: string;
  statusNotice?: GeminiModelCatalogStatusNotice;
  refreshed?: boolean;
  newlyDiscoveredCount?: number;
}

interface CatalogStoreState {
  models: GeminiModelCatalogEntry[];
  catalog: (GeminiModelCatalogSnapshot & { refreshIntervalMs?: number }) | null;
  offer: GeminiModelUpdateOffer | null;
  profiles: SmartAudioProfile[];
  selectedProfileId: string;
  statusNotice: GeminiModelCatalogStatusNotice | null;
  isLoading: boolean;
  isRefreshing: boolean;
  hasFetched: boolean;
  error: string | null;
}

const INITIAL_MODELS = getBuiltinGeminiModelCatalog();

let storeState: CatalogStoreState = {
  models: INITIAL_MODELS,
  catalog: null,
  offer: null,
  profiles: [],
  selectedProfileId: '',
  statusNotice: null,
  isLoading: false,
  isRefreshing: false,
  hasFetched: false,
  error: null,
};

const listeners = new Set<() => void>();
let inFlightFetch: Promise<GeminiModelsApiResponse | null> | null = null;
let inFlightRefresh: Promise<GeminiModelsApiResponse | null> | null = null;

function emit() {
  for (const listener of listeners) {
    listener();
  }
}

function setStoreState(patch: Partial<CatalogStoreState>) {
  storeState = { ...storeState, ...patch };
  emit();
}

function applyApiResponse(data: GeminiModelsApiResponse) {
  setStoreState({
    models: Array.isArray(data.catalog?.models) && data.catalog.models.length > 0
      ? data.catalog.models
      : INITIAL_MODELS,
    catalog: data.catalog ?? null,
    offer: data.offer ?? null,
    profiles: Array.isArray(data.profiles) ? data.profiles : storeState.profiles,
    selectedProfileId: typeof data.selectedProfileId === 'string'
      ? data.selectedProfileId
      : storeState.selectedProfileId,
    statusNotice: data.statusNotice ?? null,
    hasFetched: true,
    error: null,
  });
}

export function notifySmartAudioProfilesUpdated(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SMART_AUDIO_PROFILES_UPDATED_EVENT));
  }
}

export function notifyGeminiModelsUpdated(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(GEMINI_MODELS_UPDATED_EVENT));
  }
}

export async function fetchGeminiModelsCatalog(force = false): Promise<GeminiModelsApiResponse | null> {
  if (inFlightFetch) return inFlightFetch;
  if (!force && storeState.hasFetched) return null;

  setStoreState({ isLoading: true, error: null });
  inFlightFetch = (async () => {
    try {
      const response = await fetch('/api/gemini-models', { cache: 'no-store' });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error || 'Could not load Gemini models.');
      }
      const data = await response.json() as GeminiModelsApiResponse;
      applyApiResponse(data);
      return data;
    } catch (error) {
      setStoreState({
        error: error instanceof Error ? error.message : 'Could not load Gemini models.',
        hasFetched: true,
      });
      return null;
    } finally {
      setStoreState({ isLoading: false });
      inFlightFetch = null;
    }
  })();

  return inFlightFetch;
}

export async function refreshGeminiModelsCatalogNow(): Promise<GeminiModelsApiResponse | null> {
  if (inFlightRefresh) return inFlightRefresh;
  setStoreState({ isRefreshing: true, error: null });
  inFlightRefresh = (async () => {
    try {
      const response = await fetch('/api/gemini-models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'refresh' }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error || 'Could not refresh Gemini models.');
      }
      const data = await response.json() as GeminiModelsApiResponse;
      applyApiResponse(data);
      notifyGeminiModelsUpdated();
      return data;
    } catch (error) {
      setStoreState({
        error: error instanceof Error ? error.message : 'Could not refresh Gemini models.',
      });
      return null;
    } finally {
      setStoreState({ isRefreshing: false });
      inFlightRefresh = null;
    }
  })();

  return inFlightRefresh;
}

export interface UseGeminiModelCatalogResult {
  models: GeminiModelCatalogEntry[];
  selectOptions: GeminiModelSelectOption[];
  selectOptionsWithCustom: Array<{ id: string; name: string }>;
  catalog: (GeminiModelCatalogSnapshot & { refreshIntervalMs?: number }) | null;
  offer: GeminiModelUpdateOffer | null;
  profiles: SmartAudioProfile[];
  selectedProfileId: string;
  statusNotice: GeminiModelCatalogStatusNotice | null;
  isLoading: boolean;
  isRefreshing: boolean;
  hasFetched: boolean;
  error: string | null;
  reload: () => Promise<GeminiModelsApiResponse | null>;
  refreshNow: () => Promise<GeminiModelsApiResponse | null>;
}

export function useGeminiModelCatalog(options?: {
  enabled?: boolean;
}): UseGeminiModelCatalogResult {
  const enabled = options?.enabled !== false;
  const [snapshot, setSnapshot] = useState<CatalogStoreState>(storeState);

  useEffect(() => {
    const onChange = () => setSnapshot(storeState);
    listeners.add(onChange);
    setSnapshot(storeState);
    return () => {
      listeners.delete(onChange);
    };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    if (!storeState.hasFetched && !inFlightFetch) {
      void fetchGeminiModelsCatalog(false);
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    const onProfilesChanged = () => {
      void fetchGeminiModelsCatalog(true);
    };
    window.addEventListener(SMART_AUDIO_PROFILES_UPDATED_EVENT, onProfilesChanged);
    return () => {
      window.removeEventListener(SMART_AUDIO_PROFILES_UPDATED_EVENT, onProfilesChanged);
    };
  }, [enabled]);

  const selectOptions = useMemo(
    () => buildGeminiModelSelectOptions(snapshot.models, snapshot.catalog?.newlyDiscoveredModelIds ?? []),
    [snapshot.models, snapshot.catalog?.newlyDiscoveredModelIds],
  );

  const selectOptionsWithCustom = useMemo(
    () => [
      ...selectOptions.map((option) => ({ id: option.id, name: option.name })),
      { id: 'custom', name: 'Custom Model Identifier...' },
    ],
    [selectOptions],
  );

  const reload = useCallback(() => fetchGeminiModelsCatalog(true), []);
  const refreshNow = useCallback(() => refreshGeminiModelsCatalogNow(), []);

  return {
    models: snapshot.models,
    selectOptions,
    selectOptionsWithCustom,
    catalog: snapshot.catalog,
    offer: snapshot.offer,
    profiles: snapshot.profiles,
    selectedProfileId: snapshot.selectedProfileId,
    statusNotice: snapshot.statusNotice,
    isLoading: snapshot.isLoading,
    isRefreshing: snapshot.isRefreshing,
    hasFetched: snapshot.hasFetched,
    error: snapshot.error,
    reload,
    refreshNow,
  };
}
