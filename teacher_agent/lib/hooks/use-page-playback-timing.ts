'use client';

import { useEffect, useState, type RefObject } from 'react';
import type { Scene } from '@/lib/types/stage';
import type { PlaybackEngine } from '@/lib/playback/engine';
import type { LegacySpeechAction } from '@/lib/media/convert-legacy-asset-refs';
import { measureAudioDuration } from '@/lib/audio/audio-duration';
import { narrationKey, remainingPagePlayback } from '@/lib/playback/page-timing';
import { audioSourceKey } from '@/lib/utils/audio-player';

export function usePagePlaybackTiming(
  scene: Scene | null | undefined,
  engineRef: RefObject<PlaybackEngine | null>,
  audio: ReadonlyMap<string, Blob> | undefined,
) {
  const [timing, setTiming] = useState<{
    sceneId: string;
    seconds: number | null;
    estimated: boolean;
  }>();

  useEffect(() => {
    if (!scene || !['slide', 'interactive'].includes(scene.type)) return;
    const controller = new AbortController();
    const durations = new Map<string, number>();
    const update = () => {
      const engine = engineRef.current;
      const position =
        engine?.getCurrentSceneId() === scene.id ? engine.getPlaybackPosition() : null;
      const action = position && scene.actions?.[position.actionIndex];
      if (action?.type === 'speech' && position?.audioDurationMs) {
        durations.set(narrationKey(action), position.audioDurationMs);
      }
      const next = remainingPagePlayback(
        scene,
        position ?? {
          actionIndex: 0,
          elapsedMs: 0,
          audioDurationMs: null,
          speechRemainingMs: null,
        },
        durations,
      );
      setTiming((previous) =>
        previous?.sceneId === scene.id &&
        previous.seconds === next.seconds &&
        previous.estimated === next.estimated
          ? previous
          : { sceneId: scene.id, ...next },
      );
    };
    update();
    const timer = window.setInterval(update, 200);
    // Reuse the player's buffered narration. Fetching it for the clock would
    // compete with playback and duplicate the download on every page change.
    const clips = new Map<string, Blob>();
    for (const action of scene.actions ?? []) {
      if (action.type !== 'speech') continue;
      const { audioId = '', audioUrl } = action as LegacySpeechAction;
      const blob = audio?.get(audioSourceKey(audioId, audioUrl));
      if (blob) clips.set(narrationKey(action), blob);
    }
    const entries = clips.entries();
    const worker = async () => {
      for (const [key, blob] of entries) {
        if (controller.signal.aborted) return;
        try {
          const duration = measureAudioDuration(
            await blob.arrayBuffer(),
            blob.type.replace('audio/', ''),
          );
          if (
            duration != null &&
            Number.isFinite(duration) &&
            duration > 0 &&
            !controller.signal.aborted
          ) {
            // The playing media element is authoritative if it resolved first.
            if (!durations.has(key)) durations.set(key, duration * 1000);
            update();
          }
        } catch {
          /* Unknown/missing audio keeps an explicitly estimated clock. */
        }
      }
    };
    void worker();
    void worker();
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [scene, engineRef, audio]);

  return timing?.sceneId === scene?.id ? timing : undefined;
}
