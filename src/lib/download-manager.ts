// @ts-ignore
import muxjs from "mux.js";
import { smartFetch, parseM3U8, patchMp4InitSegment } from "./m3u8-downloader";
import { isOfflineMseSupported } from "./offline-mse-player";
import {
  saveTask,
  getTask,
  getAllTasks,
  deleteTask as dbDeleteTask,
  saveSegment,
  getSegment,
  getSegmentBatch,
  getDownloadedSegmentIndices,
  deleteSegmentsForTask,
  saveCompletedChunk,
  getCompletedChunk,
  saveCompletedVideo,
  getCompletedVideo,
  getCompletedVideoMeta,
  deleteCompletedVideo,
  requestPersistentStorage,
  getStorageQuota,
  loadDownloadSettings,
  saveDownloadSettings,
  DownloadSettings,
  DownloadTaskRecord,
} from "./download-store";

export type DownloadListener = (tasks: DownloadTaskRecord[]) => void;

export interface PendingShareExport {
  files: File[];
  title: string;
  totalSize: number;
  fallbackTaskIds: string[];
}

export type ExportVideoResult =
  | { status: "exported" }
  | { status: "cancelled" }
  | { status: "needs_share_gesture"; payload: PendingShareExport };

export interface BatchExportResult {
  exported: number;
  failed: number;
  cancelled: boolean;
  method: "directory" | "sequential" | "share";
  pendingShare?: PendingShareExport;
  notice?: string;
}

function detectPlatform() {
  if (typeof navigator === "undefined") {
    return { isIOS: false, isAndroid: false, isMobile: false, isStandalonePwa: false };
  }
  const ua = navigator.userAgent || "";
  const isIOS =
    /iPhone|iPad|iPod/i.test(ua) ||
    (navigator.platform === "MacIntel" && (navigator.maxTouchPoints || 0) > 1);
  const isAndroid = /Android/i.test(ua);
  const isMobile = isIOS || isAndroid || /Mobile/i.test(ua);
  const isStandalonePwa =
    typeof window !== "undefined" &&
    (window.matchMedia?.("(display-mode: standalone)").matches ||
      (navigator as any).standalone === true);
  return { isIOS, isAndroid, isMobile, isStandalonePwa };
}

class DownloadManager {
  private tasks: Map<string, DownloadTaskRecord> = new Map();
  private activeControllers: Map<string, AbortController> = new Map();
  private listeners: Set<DownloadListener> = new Set();
  private wakeLockSentinel: any = null;
  private initialized = false;
  private settings: DownloadSettings = loadDownloadSettings();

  constructor() {
    if (typeof window !== "undefined") {
      this.init();
    }
  }

  public getSettings(): DownloadSettings {
    return { ...this.settings };
  }

  public updateSettings(partial: Partial<DownloadSettings>): void {
    this.settings = { ...this.settings, ...partial };
    saveDownloadSettings(this.settings);
    this.notify();
    this.processQueue();
  }

  public async init(): Promise<void> {
    if (this.initialized) return;
    try {
      const records = await getAllTasks();
      for (const t of records) {
        // If a task was in a working state when the app closed, revert to paused so it can be resumed cleanly
        if (t.status === "downloading" || t.status === "remuxing" || t.status === "parsing") {
          t.status = "paused";
          t.speed = 0;
          await saveTask(t);
        }
        this.tasks.set(t.id, t);
      }
      this.initialized = true;
      this.notify();
      requestPersistentStorage().catch(() => {});
    } catch (err) {
      console.error("[DownloadManager] init failed:", err);
    }
  }

