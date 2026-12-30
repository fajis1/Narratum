'use client';

import { GeminiModelUpdateModal } from '@/components/GeminiModelUpdateModal';

export function GeminiPronunciationModelUpgradeModal({
  onResolved,
}: {
  onResolved: () => void;
}) {
  return <GeminiModelUpdateModal mode="auto" onResolved={onResolved} />;
}
