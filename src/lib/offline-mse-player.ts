import { getCompletedChunk, getCompletedVideo, getCompletedVideoMeta } from "./download-store";

/**
 * 判断当前运行环境是否支持基于 MediaSource / ManagedMediaSource 的离线 fMP4 流式播放
 * - iOS 17.1+ Safari & iOS 主屏幕 PWA：原生提供 window.ManagedMediaSource
 * - Android Chrome / Edge / 桌面浏览器：原生提供 window.MediaSource
 */
export function isOfflineMseSupported(): boolean {
  if (typeof window === "undefined") return false;
  const MS = (window as any).ManagedMediaSource || window.MediaSource;
  return typeof MS === "function" && typeof MS.isTypeSupported === "function";
}

/**
 * 从 chunk0 的 ftyp + moov 盒子中提取精确的 H.264 / AAC codec 字符串
 */
function extractCodecsFromMp4Init(u8: Uint8Array): string[] {
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let videoCodec: string | null = null;
  let audioCodec: string | null = null;
  const hex = (n: number) => n.toString(16).padStart(2, "0");

  const walk = (off: number, end: number) => {
    while (off + 8 <= end) {
      const size = view.getUint32(off);
      if (size < 8 || off + size > end) break;
      const type = String.fromCharCode(
        u8[off + 4],
        u8[off + 5],
        u8[off + 6],
        u8[off + 7]
      );

      if (type === "moov" || type === "trak" || type === "mdia" || type === "minf" || type === "stbl") {
        walk(off + 8, off + size);
      } else if (type === "stsd") {
        // FullBox: 4 bytes version/flags + 4 bytes entry_count
        walk(off + 16, off + size);
      } else if (type === "avc1" || type === "avc3") {
        // VisualSampleEntry: 8 bytes header + 78 bytes fields -> child boxes at +86
        walk(off + 86, off + size);
        if (!videoCodec) videoCodec = "avc1.4d401f";
      } else if (type === "avcC" && off + 12 <= off + size) {
        videoCodec = `avc1.${hex(u8[off + 9])}${hex(u8[off + 10])}${hex(u8[off + 11])}`;
      } else if (type === "hvc1" || type === "hev1") {
        videoCodec = type;
      } else if (type === "mp4a") {
        audioCodec = "mp4a.40.2";
      }
      off += size;
    }
  };

  try {
    walk(0, Math.min(u8.byteLength, 65536));
  } catch {}

  const list: string[] = [];
  if (videoCodec) list.push(videoCodec);
  if (audioCodec) list.push(audioCodec);
  return list;
}

function pickSupportedMime(MS: any, chunk0: Uint8Array): string | null {
  const detected = extractCodecsFromMp4Init(chunk0);
  const candidates: string[] = [];
  if (detected.length > 0) {
    candidates.push(`video/mp4; codecs="${detected.join(", ")}"`);
  }
  candidates.push(
    'video/mp4; codecs="avc1.640028, mp4a.40.2"',
    'video/mp4; codecs="avc1.4d401f, mp4a.40.2"',
    'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
    'video/mp4; codecs="avc1.640028"',
    'video/mp4; codecs="avc1.42E01E"'
  );

  for (const mime of candidates) {
    try {
      if (MS.isTypeSupported(mime)) return mime;
    } catch {}
  }
  return null;
}

export interface OfflineMseHandle {
  destroy: () => void;
}

/**
 * 将 IndexedDB 中分块保存的 fMP4 直接通过 MediaSource / ManagedMediaSource 流式喂入 <video>
 * 彻底绕过 iOS Standalone PWA 下 Service Worker 媒体拦截受限与 raw fMP4 解码失败的问题，
 * 同时保持手机端极低内存峰值（~24MB 滑动窗口）。
 */
