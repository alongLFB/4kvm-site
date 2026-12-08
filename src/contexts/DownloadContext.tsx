"use client";

import React, { createContext, useContext, useEffect, useState, useCallback, useMemo } from "react";
import {
  downloadManager,
  PendingShareExport,
  BatchExportResult,
} from "@/lib/download-manager";
import {
  DownloadTaskRecord,
  StorageQuotaInfo,
  getStorageQuota,
  DownloadSettings,
} from "@/lib/download-store";

interface OfflinePlaybackState {
  taskId: string;
  vodName: string;
  episodeName: string;
  blobUrl: string;
}

interface DownloadContextType {
  tasks: DownloadTaskRecord[];
  activeTasks: DownloadTaskRecord[];
  completedTasks: DownloadTaskRecord[];
  activeCount: number;
  completedCount: number;
  isDrawerOpen: boolean;
  openDrawer: () => void;
  closeDrawer: () => void;
  toggleDrawer: () => void;
  settings: DownloadSettings;
  updateSettings: (newSettings: Partial<DownloadSettings>) => void;
  createAndStartTask: (params: {
    vodId?: string;
    vodName: string;
    episodeName: string;
    typeName?: string;
    cover?: string;
    m3u8Url: string;
    format?: "mp4" | "ts";
    concurrency?: number;
  }) => Promise<DownloadTaskRecord>;
  createBatchTasks: (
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
  ) => Promise<DownloadTaskRecord[]>;
  pauseTask: (taskId: string) => Promise<void>;
  resumeTask: (taskId: string) => Promise<void>;
  pauseAll: () => Promise<void>;
  resumeAll: () => Promise<void>;
  deleteTask: (taskId: string) => Promise<void>;
  exportVideo: (taskId: string) => Promise<void>;
  exportBatchVideos: (
    groupKey: string,
    taskIds: string[]
  ) => Promise<BatchExportResult>;
  isExporting: boolean;
  exportingTaskId: string | null;
  batchExportState: {
    groupKey: string;
    current: number;
    total: number;
    currentTaskId?: string;
  } | null;
  pendingShareExport: PendingShareExport | null;
  confirmPendingShareExport: () => Promise<void>;
  fallbackPendingDirectDownload: () => Promise<void>;
  dismissPendingShareExport: () => void;
  playOfflineVideo: (taskId: string) => Promise<void>;
  currentOfflineVideo: OfflinePlaybackState | null;
  closeOfflinePlayer: () => void;
  storageQuota: StorageQuotaInfo;
  refreshStorageQuota: () => Promise<void>;
}

const DownloadContext = createContext<DownloadContextType | null>(null);

