'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import type { ClassroomVideoManifest } from '@/lib/classroom-video/types';

export function ClassroomMp4Export({ id, returnTo }: { id: string; returnTo?: string | null }) {
  const endpoint = '/api/classroom?id=' + encodeURIComponent(id);
  const [manifest, setManifest] = useState<ClassroomVideoManifest>();
  const [request, setRequest] = useState<{ version: string }>();
  const version = request?.version;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const current = manifest?.status;
  const pending = current?.state === 'queued' || current?.state === 'rendering';

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const response = await fetch(
          endpoint + '&video=draft' + (version ? '&version=' + encodeURIComponent(version) : ''),
          { cache: 'no-store', signal: controller.signal },
        );
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error || '导出状态读取失败');
        if (controller.signal.aborted) return;
        setManifest(payload.manifest ?? undefined);
        if (['queued', 'rendering'].includes(payload.manifest?.status.state))
          timer = setTimeout(() => void poll(), 2500);
      } catch (error) {
        if (!controller.signal.aborted)
          setError(error instanceof Error ? error.message : '导出状态读取失败');
        if (!controller.signal.aborted && version) timer = setTimeout(() => void poll(), 4000);
      }
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [endpoint, request, version]);

  async function start() {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          operation: current?.state === 'failed' ? 'retry-video' : 'prepare-video',
        }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.details || payload.error || 'MP4 导出失败');
      // A retry may use the original render version and still needs a fresh poll.
      setManifest((previous) => previous && { ...previous, status: payload.status });
      setRequest({ version: payload.version });
    } catch (error) {
      setError(error instanceof Error ? error.message : 'MP4 导出失败');
    } finally {
      setBusy(false);
    }
  }

  const safeReturn =
    returnTo?.startsWith('/') && !returnTo.startsWith('//')
      ? returnTo
      : '/classroom-player/' + encodeURIComponent(id);
  return (
    <main className="mx-auto max-w-3xl space-y-5 p-6">
      <Link className="text-sm text-muted-foreground hover:underline" href={safeReturn}>
        返回课件
      </Link>
      <div className="space-y-4 rounded-xl border bg-card p-6">
        <h1 className="text-xl font-semibold">逐页导出 MP4</h1>
        {manifest && <p className="text-sm text-muted-foreground">{manifest.title}</p>}
        <Button disabled={busy || pending} onClick={() => void start()}>
          {busy || pending
            ? '正在生成 MP4…'
            : current?.state === 'failed'
              ? '重试导出'
              : '生成 MP4'}
        </Button>
        {current && (
          <p role="status" className="text-sm">
            已完成 {current.completed} / {current.total} 段
          </p>
        )}
        {(error || current?.error) && (
          <p role="alert" className="text-sm text-destructive">
            {error || current?.error}
          </p>
        )}
        {manifest?.clips.length ? (
          <ul className="divide-y">
            {manifest.clips.map((clip, index) => {
              const title = manifest.scenes.find((scene) => scene.id === clip.sceneId)?.title;
              const ready =
                current?.state === 'ready' || current?.readySceneIds?.includes(clip.sceneId);
              return (
                <li
                  key={clip.sceneId}
                  className="flex items-center justify-between gap-3 py-2 text-sm"
                >
                  <span>{title || '第 ' + (index + 1) + ' 段'}</span>
                  {ready && (
                    <a
                      className="shrink-0 underline"
                      href={clip.url}
                      download={(title || '课件') + '.mp4'}
                    >
                      下载 MP4
                    </a>
                  )}
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    </main>
  );
}
