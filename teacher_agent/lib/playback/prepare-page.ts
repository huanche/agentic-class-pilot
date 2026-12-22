import { enumerateAssetManifest } from '@openmaic/dsl';
import { withAssetUrl } from '@/lib/media/use-asset-url';
import {
  isConcreteMediaAddress,
  resolveMediaRef,
  renderableMediaUrl,
} from '@/lib/media/resolve-media-ref';
import { useMediaGenerationStore } from '@/lib/store/media-generation';
import { isGeneratedMediaPlaceholder } from '@/lib/media/media-ref';
import { resolveAudioBlob } from '@/lib/media/resolve-audio-bytes';
import { nativePptxPage, waitNativeDriver } from '@/lib/onlyoffice/native-player';
import { audioSourceKey } from '@/lib/utils/audio-player';
import type { LegacySpeechAction } from '@/lib/media/convert-legacy-asset-refs';
import type { Scene, Stage } from '@/lib/types/stage';

export interface PreparedPlaybackPage {
  scene: Scene;
  audio: ReadonlyMap<string, Blob>;
  release(): void;
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      promise.catch(() => {});
      reject(signal.reason);
      return;
    }
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function fetchPlaybackBytes(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error('媒体下载失败');
  const blob = await response.blob();
  if (!blob.size || blob.type.startsWith('text/html')) throw new Error('媒体内容无效');
  return blob;
}

async function waitImage(url: string, signal: AbortSignal) {
  const image = new Image();
  image.src = url;
  try {
    await abortable(image.decode(), signal);
  } finally {
    if (signal.aborted) image.removeAttribute('src');
  }
  return image;
}

function replaceVideoUrls(value: unknown, videos: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') return videos.get(value) ?? value;
  if (Array.isArray(value)) return value.map((item) => replaceVideoUrls(item, videos));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, replaceVideoUrls(item, videos)]),
  );
}

/** Complete the current page before the first animation or speech action starts. */
export async function preparePlaybackPage(
  stage: Stage | null,
  scene: Scene,
  outerSignal: AbortSignal,
): Promise<PreparedPlaybackPage> {
  const controller = new AbortController();
  const signal = AbortSignal.any([outerSignal, controller.signal, AbortSignal.timeout(55_000)]);
  const audio = new Map<string, Blob>();
  const videos = new Map<string, string>();
  const images: HTMLImageElement[] = [];
  const release = () => {
    for (const url of videos.values()) URL.revokeObjectURL(url);
    videos.clear();
    images.length = 0;
  };
  const isNative = Boolean(nativePptxPage(stage, scene));
  const work: Array<() => Promise<unknown>> = [];
  if (document.fonts) work.push(() => abortable(document.fonts.ready, signal));
  if (isNative) work.push(() => abortable(waitNativeDriver(scene.id), signal));

  const audioKeys = new Set<string>();
  for (const action of scene.actions ?? []) {
    if (action.type !== 'speech') continue;
    const { audioId = '', audioUrl } = action as LegacySpeechAction;
    if (!audioId && !audioUrl) continue; // Text-only lessons use the selected live TTS.
    const key = audioSourceKey(audioId, audioUrl);
    if (audioKeys.has(key)) continue;
    audioKeys.add(key);
    work.push(async () => {
      try {
        const raw =
          audioId && !isConcreteMediaAddress(audioId)
            ? await abortable(
                resolveAudioBlob(audioId).catch(() => null),
                signal,
              )
            : null;
        const url = audioUrl || (isConcreteMediaAddress(audioId) ? audioId : undefined);
        const blob = raw ?? (url ? await fetchPlaybackBytes(url, signal) : null);
        signal.throwIfAborted();
        if (!blob?.size) throw new Error('空音频');
        audio.set(key, blob);
      } catch (error) {
        if (signal.aborted) throw error;
        throw new Error('本页配音加载失败，请重试');
      }
    });
  }

  const entries = isNative ? [] : enumerateAssetManifest({ stage: {}, scenes: [scene] }).entries;
  for (const { kind, ref } of entries) {
    if (kind === 'audio') continue;
    work.push(async () => {
      const fetchVisual = async (url: string | null | undefined) => {
        if (!url) {
          // Failed/disabled optional generation slots have no asset to buffer.
          if (isGeneratedMediaPlaceholder(ref)) return;
          throw new Error('本页有无法读取的媒体，请重试');
        }
        if (kind !== 'video') {
          const image = await waitImage(url, signal);
          signal.throwIfAborted();
          images.push(image);
          return;
        }
        const blob = await fetchPlaybackBytes(url, signal);
        signal.throwIfAborted();
        videos.set(ref, URL.createObjectURL(blob));
      };
      if (isConcreteMediaAddress(ref)) {
        await fetchVisual(ref.trim());
      } else {
        await abortable(
          withAssetUrl(ref, (url) => {
            const task = useMediaGenerationStore.getState().tasks[ref];
            return fetchVisual(url ?? renderableMediaUrl(resolveMediaRef(ref, task)));
          }),
          signal,
        );
      }
    });
  }

  try {
    let index = 0;
    const consume = async () => {
      while (index < work.length) {
        signal.throwIfAborted();
        const next = work[index++]!;
        await next();
      }
    };
    await Promise.all(Array.from({ length: Math.min(work.length, 5) }, consume));
    signal.throwIfAborted();
    const renderedScene = videos.size ? (replaceVideoUrls(scene, videos) as Scene) : scene;
    return { scene: renderedScene, audio, release };
  } catch (error) {
    const aborted = signal.aborted;
    controller.abort();
    release();
    if (aborted && !outerSignal.aborted) throw new Error('本页缓冲超时，请重试');
    throw error;
  }
}