export function DownloadProvider({ children }: { children: React.ReactNode }) {
  const [tasks, setTasks] = useState<DownloadTaskRecord[]>([]);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [currentOfflineVideo, setCurrentOfflineVideo] = useState<OfflinePlaybackState | null>(null);
  const [settings, setSettings] = useState<DownloadSettings>(downloadManager.getSettings());
  const [storageQuota, setStorageQuota] = useState<StorageQuotaInfo>({
    usedBytes: 0,
    quotaBytes: 1024 * 1024 * 1024 * 10,
    usedPercent: 0,
  });

  const updateSettings = useCallback((newSettings: Partial<DownloadSettings>) => {
    downloadManager.updateSettings(newSettings);
    setSettings(downloadManager.getSettings());
  }, []);

  const refreshStorageQuota = useCallback(async () => {
    try {
      const q = await getStorageQuota();
      setStorageQuota(q);
    } catch {}
  }, []);

  useEffect(() => {
    const unsub = downloadManager.subscribe((updatedTasks) => {
      setTasks([...updatedTasks]);
      setSettings(downloadManager.getSettings());
    });
    refreshStorageQuota();
    return () => unsub();
  }, [refreshStorageQuota]);

  const activeTasks = useMemo(() => {
    return tasks.filter((t) => t.status !== "completed");
  }, [tasks]);

  const completedTasks = useMemo(() => {
    return tasks.filter((t) => t.status === "completed");
  }, [tasks]);

  const activeCount = useMemo(() => {
    return activeTasks.filter((t) => t.status === "downloading" || t.status === "remuxing" || t.status === "parsing").length;
  }, [activeTasks]);

  const completedCount = completedTasks.length;

  const pauseActivePagePlayers = useCallback(() => {
    if (typeof window !== "undefined") {
      try {
        const art = (window as any).__4kvm_player__;
        if (art && typeof art.pause === "function") {
          art.pause();
        }
        document.querySelectorAll("video").forEach((v) => {
          if (!v.paused) {
            v.pause();
          }
        });
      } catch (e) {}
    }
  }, []);

  const openDrawer = useCallback(() => {
    pauseActivePagePlayers();
    setIsDrawerOpen(true);
    refreshStorageQuota();
  }, [pauseActivePagePlayers, refreshStorageQuota]);

  const closeDrawer = useCallback(() => setIsDrawerOpen(false), []);
  const toggleDrawer = useCallback(() => {
    setIsDrawerOpen((prev) => {
      if (!prev) pauseActivePagePlayers();
      return !prev;
    });
    refreshStorageQuota();
  }, [pauseActivePagePlayers, refreshStorageQuota]);

  const createAndStartTask = useCallback(
    async (params: {
      vodId?: string;
      vodName: string;
      episodeName: string;
      typeName?: string;
      cover?: string;
      m3u8Url: string;
      format?: "mp4" | "ts";
      concurrency?: number;
    }) => {
      const task = await downloadManager.createTask(params);
      downloadManager.startTask(task.id);
      setIsDrawerOpen(true);
      return task;
    },
    []
  );

  const createBatchTasks = useCallback(
    async (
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
    ) => {
      const created = await downloadManager.createBatchTasks(taskList, batchOptions);
      setIsDrawerOpen(true);
      return created;
    },
    []
  );

  const pauseTask = useCallback(async (taskId: string) => {
    await downloadManager.pauseTask(taskId);
  }, []);

  const resumeTask = useCallback(async (taskId: string) => {
    await downloadManager.resumeTask(taskId);
  }, []);

  const pauseAll = useCallback(async () => {
    await downloadManager.pauseAll();
  }, []);

  const resumeAll = useCallback(async () => {
    await downloadManager.resumeAll();
  }, []);

  const deleteTask = useCallback(
    async (taskId: string) => {
      await downloadManager.deleteTask(taskId);
      refreshStorageQuota();
    },
    [refreshStorageQuota]
  );

  const [isExporting, setIsExporting] = useState(false);
  const [exportingTaskId, setExportingTaskId] = useState<string | null>(null);
  const [batchExportState, setBatchExportState] = useState<{
    groupKey: string;
    current: number;
    total: number;
    currentTaskId?: string;
  } | null>(null);
  const [pendingShareExport, setPendingShareExport] = useState<PendingShareExport | null>(null);

  const exportVideo = useCallback(async (taskId: string) => {
    setIsExporting(true);
    setExportingTaskId(taskId);
    try {
      const res = await downloadManager.exportVideo(taskId);
      if (res.status === "needs_share_gesture") {
        setPendingShareExport(res.payload);
      }
    } catch (err: any) {
      console.error("[DownloadContext] 导出视频失败:", err);
      alert(err?.message || "导出视频异常，请稍后重试");
    } finally {
      setIsExporting(false);
      setExportingTaskId(null);
    }
  }, []);

  const exportBatchVideos = useCallback(
    async (groupKey: string, taskIds: string[]): Promise<BatchExportResult> => {
      if (taskIds.length === 0) {
        return { exported: 0, failed: 0, cancelled: false, method: "sequential" };
      }

      setIsExporting(true);
      setBatchExportState({ groupKey, current: 0, total: taskIds.length });
      try {
        const result = await downloadManager.exportVideosBatch(taskIds, (progress) => {
          setExportingTaskId(progress.taskId);
          setBatchExportState({
            groupKey,
            current: progress.current,
            total: progress.total,
            currentTaskId: progress.taskId,
          });
        });

        if (result.pendingShare) {
          setPendingShareExport(result.pendingShare);
        } else if (result.notice) {
          alert(result.notice);
        } else if (!result.cancelled && result.failed > 0) {
          alert(`批量导出完成：成功 ${result.exported} 集，失败 ${result.failed} 集`);
        }
        return result;
      } catch (err: any) {
        console.error("[DownloadContext] 批量导出失败:", err);
        alert(err?.message || "批量导出异常，请稍后重试");
        return { exported: 0, failed: taskIds.length, cancelled: false, method: "sequential" };
      } finally {
        setIsExporting(false);
        setExportingTaskId(null);
        setBatchExportState(null);
      }
    },
    []
  );

  // 关键：在用户点击按钮的同步回调内立即调用 navigator.share，0ms 异步延迟，100% 满足 iOS PWA 瞬态手势要求
  const confirmPendingShareExport = useCallback(async () => {
    if (!pendingShareExport) return;
    const payload = pendingShareExport;
    try {
      if (typeof navigator !== "undefined" && typeof (navigator as any).share === "function") {
        await (navigator as any).share({
          files: payload.files,
          title: payload.title,
        });
        setPendingShareExport(null);
        return;
      }
      throw new Error("当前浏览器不支持系统分享");
    } catch (err: any) {
      if (err?.name === "AbortError") {
        // 用户在系统分享面板点了取消，保留弹窗或关闭均可，这里关闭以免打扰
        setPendingShareExport(null);
        return;
      }
      console.error("[DownloadContext] 系统分享保存失败:", err);
      alert("系统分享调起失败，可点击下方【直接下载文件】尝试保存。");
    }
  }, [pendingShareExport]);

  const fallbackPendingDirectDownload = useCallback(async () => {
    if (!pendingShareExport) return;
    const taskIds = pendingShareExport.fallbackTaskIds;
    setPendingShareExport(null);
    for (let i = 0; i < taskIds.length; i++) {
      try {
        await downloadManager.forceDirectDownload(taskIds[i]);
      } catch (err: any) {
        alert(err?.message || "直接下载失败");
      }
      if (i < taskIds.length - 1) {
        await new Promise((r) => setTimeout(r, 800));
      }
    }
  }, [pendingShareExport]);

  const dismissPendingShareExport = useCallback(() => {
    setPendingShareExport(null);
  }, []);

  const playOfflineVideo = useCallback(
    async (taskId: string) => {
      pauseActivePagePlayers();
      const task = tasks.find((t) => t.id === taskId);
      if (!task) return;
      try {
        const blobUrl = await downloadManager.getOfflinePlaybackUrl(taskId);
        setCurrentOfflineVideo({
          taskId,
          vodName: task.vodName,
          episodeName: task.episodeName,
          blobUrl,
        });
      } catch (err: any) {
        console.error("[DownloadContext] 离线播放失败:", err);
        alert(err?.message || "离线播放失败，未找到该视频本地缓存");
      }
    },
    [pauseActivePagePlayers, tasks]
  );

  const closeOfflinePlayer = useCallback(() => {
    if (currentOfflineVideo?.blobUrl && currentOfflineVideo.blobUrl.startsWith("blob:")) {
      URL.revokeObjectURL(currentOfflineVideo.blobUrl);
    }
    setCurrentOfflineVideo(null);
  }, [currentOfflineVideo]);

  const value = {
    tasks,
    activeTasks,
    completedTasks,
    activeCount,
    completedCount,
    isDrawerOpen,
    openDrawer,
    closeDrawer,
    toggleDrawer,
    settings,
    updateSettings,
    createAndStartTask,
    createBatchTasks,
    pauseTask,
    resumeTask,
    pauseAll,
    resumeAll,
    deleteTask,
    exportVideo,
    exportBatchVideos,
    isExporting,
    exportingTaskId,
    batchExportState,
    pendingShareExport,
    confirmPendingShareExport,
    fallbackPendingDirectDownload,
    dismissPendingShareExport,
    playOfflineVideo,
    currentOfflineVideo,
    closeOfflinePlayer,
    storageQuota,
    refreshStorageQuota,
  };

  return <DownloadContext.Provider value={value}>{children}</DownloadContext.Provider>;
}

export function useDownloadManager() {
  const ctx = useContext(DownloadContext);
  if (!ctx) {
    throw new Error("useDownloadManager must be used within a DownloadProvider");
  }
  return ctx;
}