export function attachOfflineMsePlayer(
  video: HTMLVideoElement,
  taskId: string,
  onFatalError?: (err: Error) => void
): OfflineMseHandle {
  let destroyed = false;
  let objectUrl: string | null = null;
  let mediaSource: any = null;
  let sourceBuffer: SourceBuffer | null = null;
  let chunkCount = 0;
  let totalDuration = 0;
  let nextChunkIndex = 0;
  let isBusy = false;
  let pendingSeekTime: number | null = null;
  let hasEndedStream = false;

  const MS = (window as any).ManagedMediaSource || window.MediaSource;
  const isManaged = Boolean((window as any).ManagedMediaSource && MS === (window as any).ManagedMediaSource);

  const fail = (err: Error) => {
    if (destroyed) return;
    console.warn("[OfflineMSE] 播放异常:", err);
    onFatalError?.(err);
  };

  if (!MS) {
    fail(new Error("当前浏览器不支持 MediaSource / ManagedMediaSource"));
    return { destroy: () => {} };
  }

  const waitUpdateEnd = (sb: SourceBuffer): Promise<void> => {
    if (!sb.updating) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        sb.removeEventListener("updateend", done);
        sb.removeEventListener("error", done);
        resolve();
      };
      sb.addEventListener("updateend", done, { once: true });
      sb.addEventListener("error", done, { once: true });
    });
  };

  const getBufferedAhead = (t: number): { buffered: boolean; ahead: number; rangeEnd: number } => {
    if (!sourceBuffer) return { buffered: false, ahead: 0, rangeEnd: 0 };
    const ranges = sourceBuffer.buffered;
    for (let i = 0; i < ranges.length; i++) {
      const start = ranges.start(i);
      const end = ranges.end(i);
      if (t >= start - 0.5 && t <= end + 0.1) {
        return { buffered: true, ahead: Math.max(0, end - t), rangeEnd: end };
      }
    }
    return { buffered: false, ahead: 0, rangeEnd: 0 };
  };

  const isMediaSourceUsable = () =>
    Boolean(mediaSource && (mediaSource.readyState === "open" || mediaSource.readyState === "ended"));

  const evictOldBuffer = async (keepFromSec: number) => {
    if (destroyed || !sourceBuffer || !isMediaSourceUsable()) return;
    if (keepFromSec <= 15) return;
    const ranges = sourceBuffer.buffered;
    if (ranges.length === 0) return;
    const firstStart = ranges.start(0);
    const removeEnd = keepFromSec - 15;
    if (removeEnd > firstStart + 5) {
      await waitUpdateEnd(sourceBuffer);
      if (destroyed || !isMediaSourceUsable()) return;
      try {
        sourceBuffer.remove(firstStart, removeEnd);
        await waitUpdateEnd(sourceBuffer);
      } catch {}
    }
  };

  const appendChunkSafe = async (idx: number): Promise<boolean> => {
    if (destroyed || !sourceBuffer || !isMediaSourceUsable()) return false;
    const raw = await getCompletedChunk(taskId, idx);
    if (destroyed || !raw || raw.byteLength === 0) return false;
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);

    for (let attempt = 0; attempt < 2; attempt++) {
      if (destroyed || !sourceBuffer || !isMediaSourceUsable()) return false;
      await waitUpdateEnd(sourceBuffer);
      if (destroyed || !isMediaSourceUsable()) return false;
      try {
        sourceBuffer.appendBuffer(bytes as unknown as BufferSource);
        await waitUpdateEnd(sourceBuffer);
        return true;
      } catch (err: any) {
        if (err?.name === "QuotaExceededError" && attempt === 0) {
          // 清理旧缓冲释放配额后重试
          await evictOldBuffer(Math.max(0, video.currentTime));
          continue;
        }
        throw err;
      }
    }
    return false;
  };

  const handleSeekTo = async (targetTime: number) => {
    if (destroyed || !sourceBuffer || !isMediaSourceUsable()) return;
    const status = getBufferedAhead(targetTime);
    if (status.buffered) return;

    const effectiveDur = totalDuration > 0 ? totalDuration : mediaSource.duration || 0;
    let estIdx =
      effectiveDur > 0 && chunkCount > 1
        ? Math.floor((targetTime / effectiveDur) * chunkCount)
        : 0;
    estIdx = Math.max(0, Math.min(chunkCount - 1, estIdx));

    // 先清理远离目标点的缓冲，防止 iOS SourceBuffer 内存超限
    await waitUpdateEnd(sourceBuffer);
    if (destroyed || !isMediaSourceUsable()) return;
    const ranges = sourceBuffer.buffered;
    if (ranges.length > 0) {
      try {
        sourceBuffer.remove(0, Infinity);
        await waitUpdateEnd(sourceBuffer);
      } catch {}
    }

    // 最多探测 6 个邻近分片以精确覆盖目标时间点
    const tried = new Set<number>();
    let probeIdx = estIdx;
    for (let step = 0; step < 6; step++) {
      if (destroyed || probeIdx < 0 || probeIdx >= chunkCount || tried.has(probeIdx)) break;
      tried.add(probeIdx);

      await appendChunkSafe(probeIdx);
      if (destroyed || !sourceBuffer) return;

      const check = getBufferedAhead(targetTime);
      if (check.buffered) {
        nextChunkIndex = probeIdx + 1;
        hasEndedStream = false;
        return;
      }

      // 判断刚追加的分片位于目标时间之前还是之后，向正确方向移动
      const r = sourceBuffer.buffered;
      if (r.length === 0) break;
      let nearestStart = r.start(0);
      let nearestEnd = r.end(r.length - 1);
      for (let i = 0; i < r.length; i++) {
        if (Math.abs(r.start(i) - targetTime) < Math.abs(nearestStart - targetTime)) {
          nearestStart = r.start(i);
          nearestEnd = r.end(i);
        }
      }

      if (targetTime < nearestStart && probeIdx > 0) {
        probeIdx--;
      } else if (targetTime > nearestEnd && probeIdx < chunkCount - 1) {
        probeIdx++;
      } else {
        break;
      }
    }

    nextChunkIndex = Math.min(chunkCount, probeIdx + 1);
    hasEndedStream = false;
  };

  const pump = async () => {
    if (destroyed || isBusy || !sourceBuffer || !isMediaSourceUsable()) return;
    isBusy = true;

    try {
      while (!destroyed && sourceBuffer && isMediaSourceUsable()) {
        // 优先响应用户拖动进度条
        if (pendingSeekTime !== null) {
          const seekTarget = pendingSeekTime;
          pendingSeekTime = null;
          await handleSeekTo(seekTarget);
          continue;
        }

        const curTime = video.currentTime || 0;
        const { ahead } = getBufferedAhead(curTime);

        // 保持当前播放点前方 45 秒左右的平滑缓冲（低内存占用）
        if (ahead >= 45) {
          await evictOldBuffer(curTime);
          break;
        }

        if (nextChunkIndex >= chunkCount) {
          if (!hasEndedStream && mediaSource.readyState === "open" && !sourceBuffer.updating) {
            try {
              mediaSource.endOfStream();
              hasEndedStream = true;
            } catch {}
          }
          break;
        }

        await evictOldBuffer(curTime);
        await appendChunkSafe(nextChunkIndex);
        nextChunkIndex++;
      }
    } catch (err: any) {
      fail(err instanceof Error ? err : new Error(String(err)));
    } finally {
      isBusy = false;
      if (!destroyed && pendingSeekTime !== null) {
        void pump();
      }
    }
  };

  const onTimeUpdate = () => {
    void pump();
  };

  const onSeeking = () => {
    const t = video.currentTime;
    const status = getBufferedAhead(t);
    if (!status.buffered) {
      pendingSeekTime = t;
      void pump();
    }
  };

  const onSourceOpen = async () => {
    if (destroyed) return;
    try {
      const meta = await getCompletedVideoMeta(taskId);
      if (destroyed) return;
      if (!meta) {
        throw new Error("未找到离线视频元数据");
      }

      // 兼容旧版单体 Blob（非分块）：直接回退失败交由上层使用 Blob URL
      if (!meta.isChunked || !meta.chunkCount || meta.chunkCount <= 0) {
        const rec = await getCompletedVideo(taskId);
        if (rec?.blob) {
          throw new Error("非分块历史格式，切换至 Blob 播放");
        }
        throw new Error("未找到离线视频分片数据");
      }

      chunkCount = meta.chunkCount;
      totalDuration = meta.duration || 0;

      const chunk0 = await getCompletedChunk(taskId, 0);
      if (destroyed) return;
      if (!chunk0 || chunk0.byteLength === 0) {
        throw new Error("未找到离线视频首片数据");
      }
      const chunk0Bytes = chunk0 instanceof Uint8Array ? chunk0 : new Uint8Array(chunk0);

      const mime = pickSupportedMime(MS, chunk0Bytes);
      if (!mime) {
        throw new Error("当前浏览器 MSE 不支持该视频编码格式");
      }

      sourceBuffer = mediaSource.addSourceBuffer(mime);
      try {
        sourceBuffer!.mode = "segments";
      } catch {}

      // 写入首个包含 ftyp+moov 的分片
      sourceBuffer!.appendBuffer(chunk0Bytes as unknown as BufferSource);
      await waitUpdateEnd(sourceBuffer!);
      if (destroyed) return;

      nextChunkIndex = 1;

      if (totalDuration > 0 && mediaSource.readyState === "open") {
        try {
          mediaSource.duration = totalDuration;
        } catch {}
      }

      // 若全片仅 1 个分片，直接结束流；否则启动按需预缓冲
      if (chunkCount <= 1 && mediaSource.readyState === "open") {
        try {
          mediaSource.endOfStream();
          hasEndedStream = true;
        } catch {}
      } else {
        void pump();
      }
    } catch (err: any) {
      fail(err instanceof Error ? err : new Error(String(err)));
    }
  };

  try {
    mediaSource = new MS();
    if (isManaged) {
      // iOS 17.1+ ManagedMediaSource 强制要求先禁用 RemotePlayback 才能触发 sourceopen
      try {
        (video as any).disableRemotePlayback = true;
      } catch {}
    }
    mediaSource.addEventListener("sourceopen", onSourceOpen, { once: true });
    video.addEventListener("timeupdate", onTimeUpdate);
    video.addEventListener("seeking", onSeeking);

    objectUrl = URL.createObjectURL(mediaSource);
    video.src = objectUrl;
  } catch (err: any) {
    fail(err instanceof Error ? err : new Error(String(err)));
  }

  return {
    destroy: () => {
      destroyed = true;
      try {
        video.removeEventListener("timeupdate", onTimeUpdate);
        video.removeEventListener("seeking", onSeeking);
      } catch {}
      if (mediaSource) {
        try {
          mediaSource.removeEventListener("sourceopen", onSourceOpen);
        } catch {}
        mediaSource = null;
      }
      sourceBuffer = null;
      if (objectUrl) {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {}
        objectUrl = null;
      }
    },
  };
}
