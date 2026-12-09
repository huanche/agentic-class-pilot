import { afterEach, describe, expect, it, vi } from 'vitest';
import { preparePlaybackPage } from '@/lib/playback/prepare-page';
import type { Scene } from '@/lib/types/stage';
import { audioSourceKey } from '@/lib/utils/audio-player';
import { nativePptxPage, waitNativeDriver } from '@/lib/onlyoffice/native-player';

vi.mock('@/lib/media/resolve-audio-bytes', () => ({
  resolveAudioBlob: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/onlyoffice/native-player', () => ({
  nativePptxPage: vi.fn(),
  waitNativeDriver: vi.fn(),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const audioUrl = '/api/classroom-media/demo/audio/lecture.mp3';
const scene = {
  id: 'page-1',
  type: 'slide',
  content: { type: 'slide', canvas: { elements: [] } },
  actions: [
    { id: 'speech-1', type: 'speech', text: '一', audioUrl },
    { id: 'speech-2', type: 'speech', text: '二', audioUrl },
  ],
} as unknown as Scene;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('page playback buffering', () => {
  it('waits for native visuals and all narration bytes before releasing the page', async () => {
    const visuals = deferred<void>();
    const audio = deferred<Blob>();
    const body = vi.fn(() => audio.promise);
    const fetch = vi.fn().mockResolvedValue({ ok: true, blob: body });
    vi.stubGlobal('document', {});
    vi.stubGlobal('fetch', fetch);
    vi.mocked(nativePptxPage).mockReturnValue({} as NonNullable<ReturnType<typeof nativePptxPage>>);
    vi.mocked(waitNativeDriver).mockImplementation(async () => {
      await visuals.promise;
      return {} as Awaited<ReturnType<typeof waitNativeDriver>>;
    });

    const ready = vi.fn();
    const prepared = preparePlaybackPage(null, scene, new AbortController().signal).then(ready);
    await vi.waitFor(() => expect(body).toHaveBeenCalledOnce());
    expect(ready).not.toHaveBeenCalled();
    const bytes = new Blob(['narration'], { type: 'audio/mpeg' });
    audio.resolve(bytes);
    await Promise.resolve();
    expect(ready).not.toHaveBeenCalled();
    visuals.resolve(undefined);
    await prepared;
    expect(ready).toHaveBeenCalledWith(
      expect.objectContaining({
        scene,
        audio: new Map([[audioSourceKey('', audioUrl), bytes]]),
      }),
    );
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('rejects a failed narration instead of letting the page play silently', async () => {
    vi.stubGlobal('document', {});
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 404 })));
    await expect(preparePlaybackPage(null, scene, new AbortController().signal)).rejects.toThrow(
      '本页配音加载失败',
    );
  });

  it('aborts a previous page when the viewer moves on', async () => {
    vi.stubGlobal('document', {});
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url, { signal }: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
      ),
    );
    const controller = new AbortController();
    const pending = preparePlaybackPage(null, scene, controller.signal);
    controller.abort(new DOMException('Page switched', 'AbortError'));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});
