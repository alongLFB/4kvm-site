"use client";

import React, { useState, useEffect } from "react";
import {
  X,
  Cast,
  Tv,
  Airplay,
  Smartphone,
  Play,
  Pause,
  Volume2,
  VolumeX,
  RotateCcw,
  RotateCw,
  SkipBack,
  SkipForward,
  Power,
  Loader2,
  Copy,
  Check,
  ExternalLink,
  Wifi,
  AlertCircle,
} from "lucide-react";
import {
  castManager,
  detectCastCapabilities,
  ensureGoogleCastSdk,
  getSavedTvCode,
  CastMediaItem,
  ActiveCastState,
} from "@/lib/cast-manager";

function formatTime(sec: number): string {
  if (!sec || !isFinite(sec) || sec < 0) return "00:00";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

interface CastModalProps {
  isOpen: boolean;
  onClose: () => void;
  media: CastMediaItem;
  getVideoElement: () => HTMLVideoElement | null;
  getArtInstance?: () => any;
  onCastStarted?: () => void;
}

export function CastModal({
  isOpen,
  onClose,
  media,
  getVideoElement,
  getArtInstance,
  onCastStarted,
}: CastModalProps) {
  const [tvCodeInput, setTvCodeInput] = useState("");
  const [busyAction, setBusyAction] = useState<"chromecast" | "tv-code" | "remote" | null>(null);
  const [feedback, setFeedback] = useState<{ type: "success" | "error" | "info"; text: string } | null>(null);
  const [copiedTvUrl, setCopiedTvUrl] = useState(false);
  const [castState, setCastState] = useState<ActiveCastState | null>(castManager.getState());
  const [tvReceiverUrl, setTvReceiverUrl] = useState("https://4kvm.alonglfb.com/tv");

  useEffect(() => {
    const unsub = castManager.subscribe(setCastState);
    return unsub;
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    setFeedback(null);
    const saved = getSavedTvCode();
    if (saved) setTvCodeInput(saved);
    if (typeof window !== "undefined") {
      setTvReceiverUrl(`${window.location.origin}/tv`);
    }
    // 提前在后台预热 Google Cast SDK（仅 Chromium）
    const caps = detectCastCapabilities(getVideoElement());
    if (caps.isChromium) {
      void ensureGoogleCastSdk(5000);
    }
  }, [isOpen, getVideoElement]);

  useEffect(() => {
    if (!isOpen) return;
    const orig = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = orig;
      window.removeEventListener("keydown", onKey);
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const videoEl = getVideoElement();
  const caps = detectCastCapabilities(videoEl);

  const handleChromecast = async () => {
    setBusyAction("chromecast");
    setFeedback(null);
    const curTime = videoEl?.currentTime || media.currentTime || 0;
    const res = await castManager.castToChromecast({ ...media, currentTime: curTime });
    setBusyAction(null);
    if (res.ok) {
      setFeedback({ type: "success", text: res.message });
      onCastStarted?.();
      setTimeout(() => onClose(), 800);
    } else {
      setFeedback({ type: "error", text: res.message });
    }
  };

  const handleAirPlay = () => {
    setFeedback(null);
    const res = castManager.triggerAirPlay(videoEl, media.url, getArtInstance?.());
    if (res.ok) {
      setFeedback({ type: "success", text: res.message });
    } else {
      setFeedback({ type: "info", text: res.message });
    }
  };

  const handleRemotePlayback = async () => {
    setBusyAction("remote");
    setFeedback(null);
    const res = await castManager.triggerRemotePlayback(videoEl);
    setBusyAction(null);
    setFeedback({ type: res.ok ? "success" : "info", text: res.message });
  };

  const handleConnectTvCode = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setBusyAction("tv-code");
    setFeedback(null);
    const curTime = videoEl?.currentTime || media.currentTime || 0;
    const res = await castManager.connectTvCode(tvCodeInput, { ...media, currentTime: curTime });
    setBusyAction(null);
    if (res.ok) {
      setFeedback({ type: "success", text: res.message });
      onCastStarted?.();
      setTimeout(() => onClose(), 700);
    } else {
      setFeedback({ type: "error", text: res.message });
    }
  };

  const handleCopyTvUrl = () => {
    navigator.clipboard?.writeText(tvReceiverUrl).catch(() => {});
    setCopiedTvUrl(true);
    setTimeout(() => setCopiedTvUrl(false), 2000);
  };

  return (
    <div
      className="fixed inset-0 z-[100000] bg-black/80 backdrop-blur-xl flex items-center justify-center p-3.5 sm:p-5 overscroll-contain animate-in fade-in duration-200"
      onClick={onClose}
    >
      <div
        className="bg-[#0b101c]/95 border border-white/10 rounded-3xl w-full max-w-lg max-h-[90dvh] overflow-y-auto overscroll-contain shadow-[0_30px_90px_rgba(0,0,0,0.9)] p-5 sm:p-6 space-y-5 animate-in zoom-in-95 duration-200"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between pb-3.5 border-b border-white/[0.08]">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-2xl bg-cyan-500/15 border border-cyan-400/30 flex items-center justify-center text-cyan-400 shrink-0 shadow-[0_0_20px_rgba(34,211,238,0.2)]">
              <Cast className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="font-display text-base sm:text-lg font-black text-white">
                无线投屏到电视
              </h3>
              <p className="text-xs text-gray-400 truncate">
                {media.vodName} · {media.episodeName}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl text-gray-400 hover:text-white hover:bg-white/10 active:scale-90 transition cursor-pointer"
            aria-label="关闭投屏弹窗"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* 若已在投屏中，显示快捷断开提示 */}
        {castState && (
          <div className="p-3.5 rounded-2xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-xs font-bold text-emerald-300 flex items-center gap-1.5">
                <Wifi className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">正在投屏至：{castState.deviceName}</span>
              </div>
              <p className="text-[11px] text-gray-300 mt-0.5 truncate">
                {castState.mediaTitle} · {castState.episodeName}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void castManager.disconnect()}
              className="px-3 py-1.5 rounded-xl bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 border border-rose-500/35 text-xs font-bold shrink-0 cursor-pointer transition"
            >
              断开投屏
            </button>
          </div>
        )}

        {/* 反馈提示条 */}
        {feedback && (
          <div
            className={`p-3 rounded-2xl text-xs leading-relaxed flex items-start gap-2 border ${
              feedback.type === "success"
                ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-300"
                : feedback.type === "error"
                ? "bg-rose-500/10 border-rose-500/30 text-rose-300"
                : "bg-amber-500/10 border-amber-500/30 text-amber-200"
            }`}
          >
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{feedback.text}</span>
          </div>
        )}

        {/* 方式 1：Google Cast + Apple AirPlay 快捷双卡 */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {/* Google Cast */}
          <button
            type="button"
            onClick={handleChromecast}
            disabled={busyAction !== null}
            className={`p-4 rounded-2xl border text-left transition-all cursor-pointer active:scale-[0.98] disabled:opacity-60 flex flex-col justify-between gap-3 ${
              caps.isChromium
                ? "bg-cyan-500/10 hover:bg-cyan-500/15 border-cyan-400/35"
                : "bg-white/[0.04] hover:bg-white/[0.08] border-white/10"
            }`}
          >
            <div className="flex items-center justify-between">
              <div className="w-9 h-9 rounded-xl bg-cyan-500/15 border border-cyan-400/30 flex items-center justify-center text-cyan-400">
                {busyAction === "chromecast" ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Cast className="w-4 h-4" />
                )}
              </div>
              {caps.isChromium && (
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-cyan-400/15 text-cyan-300 border border-cyan-400/30">
                  推荐
                </span>
              )}
            </div>
            <div>
              <div className="text-sm font-bold text-white">Google Cast</div>
              <p className="text-[11px] text-gray-400 mt-0.5 leading-relaxed">
                Chromecast / Google TV / Android TV 原生直推（Chrome / Edge）
              </p>
            </div>
          </button>

          {/* Apple AirPlay */}
          <button
            type="button"
            onClick={handleAirPlay}
            disabled={busyAction !== null}
            className={`p-4 rounded-2xl border text-left transition-all cursor-pointer active:scale-[0.98] disabled:opacity-60 flex flex-col justify-between gap-3 ${
              caps.canAirPlay || caps.isSafari
                ? "bg-indigo-500/10 hover:bg-indigo-500/15 border-indigo-400/35"
                : "bg-white/[0.04] hover:bg-white/[0.08] border-white/10"
            }`}
          >
            <div className="flex items-center justify-between">
              <div className="w-9 h-9 rounded-xl bg-indigo-500/15 border border-indigo-400/30 flex items-center justify-center text-indigo-300">
                <Airplay className="w-4 h-4" />
              </div>
              {(caps.canAirPlay || caps.isSafari) && (
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-400/15 text-indigo-300 border border-indigo-400/30">
                  Safari 推荐
                </span>
              )}
            </div>
            <div>
              <div className="text-sm font-bold text-white">Apple AirPlay</div>
              <p className="text-[11px] text-gray-400 mt-0.5 leading-relaxed">
                Apple TV / AirPlay 2 电视隔空播放（iPhone / iPad / Mac Safari）
              </p>
            </div>
          </button>
        </div>

        {/* 轻量原生 Remote Playback 兜底入口（仅浏览器支持时展示） */}
        {caps.canRemotePlayback && !caps.canAirPlay && (
          <button
            type="button"
            onClick={handleRemotePlayback}
            disabled={busyAction !== null}
            className="w-full py-2.5 px-4 rounded-xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-xs font-semibold text-gray-300 hover:text-white flex items-center justify-center gap-2 cursor-pointer transition"
          >
            {busyAction === "remote" ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Smartphone className="w-3.5 h-3.5 text-cyan-400" />
            )}
            <span>尝试浏览器原生无线投屏设备列表 (Remote Playback)</span>
          </button>
        )}

        {/* 方式 3：万能电视码投屏 (/tv) */}
        <form
          onSubmit={handleConnectTvCode}
          className="p-4 sm:p-5 rounded-2xl bg-gradient-to-b from-white/[0.05] to-white/[0.02] border border-emerald-500/25 space-y-3.5"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-emerald-500/15 border border-emerald-400/30 flex items-center justify-center text-emerald-400 shrink-0">
                <Tv className="w-4 h-4" />
              </div>
              <div>
                <div className="text-sm font-bold text-white flex items-center gap-2">
                  <span>万能电视码投屏</span>
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-400/30 font-semibold">
                    全电视通用
                  </span>
                </div>
                <p className="text-[11px] text-gray-400 mt-0.5">
                  适用于小米/海信/创维/索尼/投影仪/平板等任意带浏览器的屏幕
                </p>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <input
              type="text"
              inputMode="numeric"
              maxLength={6}
              value={tvCodeInput}
              onChange={(e) => setTvCodeInput(e.target.value.replace(/\D/g, "").slice(0, 6))}
              placeholder="输入电视端 4 位投屏码 (如 4829)"
              className="flex-1 bg-[#05070e] border border-white/15 focus:border-emerald-400 rounded-xl px-3.5 py-2.5 text-sm font-mono tracking-widest text-white placeholder:text-gray-500 placeholder:tracking-normal focus:outline-none transition"
            />
            <button
              type="submit"
              disabled={busyAction !== null || tvCodeInput.length < 4}
              className="px-4 py-2.5 rounded-xl bg-gradient-to-r from-emerald-400 to-teal-400 hover:from-emerald-300 hover:to-teal-300 text-dark-950 font-black text-xs sm:text-sm flex items-center gap-1.5 cursor-pointer transition active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap shadow-[0_4px_18px_rgba(16,185,129,0.3)]"
            >
              {busyAction === "tv-code" ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Cast className="w-4 h-4" />
              )}
              <span>连接投屏</span>
            </button>
          </div>

          <div className="p-3 rounded-xl bg-[#05070e]/70 border border-white/[0.06] flex flex-wrap items-center justify-between gap-2 text-[11px] text-gray-400">
            <span className="truncate">
              电视浏览器打开：<strong className="text-cyan-300 font-mono">{tvReceiverUrl}</strong>
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={handleCopyTvUrl}
                className="px-2.5 py-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-gray-200 font-semibold flex items-center gap-1 cursor-pointer transition"
              >
                {copiedTvUrl ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                <span>{copiedTvUrl ? "已复制" : "复制地址"}</span>
              </button>
              <a
                href="/tv"
                target="_blank"
                rel="noopener noreferrer"
                className="px-2.5 py-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-cyan-300 font-semibold flex items-center gap-1 transition"
                title="在新标签页预览电视接收端"
              >
                <ExternalLink className="w-3 h-3" />
                <span>打开</span>
              </a>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

/**
 * 投屏进行中：内嵌遥控器控制条（显示在播放器上方，支持暂停/进度/音量/上下集/退出）
 */
export function ActiveCastControlBar({
  castState,
  canPrevEpisode,
  canNextEpisode,
  onPrevEpisode,
  onNextEpisode,
  onOpenCastModal,
}: {
  castState: ActiveCastState;
  canPrevEpisode?: boolean;
  canNextEpisode?: boolean;
  onPrevEpisode?: () => void;
  onNextEpisode?: () => void;
  onOpenCastModal?: () => void;
}) {
  const pct =
    castState.duration > 0
      ? Math.min(100, Math.max(0, (castState.currentTime / castState.duration) * 100))
      : 0;

  return (
    <div className="p-3.5 sm:p-4 rounded-2xl bg-gradient-to-r from-emerald-500/15 via-cyan-500/12 to-blue-500/15 border border-emerald-400/35 backdrop-blur-xl shadow-[0_8px_32px_rgba(6,182,212,0.18)] space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-emerald-500/20 border border-emerald-400/40 flex items-center justify-center text-emerald-300 shrink-0">
            <Tv className="w-4 h-4 animate-pulse" />
          </div>
          <div className="min-w-0">
            <div className="text-xs sm:text-sm font-black text-white flex items-center gap-2 flex-wrap">
              <span className="truncate">正在投屏：{castState.deviceName}</span>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-400/30">
                {castState.protocol === "chromecast" ? "Google Cast" : "TV 遥控"}
              </span>
            </div>
            <p className="text-[11px] text-gray-300 truncate">
              {castState.mediaTitle} · {castState.episodeName}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {onOpenCastModal && (
            <button
              type="button"
              onClick={onOpenCastModal}
              className="px-2.5 py-1.5 rounded-xl bg-white/[0.08] hover:bg-white/[0.15] text-xs font-semibold text-gray-200 cursor-pointer transition"
            >
              切换设备
            </button>
          )}
          <button
            type="button"
            onClick={() => void castManager.disconnect()}
            className="px-2.5 py-1.5 rounded-xl bg-rose-500/20 hover:bg-rose-500/35 text-rose-200 border border-rose-500/35 text-xs font-bold flex items-center gap-1 cursor-pointer transition"
          >
            <Power className="w-3.5 h-3.5" />
            <span>退出投屏</span>
          </button>
        </div>
      </div>

      {/* 遥控进度条 */}
      <div className="space-y-1">
        <div
          className="w-full h-2 bg-black/50 rounded-full overflow-hidden cursor-pointer border border-white/10"
          onClick={(e) => {
            if (!castState.duration) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            void castManager.seekTo(ratio * castState.duration);
          }}
          title="点击拖动电视播放进度"
        >
          <div
            className="h-full bg-gradient-to-r from-emerald-400 to-cyan-400 rounded-full transition-all duration-300"
            style={{ width: `${pct}%` }}
          />
        </div>
        <div className="flex items-center justify-between text-[10px] font-mono text-gray-300">
          <span>{formatTime(castState.currentTime)}</span>
          <span>{formatTime(castState.duration)}</span>
        </div>
      </div>

      {/* 遥控按键行 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          {canPrevEpisode && onPrevEpisode && (
            <button
              type="button"
              onClick={onPrevEpisode}
              className="p-2 rounded-xl bg-white/[0.08] hover:bg-white/[0.15] text-gray-200 cursor-pointer transition active:scale-90"
              title="上一集"
            >
              <SkipBack className="w-4 h-4" />
            </button>
          )}
          <button
            type="button"
            onClick={() => void castManager.seekBy(-15)}
            className="p-2 rounded-xl bg-white/[0.08] hover:bg-white/[0.15] text-gray-200 cursor-pointer transition active:scale-90"
            title="快退 15 秒"
          >
            <RotateCcw className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => void castManager.togglePlay()}
            className="px-4 py-2 rounded-xl bg-emerald-400 hover:bg-emerald-300 text-dark-950 font-black text-xs flex items-center gap-1.5 cursor-pointer transition active:scale-95 shadow-sm"
          >
            {castState.isPlaying ? (
              <>
                <Pause className="w-3.5 h-3.5 fill-current" />
                <span>暂停</span>
              </>
            ) : (
              <>
                <Play className="w-3.5 h-3.5 fill-current" />
                <span>播放</span>
              </>
            )}
          </button>
          <button
            type="button"
            onClick={() => void castManager.seekBy(15)}
            className="p-2 rounded-xl bg-white/[0.08] hover:bg-white/[0.15] text-gray-200 cursor-pointer transition active:scale-90"
            title="快进 15 秒"
          >
            <RotateCw className="w-4 h-4" />
          </button>
          {canNextEpisode && onNextEpisode && (
            <button
              type="button"
              onClick={onNextEpisode}
              className="p-2 rounded-xl bg-white/[0.08] hover:bg-white/[0.15] text-gray-200 cursor-pointer transition active:scale-90"
              title="下一集"
            >
              <SkipForward className="w-4 h-4" />
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void castManager.toggleMute()}
            className="p-2 rounded-xl bg-white/[0.08] hover:bg-white/[0.15] text-gray-200 cursor-pointer transition"
            title={castState.muted ? "取消静音" : "静音"}
          >
            {castState.muted || castState.volume === 0 ? (
              <VolumeX className="w-4 h-4" />
            ) : (
              <Volume2 className="w-4 h-4" />
            )}
          </button>
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={castState.muted ? 0 : castState.volume}
            onChange={(e) => void castManager.setVolume(parseFloat(e.target.value))}
            className="w-20 sm:w-24 accent-cyan-400 cursor-pointer"
            aria-label="调节电视音量"
          />
        </div>
      </div>
    </div>
  );
}
