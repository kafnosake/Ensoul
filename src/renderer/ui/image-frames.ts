import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../core/api';
import { t } from '../core/i18n';
import { fileUrl } from './file-open';
import type { ImageViewState } from './image-open';

interface ImageFrame {
  path: string;
  url: string;
}

interface Size {
  w: number;
  h: number;
}

interface PendingFrame {
  frame: ImageFrame;
  kind: 'preview' | 'final';
  image: HTMLImageElement;
}

let imageRead = 0;

function frameAt(path: string, fresh = false): ImageFrame {
  const url = fileUrl(path);
  // 成品可能覆盖预览文件。显式重试也需要绕开 Chromium 缓存的同路径读取结果。
  return { path, url: fresh && url ? url + '?ensoul-image=' + ++imageRead : url };
}

function imageSize(image: HTMLImageElement): Size {
  return { w: image.naturalWidth || 1, h: image.naturalHeight || 1 };
}

/** 查看层由 path、liveKey 定位。仅挂载中的查看层订阅任务，解码成功才替换可见帧。 */
export function useImageFrames({ path, panel, liveKey }: ImageViewState) {
  const [frame, setFrame] = useState(() => frameAt(path));
  const visible = useRef(frame);
  const unreadable = useRef(false);
  const [bad, setBad] = useState(false);
  const [natural, setNatural] = useState<Size | null>(null);
  const [liveNote, setLiveNote] = useState('');
  const [pct, setPct] = useState<number | null>(null);
  const [stop, setStop] = useState<'' | 'done' | 'gone'>('');
  const [finalBad, setFinalBad] = useState('');
  const retryFinalRef = useRef<(() => void) | null>(null);

  const showFrame = useCallback((next: ImageFrame, size: Size | null) => {
    visible.current = next;
    unreadable.current = false;
    setFrame(next);
    setNatural(size);
    setBad(false);
  }, []);

  const onLoad = (image: HTMLImageElement) => {
    if (visible.current !== frame) return;
    unreadable.current = false;
    const size = imageSize(image);
    setNatural(previous => previous?.w === size.w && previous.h === size.h ? previous : size);
    setBad(false);
  };

  const onError = () => {
    if (visible.current !== frame) return;
    unreadable.current = true;
    setNatural(null);
    setBad(true);
  };

  const retryFinal = () => retryFinalRef.current?.();
  const retryImage = () => {
    if (finalBad === frame.path) retryFinal();
    else showFrame(frameAt(frame.path, true), null);
  };

  useEffect(() => {
    if (!liveKey) return;

    let pending: PendingFrame | null = null;
    let failedFinal = '';
    let done = false;
    let alive = true;

    const cancelPending = () => {
      if (!pending) return;
      pending.image.onload = null;
      pending.image.onerror = null;
      pending = null;
    };

    const request = (nextPath: string, kind: PendingFrame['kind']) => {
      if (!nextPath || (kind === 'final' && nextPath === failedFinal)) return;
      if (pending?.frame.path === nextPath && pending.kind === kind) return;
      cancelPending();

      const samePath = visible.current.path === nextPath;
      if (kind === 'preview' && samePath && !unreadable.current) return;

      if (failedFinal) {
        failedFinal = '';
        setFinalBad('');
      }
      const next = frameAt(nextPath, kind === 'final' || samePath);
      const image = new Image();
      const candidate = { frame: next, kind, image };
      pending = candidate;
      image.onload = () => {
        if (pending !== candidate) return;
        cancelPending();
        showFrame(next, imageSize(image));
        if (kind === 'final') {
          done = true;
          setStop('done');
          setLiveNote('');
          setPct(null);
        }
      };
      image.onerror = () => {
        if (pending !== candidate) return;
        cancelPending();
        if (kind === 'final') {
          failedFinal = nextPath;
          setFinalBad(nextPath);
          setStop('gone');
          setPct(null);
        }
      };
      image.src = next.url;
    };

    retryFinalRef.current = () => {
      if (!alive || !failedFinal) return;
      const failed = failedFinal;
      failedFinal = '';
      setFinalBad('');
      request(failed, 'final');
    };

    type LiveState = Awaited<ReturnType<typeof api.chat.liveState>>;
    const apply = (state: LiveState | null) => {
      if (!alive || !state || done) return;
      const task = (state.tasks ?? []).find(item => item?.key === liveKey);
      if (task) {
        if (pending?.kind === 'final') cancelPending();
        if (failedFinal) {
          failedFinal = '';
          setFinalBad('');
        }
        setStop('');
        setLiveNote(String(task.note || ''));
        setPct(typeof task.percent === 'number' && Number.isFinite(task.percent) ? task.percent : null);
        if (task.preview) request(task.preview, 'preview');
        return;
      }
      const last = state.images?.at(-1);
      if (last) request(last, 'final');
      // 一轮结束会立即广播空快照，之前交付的图可能还在解码。
      else setStop('gone');
    };

    let receivedLive = false;
    const off = api.chat.onLive(state => {
      if (!alive || state.panelId !== panel) return;
      receivedLive = true;
      apply(state);
    });
    void api.chat.liveState(panel).then(
      state => { if (!receivedLive) apply(state); },
      error => {
        if (alive && !receivedLive) setLiveNote(t('读取失败：') + String(error?.message || error));
      },
    );
    return () => {
      alive = false;
      cancelPending();
      off();
      retryFinalRef.current = null;
    };
  }, [liveKey, panel, showFrame]);

  return { frame, natural, bad, liveNote, pct, stop, finalBad, onLoad, onError, retryImage, retryFinal };
}