  public subscribe(listener: DownloadListener): () => void {
    this.listeners.add(listener);
    listener(this.getTaskList());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify() {
    const list = this.getTaskList();
    this.listeners.forEach((fn) => {
      try {
        fn(list);
      } catch (err) {
        console.error("[DownloadManager] notify error:", err);
      }
    });
  }

  public getTaskList(): DownloadTaskRecord[] {
    return Array.from(this.tasks.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  public getTask(id: string): DownloadTaskRecord | undefined {
    return this.tasks.get(id);
  }

  // Request screen wake lock while downloading to avoid mobile sleep
  private async acquireWakeLock() {
    if (typeof navigator !== "undefined" && "wakeLock" in navigator && !this.wakeLockSentinel) {
      try {
        this.wakeLockSentinel = await (navigator as any).wakeLock.request("screen");
        this.wakeLockSentinel.addEventListener("release", () => {
          this.wakeLockSentinel = null;
        });
      } catch (err) {
        // WakeLock request failed (e.g. low battery), non-fatal
      }
    }
  }

  private releaseWakeLock() {
    if (this.activeControllers.size === 0 && this.wakeLockSentinel) {
      try {
        this.wakeLockSentinel.release();
      } catch {}
      this.wakeLockSentinel = null;
    }
  }

  /**
   * Create or fetch an existing download task
   */
  public async createTask(params: {
    vodId?: string;
    vodName: string;
    episodeName: string;
    typeName?: string;
    cover?: string;
    m3u8Url: string;
    format?: "mp4" | "ts";
    concurrency?: number;
  }): Promise<DownloadTaskRecord> {
    await this.init();

    // Deterministic ID so duplicate adds reuse the same task
    const safeVodName = params.vodName.replace(/[^\w\u4e00-\u9fa5]/g, "_");
    const safeEpName = params.episodeName.replace(/[^\w\u4e00-\u9fa5]/g, "_");
    const taskId = `${safeVodName}_${safeEpName}_${params.format || "mp4"}`;

    const existing = this.tasks.get(taskId);
    if (existing) {
      // If typeName was missing before, backfill it
      if (params.typeName && !existing.typeName) {
        existing.typeName = params.typeName;
        saveTask(existing).catch(console.error);
      }
      if (params.concurrency) {
        existing.concurrency = params.concurrency;
        saveTask(existing).catch(console.error);
      }
      return existing;
    }

    const newTask: DownloadTaskRecord = {
      id: taskId,
      vodId: params.vodId,
      vodName: params.vodName,
      episodeName: params.episodeName,
      typeName: params.typeName,
      cover: params.cover,
      m3u8Url: params.m3u8Url,
      format: params.format || "mp4",
      status: "idle",
      concurrency: params.concurrency || this.settings.concurrency || 8,
      totalSegments: 0,
      downloadedCount: 0,
      downloadedBytes: 0,
      totalDuration: 0,
      speed: 0,
      percent: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    this.tasks.set(taskId, newTask);
    await saveTask(newTask);
    this.notify();
    return newTask;
  }

  /**
   * Start or resume downloading a task (supports 断点续传)
   */
  public async startTask(taskId: string): Promise<void> {
    await this.init();
    const task = this.tasks.get(taskId);
    if (!task) throw new Error("任务不存在");

    if (task.status === "downloading" || task.status === "remuxing") {
      return;
    }

    // 检查是否达到用户自定义的离线存储上限
    if (this.settings.storageLimitGB && this.settings.storageLimitGB > 0) {
      try {
        const quota = await getStorageQuota();
        const limitBytes = this.settings.storageLimitGB * 1024 * 1024 * 1024;
        if (quota.usedBytes >= limitBytes) {
          task.status = "paused";
          task.error = `已达到您设置的离线存储上限 (${this.settings.storageLimitGB} GB)，已自动暂停下载以保护设备空间`;
          await saveTask(task);
          this.notify();
          return;
        }
      } catch (err) {
        console.warn("[DownloadManager] storage limit check error:", err);
      }
    }

    const controller = new AbortController();
    this.activeControllers.set(taskId, controller);
    await this.acquireWakeLock();

    try {
      task.status = "parsing";
      task.error = undefined;
      task.speed = 0;
      await saveTask(task);
      this.notify();

      // 1. Parse M3U8 to retrieve segment list
      const parsed = await parseM3U8(task.m3u8Url, controller.signal);
      const { segments, totalDuration } = parsed;
      const total = segments.length;

      task.totalSegments = total;
      task.totalDuration = totalDuration;

      // 2. Query IndexedDB for segments that are ALREADY downloaded (断点续传检测)
      const downloadedIndices = await getDownloadedSegmentIndices(taskId);
      let downloadedCount = downloadedIndices.size;

      task.downloadedCount = downloadedCount;
      task.percent = total > 0 ? Math.min(Math.round((downloadedCount / total) * 98), 98) : 0;
      task.status = "downloading";
      await saveTask(task);
      this.notify();

      // Find all missing segments
      const missingIndices: number[] = [];
      for (let i = 0; i < total; i++) {
        if (!downloadedIndices.has(i)) {
          missingIndices.push(i);
        }
      }

      // 3. Download missing segments concurrently (使用多档位并发线程)
      let lastBytes = 0;
      let lastTime = Date.now();
      let totalBytes = task.downloadedBytes;
      let queuePointer = 0;
      const concurrency = Math.min(Math.max(task.concurrency || this.settings.concurrency || 8, 2), 64);

      const speedInterval = setInterval(() => {
        const now = Date.now();
        const diff = (now - lastTime) / 1000;
        if (diff > 0.5) {
          task.speed = Math.max(0, (totalBytes - lastBytes) / diff);
          lastBytes = totalBytes;
          lastTime = now;
          this.notify();
        }
      }, 500);

      const worker = async () => {
        while (queuePointer < missingIndices.length) {
          if (controller.signal.aborted) {
            throw new Error("任务已暂停");
          }

          const currentPtr = queuePointer++;
          const idx = missingIndices[currentPtr];
          const segUrl = segments[idx];

          let retries = 3;
          let buf: Uint8Array | null = null;

          while (retries > 0) {
            try {
              if (controller.signal.aborted) throw new Error("任务已暂停");
              const res = await smartFetch(segUrl, controller.signal);
              const arrayBuf = await res.arrayBuffer();
              buf = new Uint8Array(arrayBuf);
              break;
            } catch (err: any) {
              if (controller.signal.aborted) throw err;
              retries--;
              if (retries === 0) {
                throw new Error(`切片 [${idx + 1}/${total}] 下载失败: ${err.message}`);
              }
              await new Promise((r) => setTimeout(r, 600));
            }
          }

          if (buf) {
            // Write directly into IndexedDB for persistent storage
            await saveSegment(taskId, idx, buf);
            downloadedCount++;
            totalBytes += buf.byteLength;

            task.downloadedCount = downloadedCount;
            task.downloadedBytes = totalBytes;
            task.percent = Math.min(Math.round((downloadedCount / total) * 98), 98);

            // Throttle database task metadata writes
            if (downloadedCount % 5 === 0 || downloadedCount === total) {
              await saveTask(task);
            }
            this.notify();
          }
        }
      };

      try {
        const workers = Array.from({ length: Math.min(concurrency, missingIndices.length || 1) }, () => worker());
        await Promise.all(workers);
      } finally {
        clearInterval(speedInterval);
      }

      if (controller.signal.aborted) {
        task.status = "paused";
        task.speed = 0;
        await saveTask(task);
        this.notify();
        return;
      }

      // 4. Remux or assemble to MP4 / TS with Low-Memory Chunked Streaming (iOS PWA optimized)
      task.status = "remuxing";
      task.speed = 0;
      task.percent = 95;
      await saveTask(task);
      this.notify();

      let finalExt = task.format === "mp4" ? ".mp4" : ".ts";
      const filename = `${task.vodName} - ${task.episodeName}${finalExt}`;
      const CHUNK_FLUSH_THRESHOLD = 8 * 1024 * 1024; // 8MB per chunk in IndexedDB (prevents iOS OOM & WebKit IPC crashes)

      let totalOutputBytes = 0;
      let chunkCounter = 0;
      const chunkSizes: number[] = [];
      let currentChunkBuffer: Uint8Array[] = [];
      let currentChunkSize = 0;

      const flushBuffer = async (prependBytes?: Uint8Array | null) => {
        if (currentChunkBuffer.length === 0 && !prependBytes) return;

        let totalLen = currentChunkSize;
        if (prependBytes) totalLen += prependBytes.byteLength;

        const combined = new Uint8Array(totalLen);
        let offset = 0;
        if (prependBytes) {
          combined.set(prependBytes, 0);
          offset += prependBytes.byteLength;
        }

        for (let b = 0; b < currentChunkBuffer.length; b++) {
          combined.set(currentChunkBuffer[b], offset);
          offset += currentChunkBuffer[b].byteLength;
        }

        await saveCompletedChunk(taskId, chunkCounter++, combined);
        chunkSizes.push(combined.byteLength);
        totalOutputBytes += combined.byteLength;

        // Reset buffer and allow immediate garbage collection
        currentChunkBuffer = [];
        currentChunkSize = 0;
      };

      if (task.format === "mp4") {
        let initSegment: Uint8Array | null = null;
        let isInitDispatched = false;

        try {
          const transmuxer = new muxjs.mp4.Transmuxer({
            remux: true,
            keepOriginalTimestamps: false,
          });

          transmuxer.on("data", (segment: any) => {
            if (segment.initSegment && !initSegment) {
              initSegment = segment.initSegment;
            }
            if (segment.data && segment.data.byteLength > 0) {
              currentChunkBuffer.push(segment.data);
              currentChunkSize += segment.data.byteLength;
            }
          });

          const BATCH_SIZE = 16;
          for (let batchStart = 0; batchStart < total; batchStart += BATCH_SIZE) {
            if (controller.signal.aborted) throw new Error("任务已暂停");

            const count = Math.min(BATCH_SIZE, total - batchStart);
            const batch = await getSegmentBatch(taskId, batchStart, count);

            for (let j = 0; j < count; j++) {
              const buf = batch[j];
              if (buf) {
                try {
                  transmuxer.push(buf);
                  transmuxer.flush();
                } catch (segErr) {
                  console.warn(`[DownloadManager] 切片 #${batchStart + j} 转封装跳过:`, segErr);
                }
              }
            }

            // Flush chunk if threshold reached and initSegment is ready
            if (currentChunkSize >= CHUNK_FLUSH_THRESHOLD) {
              if (!isInitDispatched && initSegment) {
                const patchedInit = patchMp4InitSegment(initSegment, task.totalDuration);
                await flushBuffer(patchedInit);
                isInitDispatched = true;
              } else if (isInitDispatched) {
                await flushBuffer();
              }
            }

            // Yield to browser event loop (15ms sleep on iOS ensures GC runs and UI stays 60fps responsive)
            await new Promise((r) => setTimeout(r, 15));
            task.percent = Math.min(99, Math.floor(95 + ((batchStart + count) / total) * 4));
            this.notify();
          }

          // Final flush of remaining buffer
          if (initSegment && !isInitDispatched) {
            const patchedInit = patchMp4InitSegment(initSegment, task.totalDuration);
            await flushBuffer(patchedInit);
            isInitDispatched = true;
          } else if (currentChunkSize > 0) {
            await flushBuffer();
          }

          if (!isInitDispatched || chunkCounter === 0) {
            throw new Error("转封装未产生有效 MP4 音视频轨道");
          }

          // Save completed video metadata
          await saveCompletedVideo(taskId, {
            filename,
            mimeType: "video/mp4",
            duration: task.totalDuration,
            size: totalOutputBytes,
            isChunked: true,
            chunkCount: chunkCounter,
            chunkSizes,
          });
          finalExt = ".mp4";
        } catch (remuxErr: any) {
          console.warn("[DownloadManager] MP4 封装降级或遇到异常，执行低内存 TS 兼容打包:", remuxErr);
          // Fallback to low-memory TS chunking
          chunkCounter = 0;
          chunkSizes.length = 0;
          totalOutputBytes = 0;
          currentChunkBuffer = [];
          currentChunkSize = 0;

          const TS_BATCH_SIZE = 16;
          for (let batchStart = 0; batchStart < total; batchStart += TS_BATCH_SIZE) {
            if (controller.signal.aborted) throw new Error("任务已暂停");
            const count = Math.min(TS_BATCH_SIZE, total - batchStart);
            const batch = await getSegmentBatch(taskId, batchStart, count);

            for (let j = 0; j < count; j++) {
              const buf = batch[j];
              if (buf) {
                currentChunkBuffer.push(buf);
                currentChunkSize += buf.byteLength;
              }
            }

            if (currentChunkSize >= CHUNK_FLUSH_THRESHOLD) {
              await flushBuffer();
            }

            await new Promise((r) => setTimeout(r, 10));
          }

          if (currentChunkSize > 0) {
            await flushBuffer();
          }

          task.format = "ts";
          finalExt = ".ts";
          const fallbackFilename = `${task.vodName} - ${task.episodeName}.ts`;

          await saveCompletedVideo(taskId, {
            filename: fallbackFilename,
            mimeType: "video/mp2t",
            duration: task.totalDuration,
            size: totalOutputBytes,
            isChunked: true,
            chunkCount: chunkCounter,
            chunkSizes,
          });
        }
      } else {
        // Pure TS format requested
        const TS_BATCH_SIZE = 16;
        for (let batchStart = 0; batchStart < total; batchStart += TS_BATCH_SIZE) {
          if (controller.signal.aborted) throw new Error("任务已暂停");
          const count = Math.min(TS_BATCH_SIZE, total - batchStart);
          const batch = await getSegmentBatch(taskId, batchStart, count);

          for (let j = 0; j < count; j++) {
            const buf = batch[j];
            if (buf) {
              currentChunkBuffer.push(buf);
              currentChunkSize += buf.byteLength;
            }
          }

          if (currentChunkSize >= CHUNK_FLUSH_THRESHOLD) {
            await flushBuffer();
          }

          await new Promise((r) => setTimeout(r, 10));
        }

        if (currentChunkSize > 0) {
          await flushBuffer();
        }

        finalExt = ".ts";
        await saveCompletedVideo(taskId, {
          filename,
          mimeType: "video/mp2t",
          duration: task.totalDuration,
          size: totalOutputBytes,
          isChunked: true,
          chunkCount: chunkCounter,
          chunkSizes,
        });
      }

      // 5. Clean up intermediate raw chunk segments to save disk space
      await deleteSegmentsForTask(taskId);

      task.status = "completed";
      task.percent = 100;
      task.speed = 0;
      task.completedSize = totalOutputBytes;
      await saveTask(task);
      this.notify();
    } catch (err: any) {
      if (controller.signal.aborted) {
        task.status = "paused";
        task.speed = 0;
      } else {
        task.status = "error";
        task.error = err.message || "下载异常中断";
        task.speed = 0;
      }
      await saveTask(task);
      this.notify();
    } finally {
      this.activeControllers.delete(taskId);
      this.releaseWakeLock();
      this.processQueue();
    }
  }

  /**
   * Automatically process queued download tasks
   */
  public async processQueue(): Promise<void> {
    await this.init();
    const runningCount = Array.from(this.tasks.values()).filter(
      (t) => t.status === "downloading" || t.status === "remuxing" || t.status === "parsing"
    ).length;

    const maxTasks = this.settings.maxConcurrentTasks || 2;
    const availableSlots = maxTasks - runningCount;
    if (availableSlots <= 0) return;

    const queuedTasks = Array.from(this.tasks.values())
      .filter((t) => t.status === "queued" || t.status === "idle")
      .sort((a, b) => a.createdAt - b.createdAt);

    for (let i = 0; i < Math.min(availableSlots, queuedTasks.length); i++) {
      const nextTask = queuedTasks[i];
      this.startTask(nextTask.id).catch(console.error);
    }
  }

  /**
   * Batch create multiple episode download tasks and queue them
   */
  public async createBatchTasks(
    taskList: Array<{
      vodId?: string;
      vodName: string;
      episodeName: string;
      typeName?: string;
      cover?: string;
      m3u8Url: string;
      format?: "mp4" | "ts";
      concurrency?: number;
    }>,
    batchOptions?: {
      concurrency?: number;
      maxConcurrentTasks?: number;
    }
  ): Promise<DownloadTaskRecord[]> {
    await this.init();
    if (batchOptions?.concurrency) {
      this.updateSettings({ concurrency: batchOptions.concurrency });
    }
    if (batchOptions?.maxConcurrentTasks) {
      this.updateSettings({ maxConcurrentTasks: batchOptions.maxConcurrentTasks });
    }

    const created: DownloadTaskRecord[] = [];
    for (const item of taskList) {
      const task = await this.createTask({
        ...item,
        concurrency: item.concurrency || batchOptions?.concurrency || this.settings.concurrency,
      });
      if (task.status === "idle" || task.status === "paused") {
        task.status = "queued";
        await saveTask(task);
      }
      created.push(task);
    }
    this.notify();
    this.processQueue();
    return created;
  }

  /**
   * Pause all active and queued tasks
   */
  public async pauseAll(): Promise<void> {
    for (const [taskId] of this.activeControllers) {
      await this.pauseTask(taskId);
    }
    for (const [, task] of this.tasks) {
      if (task.status === "queued" || task.status === "downloading" || task.status === "parsing") {
        task.status = "paused";
        task.speed = 0;
        await saveTask(task);
      }
    }
    this.notify();
  }

  /**
   * Resume all paused or queued tasks
   */
  public async resumeAll(): Promise<void> {
    for (const [, task] of this.tasks) {
      if (task.status === "paused" || task.status === "error" || task.status === "idle") {
        task.status = "queued";
        await saveTask(task);
      }
    }
    this.notify();
    this.processQueue();
  }

  /**
   * Pause a downloading task without losing progress
   */
  public async pauseTask(taskId: string): Promise<void> {
    const controller = this.activeControllers.get(taskId);
    if (controller) {
      controller.abort();
      this.activeControllers.delete(taskId);
    }
    const task = this.tasks.get(taskId);
    if (task && task.status !== "completed") {
      task.status = "paused";
      task.speed = 0;
      await saveTask(task);
      this.notify();
    }
    this.releaseWakeLock();
    this.processQueue();
  }

  /**
   * Resume an existing task
   */
  public async resumeTask(taskId: string): Promise<void> {
    await this.startTask(taskId);
  }

  /**
   * Cancel and delete a task entirely
   */
  public async deleteTask(taskId: string): Promise<void> {
    const controller = this.activeControllers.get(taskId);
    if (controller) {
      controller.abort();
      this.activeControllers.delete(taskId);
    }
    this.tasks.delete(taskId);
    await dbDeleteTask(taskId);
    this.releaseWakeLock();
    this.notify();
    this.processQueue();
  }

  /**
   * 探测当前激活的 Service Worker 是否真正支持 /offline-media/ 虚拟流路由
   * 避免旧版 SW 缓存或浏览器绕过 SW 时直接打到 Next.js 服务端报 404 ("File wasn't available on site")
   */
  private async canUseSwOfflineMedia(): Promise<boolean> {
    if (typeof navigator === "undefined" || !navigator.serviceWorker) {
      return false;
    }

    let hasController = Boolean(navigator.serviceWorker.controller);
    if (!hasController) {
      try {
        await Promise.race([
          navigator.serviceWorker.ready,
          new Promise((r) => setTimeout(r, 500)),
        ]);
        hasController = Boolean(navigator.serviceWorker.controller);
      } catch {}
    }
    if (!hasController) return false;

    try {
      const res = await fetch("/offline-media/__ping__", { cache: "no-store" });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * 桌面端超大文件原生流式落盘（File System Access API，恒定 8MB 内存峰值，完全不经网络/SW）
   */
  private async streamExportWithFilePicker(
    taskId: string,
    filename: string,
    mime: string,
    chunkCount: number
  ): Promise<"saved" | "aborted" | "unsupported"> {
    if (typeof window === "undefined" || typeof (window as any).showSaveFilePicker !== "function") {
      return "unsupported";
    }

    const isTs = mime === "video/mp2t" || filename.toLowerCase().endsWith(".ts");
    const ext = isTs ? ".ts" : ".mp4";

    let fileHandle: any;
    try {
      fileHandle = await (window as any).showSaveFilePicker({
        suggestedName: filename,
        types: [
          {
            description: isTs ? "MPEG-TS 视频文件" : "MP4 视频文件",
            accept: { [isTs ? "video/mp2t" : "video/mp4"]: [ext] },
          },
        ],
      });
    } catch (err: any) {
      if (err?.name === "AbortError") {
        return "aborted";
      }
      return "unsupported";
    }

    const writable = await fileHandle.createWritable();
    try {
      for (let i = 0; i < chunkCount; i++) {
        const chunk = await getCompletedChunk(taskId, i);
        if (chunk && chunk.byteLength > 0) {
          await writable.write(chunk);
        }
      }
      await writable.close();
      return "saved";
    } catch (writeErr) {
      try {
        await writable.abort();
      } catch {}
      throw writeErr;
    }
  }

  /**
   * 使用本地 Blob 触发一键下载（完全离线，不发 HTTP 请求，彻底杜绝 404 / File wasn't available on site）
   */
  private async triggerBlobDownload(taskId: string, filename: string): Promise<void> {
    const record = await getCompletedVideo(taskId);
    if (!record || !record.blob) {
      throw new Error("本地未找到已完成的视频文件数据");
    }

    const blobUrl = URL.createObjectURL(record.blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);

    setTimeout(() => {
      URL.revokeObjectURL(blobUrl);
    }, 120000);
  }

  /**
   * 兜底触发本地直接下载（用于用户从“导出就绪弹窗”手动选择直接下载文件）
   */
  public async forceDirectDownload(taskId: string): Promise<void> {
    const meta = await getCompletedVideoMeta(taskId);
    if (!meta) {
      throw new Error("本地未找到已完成的视频文件");
    }
    const rawFilename = meta.filename || "video.mp4";
    const filename = rawFilename.replace(/[/\\?%*:|"<>]/g, "_").trim() || "video.mp4";
    const { isIOS } = detectPlatform();

    if (isIOS && (await this.canUseSwOfflineMedia())) {
      const isTs = meta.mimeType === "video/mp2t" || filename.toLowerCase().endsWith(".ts");
      const streamFilename = isTs ? "video.ts" : "video.mp4";
      const downloadUrl = `/offline-media/${encodeURIComponent(taskId)}/${streamFilename}?download=1&filename=${encodeURIComponent(filename)}`;
      const a = document.createElement("a");
      a.href = downloadUrl;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      return;
    }

    await this.triggerBlobDownload(taskId, filename);
  }

  /**
   * Export the completed video to user's device Downloads folder or iOS Photos/Files
   */
  public async exportVideo(
    taskId: string,
    options?: { skipShare?: boolean }
  ): Promise<ExportVideoResult> {
    const meta = await getCompletedVideoMeta(taskId);
    if (!meta) {
      throw new Error("本地未找到已完成的视频文件");
    }

    const rawFilename = meta.filename || "video.mp4";
    const filename = rawFilename.replace(/[/\\?%*:|"<>]/g, "_").trim() || "video.mp4";
    const mime = meta.mimeType || "video/mp4";

    const { isIOS, isAndroid, isMobile } = detectPlatform();

    // 1. 桌面端：完全走本地零网络方案，绝不经由 SW /offline-media/（规避 Chromium <a download> 绕过 SW 导致 404）
    if (!isMobile) {
      const HUGE_FILE_THRESHOLD = 1.2 * 1024 * 1024 * 1024; // > 1.2GB 时优先流式写入磁盘，防止内存压力
      if (
        !options?.skipShare &&
        meta.isChunked &&
        meta.chunkCount &&
        meta.chunkCount > 0 &&
        (meta.size || 0) > HUGE_FILE_THRESHOLD
      ) {
        const res = await this.streamExportWithFilePicker(taskId, filename, mime, meta.chunkCount);
        if (res === "saved") return { status: "exported" };
        if (res === "aborted") return { status: "cancelled" };
      }

      try {
        await this.triggerBlobDownload(taskId, filename);
        return { status: "exported" };
      } catch (blobErr) {
        if (!options?.skipShare && meta.isChunked && meta.chunkCount && meta.chunkCount > 0) {
          const res = await this.streamExportWithFilePicker(taskId, filename, mime, meta.chunkCount);
          if (res === "saved") return { status: "exported" };
          if (res === "aborted") return { status: "cancelled" };
        }
        throw blobErr;
      }
    }

    // 2. Android（含 Android Chrome PWA）：优先本地 Blob 一键直存 Download/ 目录，不经 SW / 网络，彻底规避 DownloadManager 404
    if (isAndroid && !isIOS) {
      try {
        await this.triggerBlobDownload(taskId, filename);
        return { status: "exported" };
      } catch (androidBlobErr) {
        console.warn("[DownloadManager] Android Blob 下载受限，尝试系统分享面板:", androidBlobErr);
      }
    }

    // 3. iOS / iPadOS（含主屏幕 Standalone PWA）及 Android 兜底：
    //    iOS Standalone PWA 中 <a download> 与 SW attachment 下载基本无效，唯一可靠途径是 navigator.share({ files })。
    //    由于异步读取 IndexedDB 容易耗尽 iOS 瞬态点击手势导致 NotAllowedError，遇到手势过期时返回 needs_share_gesture，
    //    由 UI 弹出“点击立即保存到相册/文件”确认按钮，在 0ms 同步点击回调内 100% 成功唤起原生分享面板！
    const MOBILE_SHARE_MAX_BYTES = 1.5 * 1024 * 1024 * 1024; // 1.5 GB（覆盖绝大多数 1080P 单集）
    if (
      !options?.skipShare &&
      (meta.size || 0) <= MOBILE_SHARE_MAX_BYTES &&
      typeof navigator !== "undefined" &&
      typeof (navigator as any).share === "function" &&
      typeof (navigator as any).canShare === "function"
    ) {
      const record = await getCompletedVideo(taskId);
      if (record && record.blob) {
        const file = new File([record.blob], filename, { type: mime });
        let canShareFile = false;
        try {
          canShareFile = Boolean((navigator as any).canShare({ files: [file] }));
        } catch {}

        if (canShareFile) {
          try {
            await (navigator as any).share({
              files: [file],
              title: filename,
            });
            return { status: "exported" };
          } catch (shareErr: any) {
            if (shareErr?.name === "AbortError") {
              return { status: "cancelled" };
            }
            // iOS / Android 读取 IndexedDB 耗时后触发 NotAllowedError（用户手势过期）
            // 返回已准备好的 File，交由 UI 按钮同步唤起 navigator.share
            console.warn("[DownloadManager] 首次 Web Share 手势过期，转由就绪按钮同步唤起:", shareErr);
            return {
              status: "needs_share_gesture",
              payload: {
                files: [file],
                title: filename,
                totalSize: file.size || meta.size || 0,
                fallbackTaskIds: [taskId],
              },
            };
          }
        }
      }
    }

    // 4. 兜底：若 SW 支持 /offline-media/ 则尝试流式附件下载，否则退回 Blob 下载
    if (await this.canUseSwOfflineMedia()) {
      const isTs = meta.mimeType === "video/mp2t" || filename.toLowerCase().endsWith(".ts");
      const streamFilename = isTs ? "video.ts" : "video.mp4";
      const downloadUrl = `/offline-media/${encodeURIComponent(taskId)}/${streamFilename}?download=1&filename=${encodeURIComponent(filename)}`;

      const a = document.createElement("a");
      a.href = downloadUrl;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      return { status: "exported" };
    }

    await this.triggerBlobDownload(taskId, filename);
    return { status: "exported" };
  }

  /**
   * 批量导出同一剧集的多集视频到本地：
   * - 桌面 Chrome/Edge：使用 showDirectoryPicker 一次选择目标文件夹，按 8MB 逐块流式落盘（零弹窗骚扰、恒定 8MB 内存）
   * - iOS / iPadOS PWA：体积在 1.2GB 内时打包多集 File[] 交由原生多文件分享面板一键存入相册/文件
   * - Android / Firefox / Safari：按序逐集触发本地下载（带间隔防丢包）
   */
  public async exportVideosBatch(
    taskIds: string[],
    onProgress?: (info: { current: number; total: number; taskId: string }) => void
  ): Promise<BatchExportResult> {
    if (!taskIds || taskIds.length === 0) {
      return { exported: 0, failed: 0, cancelled: false, method: "sequential" };
    }

    const { isIOS, isMobile } = detectPlatform();

    // 1. 桌面端支持 File System Access API 目录选择时：一次选定目录，整季逐块流式写入磁盘
    if (
      !isMobile &&
      typeof window !== "undefined" &&
      typeof (window as any).showDirectoryPicker === "function"
    ) {
      let dirHandle: any = null;
      let pickerUnsupported = false;

      try {
        dirHandle = await (window as any).showDirectoryPicker({ mode: "readwrite" });
      } catch (err: any) {
        if (err?.name === "AbortError") {
          return { exported: 0, failed: 0, cancelled: true, method: "directory" };
        }
        console.warn("[DownloadManager] showDirectoryPicker 不可用，降级为队列逐集下载:", err);
        pickerUnsupported = true;
      }

      if (dirHandle && !pickerUnsupported) {
        let exported = 0;
        let failed = 0;

        for (let i = 0; i < taskIds.length; i++) {
          const taskId = taskIds[i];
          onProgress?.({ current: i + 1, total: taskIds.length, taskId });

          try {
            const meta = await getCompletedVideoMeta(taskId);
            if (!meta) {
              failed++;
              continue;
            }

            const rawFilename = meta.filename || `video_${i + 1}.mp4`;
            const filename = rawFilename.replace(/[/\\?%*:|"<>]/g, "_").trim() || `video_${i + 1}.mp4`;
            const fileHandle = await dirHandle.getFileHandle(filename, { create: true });
            const writable = await fileHandle.createWritable();

            try {
              if (meta.isChunked && meta.chunkCount && meta.chunkCount > 0) {
                for (let c = 0; c < meta.chunkCount; c++) {
                  const chunk = await getCompletedChunk(taskId, c);
                  if (chunk && chunk.byteLength > 0) {
                    await writable.write(chunk);
                  }
                }
              } else if (meta.blob) {
                await writable.write(meta.blob);
              } else {
                const record = await getCompletedVideo(taskId);
                if (!record?.blob) {
                  throw new Error("未找到本地视频数据");
                }
                await writable.write(record.blob);
              }
              await writable.close();
              exported++;
            } catch (writeErr) {
              try {
                await writable.abort();
              } catch {}
              throw writeErr;
            }
          } catch (itemErr) {
            console.error(`[DownloadManager] 批量导出单集失败 (${taskId}):`, itemErr);
            failed++;
          }
        }

        return { exported, failed, cancelled: false, method: "directory" };
      }
    }

    // 2. iOS / iPadOS（含主屏幕 PWA）：多文件原生系统分享（单次总大小 <= 1.2GB）
    if (
      isIOS &&
      typeof navigator !== "undefined" &&
      typeof (navigator as any).share === "function" &&
      typeof (navigator as any).canShare === "function"
    ) {
      let totalEstimatedBytes = 0;
      for (const taskId of taskIds) {
        const m = await getCompletedVideoMeta(taskId);
        totalEstimatedBytes += m?.size || 0;
      }

      const IOS_BATCH_MAX_BYTES = 1.2 * 1024 * 1024 * 1024;
      if (totalEstimatedBytes > IOS_BATCH_MAX_BYTES) {
        const gb = (totalEstimatedBytes / (1024 * 1024 * 1024)).toFixed(1);
        return {
          exported: 0,
          failed: 0,
          cancelled: true,
          method: "share",
          notice: `当前共 ${taskIds.length} 集（约 ${gb} GB），超过 iOS 单次系统分享内存限制。请点击剧集卡片展开列表，逐集点击右侧导出按钮保存到手机相册/文件。`,
        };
      }

      const files: File[] = [];
      let failed = 0;
      for (let i = 0; i < taskIds.length; i++) {
        const taskId = taskIds[i];
        onProgress?.({ current: i + 1, total: taskIds.length, taskId });
        try {
          const rec = await getCompletedVideo(taskId);
          if (rec && rec.blob) {
            const rawName = rec.filename || `video_${i + 1}.mp4`;
            const safeName = rawName.replace(/[/\\?%*:|"<>]/g, "_").trim() || `video_${i + 1}.mp4`;
            files.push(new File([rec.blob], safeName, { type: rec.mimeType || "video/mp4" }));
          } else {
            failed++;
          }
        } catch {
          failed++;
        }
      }

      if (files.length === 0) {
        return { exported: 0, failed: taskIds.length, cancelled: false, method: "share" };
      }

      let canShareAll = false;
      try {
        canShareAll = Boolean((navigator as any).canShare({ files }));
      } catch {}

      if (canShareAll) {
        return {
          exported: files.length,
          failed,
          cancelled: false,
          method: "share",
          pendingShare: {
            files,
            title: `${files[0].name.replace(/\.\w+$/, "")} 等 ${files.length} 集`,
            totalSize: files.reduce((s, f) => s + f.size, 0),
            fallbackTaskIds: taskIds,
          },
        };
      }
    }

    // 3. 降级方案（Android / Firefox / Safari）：按剧集顺序间隔触发本地下载
    let exported = 0;
    let failed = 0;
    for (let i = 0; i < taskIds.length; i++) {
      const taskId = taskIds[i];
      onProgress?.({ current: i + 1, total: taskIds.length, taskId });
      try {
        await this.exportVideo(taskId, { skipShare: true });
        exported++;
      } catch (err) {
        console.error(`[DownloadManager] 队列导出单集失败 (${taskId}):`, err);
        failed++;
      }
      if (i < taskIds.length - 1) {
        await new Promise((r) => setTimeout(r, 800));
      }
    }

    return { exported, failed, cancelled: false, method: "sequential" };
  }

  /**
   * Retrieve URL for in-app offline video playback.
   * - Mobile PWA (iOS 17.1+ ManagedMediaSource / Android MediaSource) + chunked fMP4:
   *   prefers `mse-offline://<taskId>` direct IndexedDB -> MSE streaming (zero SW dependency, zero OOM, native fMP4 decode on iOS!).
   * - Otherwise falls back to Service Worker virtual stream (/offline-media/...) with 2MB Range capping, or direct Blob URL.
   */
  public async getOfflinePlaybackUrl(taskId: string): Promise<string> {
    const meta = await getCompletedVideoMeta(taskId);
    if (!meta) {
      throw new Error("本地未找到可离线播放的视频");
    }

    const isTs = meta.mimeType === "video/mp2t" || meta.filename.endsWith(".ts");
    const { isMobile, isIOS, isStandalonePwa } = detectPlatform();

    // 1. 移动端 / iOS / PWA 播放分块 fMP4 时，优先使用直连 IndexedDB 的 MSE / ManagedMediaSource 引擎
    //    彻底绕开 iOS PWA 下 AVPlayer 绕过 SW 与 raw fMP4 MEDIA_ERR_DECODE 问题
    if (
      !isTs &&
      meta.isChunked &&
      meta.chunkCount &&
      meta.chunkCount > 0 &&
      (isMobile || isIOS || isStandalonePwa) &&
      isOfflineMseSupported()
    ) {
      return `mse-offline://${encodeURIComponent(taskId)}`;
    }

    // 2. Service Worker 虚拟流媒体路由（已修复 2MB 开放式 Range 限流，不 OOM）
    if (await this.canUseSwOfflineMedia()) {
      const streamFilename = isTs ? "playlist.m3u8" : "video.mp4";
      return `/offline-media/${encodeURIComponent(taskId)}/${streamFilename}`;
    }

    // 3. 桌面端无 SW 时也可优先走 MSE（分块 MP4），避免一次把大文件组装成 Blob
    if (!isTs && meta.isChunked && meta.chunkCount && meta.chunkCount > 0 && isOfflineMseSupported()) {
      return `mse-offline://${encodeURIComponent(taskId)}`;
    }

    // 4. 最终兜底：组装本地 Blob URL
    const record = await getCompletedVideo(taskId);
    if (!record || !record.blob) {
      throw new Error("本地未找到可离线播放的视频数据");
    }
    return URL.createObjectURL(record.blob);
  }

  /**
   * 当当前离线播放源失败时，按优先级提供备用播放源（实现自动无感降级）
   * 降级链路: mse-offline:// -> /offline-media/ (SW 2MB Range) -> blob:
   */
  public async getFallbackOfflinePlaybackUrl(
    taskId: string,
    failedUrl: string
  ): Promise<string | null> {
    const meta = await getCompletedVideoMeta(taskId);
    if (!meta) return null;

    const isTs = meta.mimeType === "video/mp2t" || meta.filename.endsWith(".ts");

    if (failedUrl.startsWith("mse-offline://")) {
      if (await this.canUseSwOfflineMedia()) {
        const streamFilename = isTs ? "playlist.m3u8" : "video.mp4";
        return `/offline-media/${encodeURIComponent(taskId)}/${streamFilename}`;
      }
      const record = await getCompletedVideo(taskId);
      if (record?.blob) {
        return URL.createObjectURL(record.blob);
      }
      return null;
    }

    if (failedUrl.startsWith("/offline-media/")) {
      if (!isTs && meta.isChunked && meta.chunkCount && meta.chunkCount > 0 && isOfflineMseSupported()) {
        return `mse-offline://${encodeURIComponent(taskId)}`;
      }
      const record = await getCompletedVideo(taskId);
      if (record?.blob) {
        return URL.createObjectURL(record.blob);
      }
      return null;
    }

    return null;
  }
}

// Global Singleton
export const downloadManager = new DownloadManager();
