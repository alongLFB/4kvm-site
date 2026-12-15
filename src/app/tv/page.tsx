"use client";

import React, { useEffect, useRef, useState, useCallback } from "react";
import Link from "next/link";
import Hls from "hls.js";
import {
  Tv,
  Play,
  Pause,
  Volume2,
  VolumeX,
  Maximize,
  Minimize,
  RefreshCw,
  Wifi,
  WifiOff,
  RotateCcw,
  RotateCw,
  Home,
  Smartphone,
  StopCircle,
} from "lucide-react";
import type { TvMediaPayload, TvSessionSnapshot } from "@/lib/tv-cast-store";

const TV_CODE_STORAGE_KEY = "4kvm_tv_receiver_code_v1";

function formatTime(sec: number): string {
  if (!sec || !isFinite(sec) || sec < 0) return "00:00";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export default function TvReceiverPage() {
  const [code, setCode] = useState<string>("");
  const [sseConnected, setSseConnected] = useState(false);
  const [controllerCount, setControllerCount] = useState(0);
  const [media, setMedia] = useState<TvMediaPayload | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(0.85);
  const [muted, setMuted] = useState(false);
  const [needsAudioUnlock, setNeedsAudioUnlock] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showHud, setShowHud] = useState(true);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [siteHost, setSiteHost] = useState("4kvm.alonglfb.com");

  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const codeRef = useRef<string>("");
  const hudTimerRef = useRef<NodeJS.Timeout | null>(null);
  const toastTimerRef = useRef<NodeJS.Timeout | null>(null);
  const lastStatusSentRef = useRef<number>(0);

  codeRef.current = code;

  const flashToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToastMsg(null), 2600);
  }, []);

  const revealHud = useCallback(() => {
    setShowHud(true);
    if (hudTimerRef.current) clearTimeout(hudTimerRef.current);
    hudTimerRef.current = setTimeout(() => {
      setShowHud(false);
    }, 4500);
  }, []);

  const reportStatus = useCallback(
    async (force = false, action: "status" | "ended" = "status") => {
      const activeCode = codeRef.current;
      const vid = videoRef.current;
      if (!activeCode || !vid) return;

      const now = Date.now();
      if (!force && now - lastStatusSentRef.current < 1400) return;
      lastStatusSentRef.current = now;

      try {
        await fetch(`/api/tv-cast/${encodeURIComponent(activeCode)}/command`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            action === "ended"
              ? { action: "ended" }
              : {
                  action: "status",
                  status: {
                    currentTime: vid.currentTime || 0,
                    duration: isFinite(vid.duration) ? vid.duration : 0,
                    isPlaying: !vid.paused && !vid.ended,
                    volume: vid.volume,
                    muted: vid.muted,
                  },
                }
          ),
        });
      } catch {}
    },
    []
  );

  // 申请或复用 4 位投屏码
  const initSession = useCallback(async (forceNew = false) => {
    let preferred: string | undefined;
    if (!forceNew && typeof window !== "undefined") {
      try {
        preferred = sessionStorage.getItem(TV_CODE_STORAGE_KEY) || undefined;
      } catch {}
    }

    try {
      const res = await fetch("/api/tv-cast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(preferred ? { code: preferred } : {}),
      });
      const json = await res.json();
      if (json?.code === 200 && json?.data?.code) {
        const session: TvSessionSnapshot = json.data;
        setCode(session.code);
        setControllerCount(session.controllerCount || 0);
        if (session.media) {
          setMedia(session.media);
        }
        try {
          sessionStorage.setItem(TV_CODE_STORAGE_KEY, session.code);
        } catch {}
        if (forceNew) {
          setMedia(null);
          flashToast(`已更换新投屏码：${session.code}`);
        }
      }
    } catch (err) {
      console.error("[TV Receiver] 创建投屏码失败:", err);
    }
  }, [flashToast]);

  useEffect(() => {
    if (typeof window !== "undefined") {
      setSiteHost(window.location.host);
    }
    void initSession(false);
  }, [initSession]);

  // 安全尝试起播（若电视浏览器拦截带声音自动播放，自动静音起播并提示一键开声）
  const tryAutoPlay = useCallback(async () => {
    const vid = videoRef.current;
    if (!vid) return;
    try {
      vid.muted = false;
      setMuted(false);
      await vid.play();
      setNeedsAudioUnlock(false);
      setIsPlaying(true);
    } catch {
      try {
        vid.muted = true;
        setMuted(true);
        await vid.play();
        setNeedsAudioUnlock(true);
        setIsPlaying(true);
      } catch {
        setNeedsAudioUnlock(true);
        setIsPlaying(false);
      }
    }
  }, []);

  // 加载/切换视频流
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid) return;

    if (hlsRef.current) {
      try {
        hlsRef.current.destroy();
      } catch {}
      hlsRef.current = null;
    }

    if (!media || !media.url) {
      vid.pause();
      vid.removeAttribute("src");
      vid.load();
      setIsPlaying(false);
      setCurrentTime(0);
      setDuration(0);
      setNeedsAudioUnlock(false);
      return;
    }

    const rawUrl = media.url;
    const isM3U8 = rawUrl.includes(".m3u8") || !rawUrl.includes(".");
    const cleanUrl = isM3U8 ? `/api/clean-m3u8?url=${encodeURIComponent(rawUrl)}` : rawUrl;
    const startAt = Math.max(0, media.currentTime || 0);
    const shouldPlay = media.isPlaying !== false;

    const seekAndStart = () => {
      if (startAt > 1) {
        try {
          vid.currentTime = startAt;
        } catch {}
      }
      if (shouldPlay) {
        void tryAutoPlay();
      }
    };

    if (isM3U8 && Hls.isSupported()) {
      const hls = new Hls({
        maxBufferLength: 60,
        maxMaxBufferLength: 120,
        startFragPrefetch: true,
      });
      hlsRef.current = hls;
      hls.loadSource(cleanUrl);
      hls.attachMedia(vid);

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        seekAndStart();
      });

      hls.on(Hls.Events.ERROR, (_ev, data) => {
        if (data.fatal) {
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR && hls.url === cleanUrl && cleanUrl !== rawUrl) {
            hls.loadSource(rawUrl);
            hls.startLoad();
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
          }
        }
      });
    } else {
      vid.src = cleanUrl;
      const onLoaded = () => seekAndStart();
      const onErr = () => {
        if (vid.src.includes("/api/clean-m3u8")) {
          vid.src = rawUrl;
          vid.load();
        }
      };
      vid.addEventListener("loadedmetadata", onLoaded, { once: true });
      vid.addEventListener("error", onErr, { once: true });
      return () => {
        vid.removeEventListener("loadedmetadata", onLoaded);
        vid.removeEventListener("error", onErr);
      };
    }

    revealHud();

    return () => {
      if (hlsRef.current) {
        try {
          hlsRef.current.destroy();
        } catch {}
        hlsRef.current = null;
      }
    };
  }, [media?.url, media?.vodId, media?.episodeName, tryAutoPlay, revealHud]);

  // 建立 SSE 长连接监听遥控指令
  useEffect(() => {
    if (!code) return;

    let es: EventSource | null = null;
    let reconnectTimer: NodeJS.Timeout | null = null;
    let disposed = false;

    const connect = () => {
      if (disposed) return;
      es = new EventSource(`/api/tv-cast/${encodeURIComponent(code)}/events?role=tv`);

      es.onopen = () => {
        setSseConnected(true);
      };

      es.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "not_found") {
            es?.close();
            void initSession(true);
            return;
          }

          if (msg.type === "state" && msg.session) {
            setControllerCount(msg.session.controllerCount || 0);
            if (msg.session.media) {
              setMedia(msg.session.media);
            }
            return;
          }

          if (msg.type === "presence") {
            const nextCount = msg.controllerCount || 0;
            setControllerCount((prev) => {
              if (nextCount > prev) flashToast("📱 遥控设备已连接");
              return nextCount;
            });
            return;
          }

          if (msg.type === "command" && msg.command) {
            const cmd = msg.command;
            const vid = videoRef.current;
            revealHud();

            switch (cmd.action) {
              case "load":
                setMedia(cmd.media);
                flashToast(`🎬 即将播放：${cmd.media.vodName} ${cmd.media.episodeName}`);
                break;
              case "play":
                if (vid) {
                  if (typeof cmd.currentTime === "number") {
                    vid.currentTime = Math.max(0, cmd.currentTime);
                  }
                  void tryAutoPlay();
                  flashToast("▶ 继续播放");
                }
                break;
              case "pause":
                if (vid) {
                  if (typeof cmd.currentTime === "number") {
                    vid.currentTime = Math.max(0, cmd.currentTime);
                  }
                  vid.pause();
                  setIsPlaying(false);
                  flashToast("⏸ 已暂停");
                }
                break;
              case "seek":
                if (vid && typeof cmd.currentTime === "number") {
                  vid.currentTime = Math.max(0, cmd.currentTime);
                  setCurrentTime(vid.currentTime);
                  flashToast(`⏩ 跳转至 ${formatTime(cmd.currentTime)}`);
                }
                break;
              case "volume":
                if (vid && typeof cmd.volume === "number") {
                  const v = Math.max(0, Math.min(1, cmd.volume));
                  vid.volume = v;
                  vid.muted = v === 0;
                  setVolume(v);
                  setMuted(v === 0);
                  setNeedsAudioUnlock(false);
                  flashToast(`🔊 音量 ${Math.round(v * 100)}%`);
                }
                break;
              case "mute":
                if (vid) {
                  vid.muted = Boolean(cmd.muted);
                  setMuted(vid.muted);
                  if (!vid.muted) setNeedsAudioUnlock(false);
                  flashToast(vid.muted ? "🔇 已静音" : "🔊 已取消静音");
                }
                break;
              case "stop":
                setMedia(null);
                flashToast("⏹ 已结束投屏");
                break;
            }
          }
        } catch {}
      };

      es.onerror = () => {
        setSseConnected(false);
        es?.close();
        if (!disposed) {
          reconnectTimer = setTimeout(connect, 2500);
        }
      };
    };

    connect();

    return () => {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      es?.close();
    };
  }, [code, initSession, flashToast, revealHud, tryAutoPlay]);

  // 监听全屏状态变化
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) {
      containerRef.current?.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  }, []);

  const unlockAudio = useCallback(() => {
    const vid = videoRef.current;
    if (!vid) return;
    vid.muted = false;
    setMuted(false);
    setNeedsAudioUnlock(false);
    vid.play().catch(() => {});
    flashToast("🔊 声音已开启");
    void reportStatus(true);
  }, [flashToast, reportStatus]);

  // 电视遥控器方向键 / 键盘快捷键支持
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const vid = videoRef.current;
      if (!media || !vid) return;
      revealHud();

      if (e.key === " " || e.key === "Enter" || e.key === "MediaPlayPause") {
        e.preventDefault();
        if (needsAudioUnlock) {
          unlockAudio();
          return;
        }
        if (vid.paused) {
          vid.play().catch(() => {});
        } else {
          vid.pause();
        }
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        vid.currentTime = Math.min(vid.duration || Infinity, (vid.currentTime || 0) + 15);
        flashToast(`⏩ +15秒 (${formatTime(vid.currentTime)})`);
        void reportStatus(true);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        vid.currentTime = Math.max(0, (vid.currentTime || 0) - 15);
        flashToast(`⏪ -15秒 (${formatTime(vid.currentTime)})`);
        void reportStatus(true);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const next = Math.min(1, (vid.volume || 0) + 0.1);
        vid.volume = next;
        vid.muted = false;
        setVolume(next);
        setMuted(false);
        flashToast(`🔊 音量 ${Math.round(next * 100)}%`);
        void reportStatus(true);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        const next = Math.max(0, (vid.volume || 0) - 0.1);
        vid.volume = next;
        setVolume(next);
        flashToast(`🔉 音量 ${Math.round(next * 100)}%`);
        void reportStatus(true);
      } else if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        toggleFullscreen();
      } else if (e.key === "Escape" && !document.fullscreenElement) {
        setMedia(null);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [media, needsAudioUnlock, unlockAudio, revealHud, flashToast, reportStatus, toggleFullscreen]);

  const progressPercent = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;

  return (
    <div
      ref={containerRef}
      onMouseMove={revealHud}
      onClick={() => {
        if (needsAudioUnlock) unlockAudio();
        else revealHud();
      }}
      className="fixed inset-0 z-[200] bg-[#04060c] text-white flex flex-col overflow-hidden select-none"
    >
      {/* 顶部全局状态浮提示 */}
      {toastMsg && (
        <div className="fixed top-6 left-1/2 -translate-x-1/2 z-[230] px-5 py-2.5 rounded-2xl bg-black/80 backdrop-blur-xl border border-cyan-500/35 text-sm sm:text-base font-bold text-cyan-200 shadow-[0_10px_40px_rgba(0,0,0,0.7)] pointer-events-none animate-in fade-in zoom-in-95 duration-200">
          {toastMsg}
        </div>
      )}

      {/* 状态 A：正在全屏播放投屏影片 */}
      {media ? (
        <div className="relative w-full h-full bg-black flex items-center justify-center">
          <video
            ref={videoRef}
            poster={media.poster}
            playsInline
            className="w-full h-full object-contain bg-black"
            onPlay={() => {
              setIsPlaying(true);
              void reportStatus(true);
            }}
            onPause={() => {
              setIsPlaying(false);
              void reportStatus(true);
            }}
            onTimeUpdate={(e) => {
              const v = e.currentTarget;
              setCurrentTime(v.currentTime || 0);
              if (isFinite(v.duration)) setDuration(v.duration);
              void reportStatus(false);
            }}
            onSeeked={() => void reportStatus(true)}
            onVolumeChange={(e) => {
              setVolume(e.currentTarget.volume);
              setMuted(e.currentTarget.muted);
              void reportStatus(true);
            }}
            onEnded={() => {
              setIsPlaying(false);
              void reportStatus(true, "ended");
            }}
          />

          {/* 电视浏览器自动播放静音提示按钮 */}
          {needsAudioUnlock && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                unlockAudio();
              }}
              className="absolute inset-0 z-20 flex items-center justify-center bg-black/35 cursor-pointer"
            >
              <div className="px-7 py-4 rounded-3xl bg-cyan-500 text-dark-950 font-black text-lg sm:text-xl flex items-center gap-3 shadow-[0_0_50px_rgba(6,182,212,0.65)] animate-pulse">
                <Volume2 className="w-7 h-7" />
                <span>按遥控器确认键 / 点击屏幕开启声音</span>
              </div>
            </button>
          )}

          {/* 顶栏 HUD */}
          <div
            className={`absolute top-0 inset-x-0 z-10 p-5 sm:p-8 bg-gradient-to-b from-black/85 via-black/40 to-transparent flex items-center justify-between gap-4 transition-opacity duration-300 ${
              showHud ? "opacity-100" : "opacity-0 pointer-events-none"
            }`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="min-w-0">
              <div className="flex items-center gap-3 flex-wrap">
                <h1 className="font-display text-xl sm:text-3xl font-black text-white truncate">
                  {media.vodName}
                </h1>
                <span className="px-3 py-1 rounded-full bg-cyan-500/20 border border-cyan-400/40 text-cyan-300 text-xs sm:text-sm font-bold">
                  {media.episodeName}
                </span>
              </div>
              {media.sourceName && (
                <p className="text-xs sm:text-sm text-gray-300 mt-1">{media.sourceName}</p>
              )}
            </div>

            <div className="flex items-center gap-3 shrink-0">
              <div className="px-3.5 py-1.5 rounded-xl bg-white/10 backdrop-blur-md border border-white/15 text-xs sm:text-sm font-mono flex items-center gap-2">
                <Tv className="w-4 h-4 text-cyan-400" />
                <span className="text-gray-300">投屏码</span>
                <strong className="text-cyan-300 tracking-widest">{code}</strong>
              </div>
              <button
                type="button"
                onClick={() => setMedia(null)}
                className="px-3.5 py-1.5 rounded-xl bg-rose-500/20 hover:bg-rose-500/35 border border-rose-500/35 text-rose-200 text-xs sm:text-sm font-bold flex items-center gap-1.5 cursor-pointer transition"
              >
                <StopCircle className="w-4 h-4" />
                <span>退出播放</span>
              </button>
            </div>
          </div>

          {/* 底部控制栏 HUD */}
          <div
            className={`absolute bottom-0 inset-x-0 z-10 p-5 sm:p-8 bg-gradient-to-t from-black/90 via-black/50 to-transparent space-y-3 transition-opacity duration-300 ${
              showHud ? "opacity-100" : "opacity-0 pointer-events-none"
            }`}
            onClick={(e) => e.stopPropagation()}
          >
            {/* 进度条 */}
            <div
              className="w-full h-2.5 bg-white/20 rounded-full overflow-hidden cursor-pointer"
              onClick={(e) => {
                const vid = videoRef.current;
                if (!vid || !duration) return;
                const rect = e.currentTarget.getBoundingClientRect();
                const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                vid.currentTime = pct * duration;
                setCurrentTime(vid.currentTime);
                void reportStatus(true);
              }}
            >
              <div
                className="h-full bg-gradient-to-r from-cyan-400 to-teal-300 rounded-full transition-all duration-200"
                style={{ width: `${progressPercent}%` }}
              />
            </div>

            <div className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-2.5 sm:gap-4">
                <button
                  type="button"
                  onClick={() => {
                    const vid = videoRef.current;
                    if (!vid) return;
                    if (vid.paused) vid.play().catch(() => {});
                    else vid.pause();
                  }}
                  className="p-2.5 rounded-xl bg-white/15 hover:bg-white/25 text-white cursor-pointer transition"
                  title={isPlaying ? "暂停" : "播放"}
                >
                  {isPlaying ? <Pause className="w-5 h-5 fill-current" /> : <Play className="w-5 h-5 fill-current" />}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const vid = videoRef.current;
                    if (!vid) return;
                    vid.currentTime = Math.max(0, (vid.currentTime || 0) - 15);
                    void reportStatus(true);
                  }}
                  className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-gray-200 cursor-pointer transition"
                  title="后退 15 秒"
                >
                  <RotateCcw className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const vid = videoRef.current;
                    if (!vid) return;
                    vid.currentTime = Math.min(vid.duration || Infinity, (vid.currentTime || 0) + 15);
                    void reportStatus(true);
                  }}
                  className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-gray-200 cursor-pointer transition"
                  title="快进 15 秒"
                >
                  <RotateCw className="w-4 h-4" />
                </button>
                <span className="text-xs sm:text-sm font-mono text-gray-200">
                  {formatTime(currentTime)} <span className="text-gray-500">/</span> {formatTime(duration)}
                </span>
              </div>

              <div className="flex items-center gap-2.5 sm:gap-3">
                <button
                  type="button"
                  onClick={() => {
                    const vid = videoRef.current;
                    if (!vid) return;
                    vid.muted = !vid.muted;
                    setMuted(vid.muted);
                    if (!vid.muted) setNeedsAudioUnlock(false);
                    void reportStatus(true);
                  }}
                  className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-gray-200 cursor-pointer transition"
                  title={muted ? "取消静音" : "静音"}
                >
                  {muted || volume === 0 ? <VolumeX className="w-5 h-5" /> : <Volume2 className="w-5 h-5" />}
                </button>
                <button
                  type="button"
                  onClick={toggleFullscreen}
                  className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-gray-200 cursor-pointer transition"
                  title={isFullscreen ? "退出全屏" : "全屏"}
                >
                  {isFullscreen ? <Minimize className="w-5 h-5" /> : <Maximize className="w-5 h-5" />}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : (
        /* 状态 B：客厅电视大屏待机配对画面 */
        <div className="relative flex-1 flex flex-col items-center justify-center p-6 sm:p-10">
          {/* 背景柔和流光 */}
          <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[680px] h-[420px] bg-gradient-to-tr from-cyan-500/20 via-blue-600/15 to-teal-400/15 blur-[130px] pointer-events-none" />

          {/* 顶部工具条 */}
          <div className="absolute top-5 inset-x-6 sm:inset-x-10 flex items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-2xl bg-gradient-to-tr from-cyan-400 to-blue-600 text-dark-950 font-black flex items-center justify-center shadow-[0_0_25px_rgba(6,182,212,0.4)]">
                4K
              </div>
              <div>
                <div className="font-display text-lg font-black tracking-tight text-white">
                  4KVM TV 投屏接收端
                </div>
                <div className="text-xs text-gray-400">
                  支持手机 / 平板 / 电脑跨屏无线投屏与实时遥控
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={toggleFullscreen}
                className="px-3.5 py-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/10 text-xs sm:text-sm font-semibold text-gray-200 flex items-center gap-1.5 cursor-pointer transition"
              >
                {isFullscreen ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
                <span>{isFullscreen ? "退出全屏" : "全屏显示"}</span>
              </button>
              <Link
                href="/"
                className="px-3.5 py-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/10 text-xs sm:text-sm font-semibold text-gray-200 flex items-center gap-1.5 transition"
              >
                <Home className="w-4 h-4" />
                <span>返回片库</span>
              </Link>
            </div>
          </div>

          {/* 核心大号投屏码卡片 */}
          <div className="relative z-10 w-full max-w-2xl rounded-3xl bg-[#0b101d]/85 backdrop-blur-2xl border border-white/10 p-8 sm:p-12 shadow-[0_30px_100px_rgba(0,0,0,0.85)] text-center space-y-7">
            <div className="inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-white/[0.05] border border-white/10 text-xs sm:text-sm font-semibold">
              {sseConnected ? (
                <>
                  <Wifi className="w-4 h-4 text-emerald-400" />
                  <span className="text-emerald-300">
                    {controllerCount > 0
                      ? `已连接 ${controllerCount} 台遥控设备 · 等待推送影片`
                      : "接收端已在线 · 等待手机/电脑输入投屏码"}
                  </span>
                </>
              ) : (
                <>
                  <WifiOff className="w-4 h-4 text-amber-400 animate-pulse" />
                  <span className="text-amber-300">正在建立投屏通道...</span>
                </>
              )}
            </div>

            <div className="space-y-3">
              <p className="text-sm sm:text-base text-gray-400 font-medium">
                电视专属 4 位投屏码
              </p>
              <div className="flex items-center justify-center gap-3 sm:gap-5">
                {(code || "----").split("").map((digit, idx) => (
                  <div
                    key={idx}
                    className="w-16 h-20 sm:w-24 sm:h-28 rounded-2xl bg-gradient-to-b from-white/[0.08] to-white/[0.02] border border-cyan-400/35 flex items-center justify-center font-mono text-4xl sm:text-6xl font-black text-cyan-300 shadow-[0_0_35px_rgba(34,211,238,0.18)]"
                  >
                    {digit}
                  </div>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-left pt-2">
              <div className="p-4 rounded-2xl bg-white/[0.04] border border-white/[0.07] space-y-1">
                <div className="text-xs font-bold text-cyan-400 flex items-center gap-1.5">
                  <Smartphone className="w-4 h-4" />
                  <span>第 1 步：打开任意影片</span>
                </div>
                <p className="text-xs sm:text-sm text-gray-300 leading-relaxed">
                  在手机或电脑访问 <span className="text-white font-mono">{siteHost}</span>，进入任意播放页点击「投屏」。
                </p>
              </div>
              <div className="p-4 rounded-2xl bg-white/[0.04] border border-white/[0.07] space-y-1">
                <div className="text-xs font-bold text-emerald-400 flex items-center gap-1.5">
                  <Tv className="w-4 h-4" />
                  <span>第 2 步：输入上方投屏码</span>
                </div>
                <p className="text-xs sm:text-sm text-gray-300 leading-relaxed">
                  选择「电视码投屏」输入 <strong className="text-cyan-300 font-mono">{code || "----"}</strong>，电视立即高清起播，手机变身遥控器。
                </p>
              </div>
            </div>

            <div className="pt-1 flex items-center justify-center">
              <button
                type="button"
                onClick={() => void initSession(true)}
                className="px-4 py-2 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 text-xs font-semibold text-gray-300 hover:text-white flex items-center gap-1.5 cursor-pointer transition"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>更换新投屏码</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
