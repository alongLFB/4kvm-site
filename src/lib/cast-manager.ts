/**
 * 4KVM 三合一网页投屏统一引擎 (Unified 3-in-1 Web Cast Manager)
 *
 * 1. Google Cast (Chromecast / Google TV / Android TV) —— 官方 Cast Web Sender SDK + Default Media Receiver
 * 2. Apple AirPlay (Apple TV / AirPlay 2 电视) —— Safari webkitShowPlaybackTargetPicker + macOS 原生 HLS 自动切换
 * 3. 万能 TV 电视码投屏 (/tv 接收页) —— 基于 SSE 双向遥控，兼容所有国内/海外智能电视、投影仪与平板浏览器
 * + W3C Remote Playback API 轻量原生兜底
 */

export type CastProtocol = "chromecast" | "airplay" | "remote-playback" | "tv-code";

export interface CastMediaItem {
  vodId?: string;
  vodName: string;
  episodeName: string;
  sourceName?: string;
  poster?: string;
  url: string;
  currentTime?: number;
  episodeIndex?: number;
  sourceIndex?: number;
}

export interface ActiveCastState {
  protocol: CastProtocol;
  deviceName: string;
  tvCode?: string;
  tvOnline?: boolean;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  muted: boolean;
  mediaTitle: string;
  episodeName: string;
}

export interface CastCapabilities {
  isSafari: boolean;
  isChromium: boolean;
  isIOS: boolean;
  canAirPlay: boolean;
  canRemotePlayback: boolean;
}

const LAST_TV_CODE_KEY = "4kvm_last_tv_code_v1";

type CastListener = (state: ActiveCastState | null) => void;
type CastEndedListener = () => void;

let castSdkPromise: Promise<boolean> | null = null;

function buildAbsolutePlayableUrl(rawUrl: string): string {
  if (!rawUrl) return "";
  const isM3U8 = rawUrl.includes(".m3u8") || !rawUrl.includes(".");
  if (isM3U8 && typeof window !== "undefined") {
    return `${window.location.origin}/api/clean-m3u8?url=${encodeURIComponent(rawUrl)}`;
  }
  return rawUrl;
}

export function detectCastCapabilities(videoEl?: HTMLVideoElement | null): CastCapabilities {
  if (typeof navigator === "undefined" || typeof window === "undefined") {
    return {
      isSafari: false,
      isChromium: false,
      isIOS: false,
      canAirPlay: false,
      canRemotePlayback: false,
    };
  }

  const ua = navigator.userAgent || "";
  const isIOS =
    /iPhone|iPad|iPod/i.test(ua) ||
    (navigator.platform === "MacIntel" && (navigator.maxTouchPoints || 0) > 1);
  const isSafari =
    /^((?!chrome|android|crios|fxios|edg).)*safari/i.test(ua) ||
    (isIOS && !/CriOS|FxiOS|EdgiOS/i.test(ua));
  const isChromium = /Chrome|Chromium|Edg/i.test(ua) && !isIOS;

  const canAirPlay = Boolean(
    (videoEl && typeof (videoEl as any).webkitShowPlaybackTargetPicker === "function") ||
      (typeof window !== "undefined" && "WebKitPlaybackTargetAvailabilityEvent" in window)
  );

  const canRemotePlayback = Boolean(
    videoEl && (videoEl as any).remote && typeof (videoEl as any).remote.prompt === "function"
  );

  return {
    isSafari,
    isChromium,
    isIOS,
    canAirPlay,
    canRemotePlayback,
  };
}

export function getSavedTvCode(): string {
  if (typeof window === "undefined") return "";
  try {
    return localStorage.getItem(LAST_TV_CODE_KEY) || "";
  } catch {
    return "";
  }
}

export function saveTvCode(code: string): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(LAST_TV_CODE_KEY, code);
  } catch {}
}

/**
 * 懒加载 Google Cast Web Sender SDK（仅在用户打开投屏弹窗或点击 Chromecast 时加载，零首屏开销）
 */
export function ensureGoogleCastSdk(timeoutMs = 6000): Promise<boolean> {
  if (typeof window === "undefined") return Promise.resolve(false);
  const w = window as any;

  if (w.cast?.framework?.CastContext && w.chrome?.cast) {
    return Promise.resolve(true);
  }

  if (castSdkPromise) return castSdkPromise;

  castSdkPromise = new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!ok) {
        // 允许后续重试加载
        castSdkPromise = null;
      }
      resolve(ok);
    };

    const timer = setTimeout(() => finish(false), timeoutMs);

    const initCastContext = () => {
      try {
        const ctx = w.cast.framework.CastContext.getInstance();
        ctx.setOptions({
          receiverApplicationId: w.chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
          autoJoinPolicy: w.chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
        });
        finish(true);
      } catch (err) {
        console.warn("[CastManager] Google Cast 初始化失败:", err);
        finish(false);
      }
    };

    w.__onGCastApiAvailable = (isAvailable: boolean) => {
      if (isAvailable && w.cast?.framework?.CastContext) {
        initCastContext();
      } else {
        finish(false);
      }
    };

    if (!document.getElementById("4kvm-google-cast-sdk")) {
      const script = document.createElement("script");
      script.id = "4kvm-google-cast-sdk";
      script.src = "https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1";
      script.async = true;
      script.onerror = () => finish(false);
      document.head.appendChild(script);
    } else if (w.cast?.framework?.CastContext) {
      initCastContext();
    }
  });

  return castSdkPromise;
}

class CastManager {
  private state: ActiveCastState | null = null;
  private listeners: Set<CastListener> = new Set();
  private endedListeners: Set<CastEndedListener> = new Set();

  // TV Code SSE
  private tvEventSource: EventSource | null = null;
  private tvCode: string | null = null;

  // Google Cast RemotePlayer
  private castPlayer: any = null;
  private castController: any = null;
  private castPollTimer: NodeJS.Timeout | null = null;

  public getState(): ActiveCastState | null {
    return this.state ? { ...this.state } : null;
  }

  public subscribe(listener: CastListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  public onRemoteEnded(listener: CastEndedListener): () => void {
    this.endedListeners.add(listener);
    return () => {
      this.endedListeners.delete(listener);
    };
  }

  private emitState(next: ActiveCastState | null) {
    this.state = next;
    const snapshot = next ? { ...next } : null;
    this.listeners.forEach((fn) => {
      try {
        fn(snapshot);
      } catch {}
    });
  }

  private emitEnded() {
    this.endedListeners.forEach((fn) => {
      try {
        fn();
      } catch {}
    });
  }

  /**
   * 1. Apple AirPlay 隔空播放（Safari）
   * 关键处理：macOS Safari 若当前由 hls.js MSE (blob:) 驱动，先自动切换为 Safari 原生 HLS 再唤起 AirPlay，避免电视黑屏无画面
   */
  public triggerAirPlay(
    videoEl: HTMLVideoElement | null,
    rawUrl: string,
    artInstance?: any
  ): { ok: boolean; message: string } {
    if (!videoEl) {
      return { ok: false, message: "播放器尚未准备就绪，请稍后再试" };
    }
    const picker = (videoEl as any).webkitShowPlaybackTargetPicker;
    if (typeof picker !== "function") {
      return {
        ok: false,
        message: "当前浏览器不支持 Apple AirPlay，请使用 iPhone / iPad / Mac 的 Safari 浏览器打开",
      };
    }

    try {
      videoEl.setAttribute("x-webkit-airplay", "allow");
      (videoEl as any).disableRemotePlayback = false;

      // macOS Safari 如果走了 hls.js MSE，切回原生 HLS 以确保 Apple TV 正常解码画面和声音
      const isBlobSrc = typeof videoEl.src === "string" && videoEl.src.startsWith("blob:");
      if (isBlobSrc && rawUrl && videoEl.canPlayType("application/vnd.apple.mpegurl")) {
        const savedTime = videoEl.currentTime || 0;
        const wasPlaying = !videoEl.paused;
        try {
          artInstance?.hls?.destroy?.();
        } catch {}
        const cleanUrl = rawUrl.includes(".m3u8")
          ? `/api/clean-m3u8?url=${encodeURIComponent(rawUrl)}`
          : rawUrl;
        videoEl.src = cleanUrl;
        const onMeta = () => {
          if (savedTime > 1) {
            try {
              videoEl.currentTime = savedTime;
            } catch {}
          }
          if (wasPlaying) {
            videoEl.play().catch(() => {});
          }
        };
        videoEl.addEventListener("loadedmetadata", onMeta, { once: true });
      }

      picker.call(videoEl);
      return { ok: true, message: "已唤起 Apple AirPlay 设备选择面板" };
    } catch (err: any) {
      return { ok: false, message: err?.message || "唤起 AirPlay 失败" };
    }
  }

  /**
   * 2. W3C Remote Playback API（Chrome / Edge 原生系统投屏选择器）
   */
  public async triggerRemotePlayback(
    videoEl: HTMLVideoElement | null
  ): Promise<{ ok: boolean; message: string }> {
    if (!videoEl || !(videoEl as any).remote || typeof (videoEl as any).remote.prompt !== "function") {
      return { ok: false, message: "当前浏览器不支持原生 Remote Playback 投屏接口" };
    }
    try {
      (videoEl as any).disableRemotePlayback = false;
      await (videoEl as any).remote.prompt();
      return { ok: true, message: "已唤起系统无线投屏设备列表" };
    } catch (err: any) {
      if (err?.name === "AbortError" || err?.name === "NotFoundError") {
        return { ok: false, message: "未发现可用的无线投屏设备或已取消选择" };
      }
      return { ok: false, message: err?.message || "唤起系统无线投屏失败" };
    }
  }

  /**
   * 3. Google Cast (Chromecast / Google TV / Android TV)
   */
  public async castToChromecast(media: CastMediaItem): Promise<{ ok: boolean; message: string }> {
    const sdkReady = await ensureGoogleCastSdk(6000);
    const w = window as any;

    if (!sdkReady || !w.cast?.framework?.CastContext || !w.chrome?.cast) {
      return {
        ok: false,
        message:
          "Google Cast SDK 加载受限（需 Chrome / Edge 浏览器且网络可访问 Google 服务）。您可直接改用下方的【电视码投屏】，无需谷歌服务全平台可用。",
      };
    }

    try {
      // 如果之前在用 TV Code，先断开 TV Code
      if (this.state?.protocol === "tv-code") {
        await this.disconnectTvCode(false);
      }

      const ctx = w.cast.framework.CastContext.getInstance();
      let session = ctx.getCurrentSession();
      if (!session) {
        await ctx.requestSession();
        session = ctx.getCurrentSession();
      }
      if (!session) {
        return { ok: false, message: "未连接到 Chromecast / Google TV 设备" };
      }

      const deviceName = session.getCastDevice?.()?.friendlyName || "Chromecast / Google TV";
      await this.loadMediaOnCastSession(session, media);
      this.bindChromecastListeners(deviceName, media);

      return { ok: true, message: `已投屏至 ${deviceName}` };
    } catch (err: any) {
      if (err === "cancel" || err?.code === "cancel") {
        return { ok: false, message: "已取消选择投屏设备" };
      }
      const msg =
        typeof err === "string"
          ? err
          : err?.description || err?.message || "连接 Chromecast 失败，请确认设备在同一 Wi-Fi 下";
      return { ok: false, message: msg };
    }
  }

  private async loadMediaOnCastSession(session: any, media: CastMediaItem): Promise<void> {
    const w = window as any;
    const isM3U8 = media.url.includes(".m3u8") || !media.url.includes(".");
    const contentType = isM3U8 ? "application/x-mpegURL" : "video/mp4";

    const buildRequest = (targetUrl: string) => {
      const mediaInfo = new w.chrome.cast.media.MediaInfo(targetUrl, contentType);
      mediaInfo.streamType = w.chrome.cast.media.StreamType.BUFFERED;
      if (isM3U8 && w.chrome.cast.media.HlsSegmentFormat) {
        mediaInfo.hlsSegmentFormat = w.chrome.cast.media.HlsSegmentFormat.TS;
      }
      if (isM3U8 && w.chrome.cast.media.HlsVideoSegmentFormat) {
        mediaInfo.hlsVideoSegmentFormat = w.chrome.cast.media.HlsVideoSegmentFormat.MPEG2_TS;
      }

      const meta = new w.chrome.cast.media.GenericMediaMetadata();
      meta.title = media.vodName;
      meta.subtitle = media.episodeName;
      if (media.poster) {
        meta.images = [new w.chrome.cast.Image(media.poster)];
      }
      mediaInfo.metadata = meta;

      const req = new w.chrome.cast.media.LoadRequest(mediaInfo);
      req.autoplay = true;
      req.currentTime = Math.max(0, media.currentTime || 0);
      return req;
    };

    const cleanAbsoluteUrl = buildAbsolutePlayableUrl(media.url);
    try {
      await session.loadMedia(buildRequest(cleanAbsoluteUrl));
    } catch (firstErr) {
      if (cleanAbsoluteUrl !== media.url) {
        console.warn("[CastManager] Cast 加载纯净流受阻，自动回退原地址:", firstErr);
        await session.loadMedia(buildRequest(media.url));
      } else {
        throw firstErr;
      }
    }
  }

  private bindChromecastListeners(deviceName: string, media: CastMediaItem) {
    const w = window as any;
    this.cleanupChromecastListeners();

    const player = new w.cast.framework.RemotePlayer();
    const controller = new w.cast.framework.RemotePlayerController(player);
    this.castPlayer = player;
    this.castController = controller;

    const syncFromPlayer = () => {
      if (!player.isConnected) {
        this.cleanupChromecastListeners();
        if (this.state?.protocol === "chromecast") {
          this.emitState(null);
        }
        return;
      }

      const prev = this.state;
      this.emitState({
        protocol: "chromecast",
        deviceName,
        isPlaying: !player.isPaused,
        currentTime: player.currentTime || 0,
        duration: player.duration || prev?.duration || 0,
        volume: typeof player.volumeLevel === "number" ? player.volumeLevel : prev?.volume ?? 0.85,
        muted: Boolean(player.isMuted),
        mediaTitle: prev?.mediaTitle || media.vodName,
        episodeName: prev?.episodeName || media.episodeName,
      });
    };

    const evt = w.cast.framework.RemotePlayerEventType;
    controller.addEventListener(evt.IS_CONNECTED_CHANGED, syncFromPlayer);
    controller.addEventListener(evt.IS_PAUSED_CHANGED, syncFromPlayer);
    controller.addEventListener(evt.CURRENT_TIME_CHANGED, syncFromPlayer);
    controller.addEventListener(evt.DURATION_CHANGED, syncFromPlayer);
    controller.addEventListener(evt.VOLUME_LEVEL_CHANGED, syncFromPlayer);
    controller.addEventListener(evt.IS_MUTED_CHANGED, syncFromPlayer);
    controller.addEventListener(evt.PLAYER_STATE_CHANGED, () => {
      syncFromPlayer();
      if (player.playerState === "IDLE" && player.mediaInfo && player.duration > 0 && player.currentTime >= player.duration - 3) {
        this.emitEnded();
      }
    });

    this.emitState({
      protocol: "chromecast",
      deviceName,
      isPlaying: true,
      currentTime: media.currentTime || 0,
      duration: player.duration || 0,
      volume: typeof player.volumeLevel === "number" ? player.volumeLevel : 0.85,
      muted: Boolean(player.isMuted),
      mediaTitle: media.vodName,
      episodeName: media.episodeName,
    });

    this.castPollTimer = setInterval(syncFromPlayer, 1500);
  }

  private cleanupChromecastListeners() {
    if (this.castPollTimer) {
      clearInterval(this.castPollTimer);
      this.castPollTimer = null;
    }
    this.castPlayer = null;
    this.castController = null;
  }

  /**
   * 4. 万能 TV 电视码投屏 (/tv 接收页 + SSE 双向遥控)
   */
  public async connectTvCode(
    rawCode: string,
    media: CastMediaItem
  ): Promise<{ ok: boolean; message: string }> {
    const cleanCode = String(rawCode || "").replace(/\D/g, "").slice(0, 6);
    if (cleanCode.length < 4) {
      return { ok: false, message: "请输入电视屏幕上显示的 4 位数字投屏码" };
    }

    // 校验电视码是否存在
    try {
      const checkRes = await fetch(`/api/tv-cast/${encodeURIComponent(cleanCode)}`, {
        cache: "no-store",
      });
      const checkJson = await checkRes.json();
      if (!checkRes.ok || checkJson?.code !== 200) {
        return {
          ok: false,
          message: checkJson?.msg || "未找到该投屏码，请先在电视浏览器打开 /tv 页面",
        };
      }
    } catch {
      return { ok: false, message: "网络连接异常，无法验证投屏码" };
    }

    // 若当前在 Chromecast 投屏，先断开
    if (this.state?.protocol === "chromecast") {
      await this.disconnect();
    } else if (this.tvEventSource) {
      this.tvEventSource.close();
      this.tvEventSource = null;
    }

    this.tvCode = cleanCode;
    saveTvCode(cleanCode);

    // 推送当前影片到电视端
    const sendRes = await this.sendTvCommand(cleanCode, {
      action: "load",
      media: {
        vodId: media.vodId,
        vodName: media.vodName,
        episodeName: media.episodeName,
        sourceName: media.sourceName,
        poster: media.poster,
        url: media.url,
        currentTime: Math.max(0, media.currentTime || 0),
        isPlaying: true,
        episodeIndex: media.episodeIndex,
        sourceIndex: media.sourceIndex,
      },
    });

    if (!sendRes.ok) {
      return { ok: false, message: sendRes.error || "推送影片到电视失败" };
    }

    this.emitState({
      protocol: "tv-code",
      deviceName: `客厅电视 #${cleanCode}`,
      tvCode: cleanCode,
      tvOnline: sendRes.session?.tvConnected ?? true,
      isPlaying: true,
      currentTime: media.currentTime || 0,
      duration: sendRes.session?.status?.duration || 0,
      volume: sendRes.session?.status?.volume ?? 0.85,
      muted: Boolean(sendRes.session?.status?.muted),
      mediaTitle: media.vodName,
      episodeName: media.episodeName,
    });

    // 建立控制器 SSE 实时接收电视端播放进度与状态
    const es = new EventSource(`/api/tv-cast/${encodeURIComponent(cleanCode)}/events?role=controller`);
    this.tvEventSource = es;

    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "not_found") {
          void this.disconnectTvCode(false);
          return;
        }
        if (msg.type === "presence" && this.state?.protocol === "tv-code") {
          this.emitState({
            ...this.state,
            tvOnline: Boolean(msg.tvConnected),
          });
        } else if (msg.type === "status" && msg.status && this.state?.protocol === "tv-code") {
          this.emitState({
            ...this.state,
            currentTime: msg.status.currentTime ?? this.state.currentTime,
            duration: msg.status.duration ?? this.state.duration,
            isPlaying: msg.status.isPlaying ?? this.state.isPlaying,
            volume: msg.status.volume ?? this.state.volume,
            muted: msg.status.muted ?? this.state.muted,
          });
        } else if (msg.type === "state" && msg.session && this.state?.protocol === "tv-code") {
          const s = msg.session;
          this.emitState({
            ...this.state,
            tvOnline: Boolean(s.tvConnected),
            currentTime: s.status?.currentTime ?? this.state.currentTime,
            duration: s.status?.duration ?? this.state.duration,
            isPlaying: s.status?.isPlaying ?? this.state.isPlaying,
            volume: s.status?.volume ?? this.state.volume,
            muted: s.status?.muted ?? this.state.muted,
            mediaTitle: s.media?.vodName || this.state.mediaTitle,
            episodeName: s.media?.episodeName || this.state.episodeName,
          });
        } else if (msg.type === "ended") {
          this.emitEnded();
        }
      } catch {}
    };

    return { ok: true, message: `已连接电视 #${cleanCode} 并开始投屏播放` };
  }

  private async sendTvCommand(code: string, body: any): Promise<{ ok: boolean; error?: string; session?: any }> {
    try {
      const res = await fetch(`/api/tv-cast/${encodeURIComponent(code)}/command`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      if (!res.ok || json?.code !== 200) {
        return { ok: false, error: json?.msg || "电视指令发送失败" };
      }
      return { ok: true, session: json.data };
    } catch (err: any) {
      return { ok: false, error: err?.message || "网络异常" };
    }
  }

  private async disconnectTvCode(sendStop: boolean) {
    const code = this.tvCode;
    if (this.tvEventSource) {
      this.tvEventSource.close();
      this.tvEventSource = null;
    }
    this.tvCode = null;
    if (sendStop && code) {
      await this.sendTvCommand(code, { action: "stop" });
    }
    if (this.state?.protocol === "tv-code") {
      this.emitState(null);
    }
  }

  // ==================== 统一遥控器操作（自动适配 Chromecast / TV Code） ====================

  public async loadNewMedia(media: CastMediaItem): Promise<boolean> {
    if (!this.state) return false;

    if (this.state.protocol === "tv-code" && this.tvCode) {
      const res = await this.sendTvCommand(this.tvCode, {
        action: "load",
        media: {
          vodId: media.vodId,
          vodName: media.vodName,
          episodeName: media.episodeName,
          sourceName: media.sourceName,
          poster: media.poster,
          url: media.url,
          currentTime: Math.max(0, media.currentTime || 0),
          isPlaying: true,
          episodeIndex: media.episodeIndex,
          sourceIndex: media.sourceIndex,
        },
      });
      if (res.ok && this.state) {
        this.emitState({
          ...this.state,
          mediaTitle: media.vodName,
          episodeName: media.episodeName,
          currentTime: media.currentTime || 0,
          isPlaying: true,
        });
      }
      return res.ok;
    }

    if (this.state.protocol === "chromecast") {
      const w = window as any;
      const session = w.cast?.framework?.CastContext?.getInstance?.()?.getCurrentSession?.();
      if (!session) return false;
      try {
        await this.loadMediaOnCastSession(session, media);
        this.emitState({
          ...this.state,
          mediaTitle: media.vodName,
          episodeName: media.episodeName,
          currentTime: media.currentTime || 0,
          isPlaying: true,
        });
        return true;
      } catch (err) {
        console.warn("[CastManager] Chromecast 切集失败:", err);
        return false;
      }
    }

    return false;
  }

  public async togglePlay(): Promise<void> {
    if (!this.state) return;
    if (this.state.protocol === "tv-code" && this.tvCode) {
      const nextAction = this.state.isPlaying ? "pause" : "play";
      await this.sendTvCommand(this.tvCode, { action: nextAction });
      this.emitState({ ...this.state, isPlaying: !this.state.isPlaying });
      return;
    }
    if (this.state.protocol === "chromecast" && this.castController) {
      this.castController.playOrPause();
    }
  }

  public async seekTo(seconds: number): Promise<void> {
    if (!this.state) return;
    const target = Math.max(0, Math.min(this.state.duration || Infinity, seconds));
    if (this.state.protocol === "tv-code" && this.tvCode) {
      await this.sendTvCommand(this.tvCode, { action: "seek", currentTime: target });
      this.emitState({ ...this.state, currentTime: target });
      return;
    }
    if (this.state.protocol === "chromecast" && this.castPlayer && this.castController) {
      this.castPlayer.currentTime = target;
      this.castController.seek();
      this.emitState({ ...this.state, currentTime: target });
    }
  }

  public async seekBy(deltaSec: number): Promise<void> {
    if (!this.state) return;
    await this.seekTo((this.state.currentTime || 0) + deltaSec);
  }

  public async setVolume(vol: number): Promise<void> {
    if (!this.state) return;
    const clamped = Math.max(0, Math.min(1, vol));
    if (this.state.protocol === "tv-code" && this.tvCode) {
      await this.sendTvCommand(this.tvCode, { action: "volume", volume: clamped });
      this.emitState({ ...this.state, volume: clamped, muted: clamped === 0 });
      return;
    }
    if (this.state.protocol === "chromecast" && this.castPlayer && this.castController) {
      this.castPlayer.volumeLevel = clamped;
      this.castController.setVolumeLevel();
      this.emitState({ ...this.state, volume: clamped, muted: clamped === 0 });
    }
  }

  public async toggleMute(): Promise<void> {
    if (!this.state) return;
    if (this.state.protocol === "tv-code" && this.tvCode) {
      const nextMuted = !this.state.muted;
      await this.sendTvCommand(this.tvCode, { action: "mute", muted: nextMuted });
      this.emitState({ ...this.state, muted: nextMuted });
      return;
    }
    if (this.state.protocol === "chromecast" && this.castController) {
      this.castController.muteOrUnmute();
    }
  }

  public async disconnect(): Promise<void> {
    if (!this.state) return;
    if (this.state.protocol === "tv-code") {
      await this.disconnectTvCode(true);
      return;
    }
    if (this.state.protocol === "chromecast") {
      try {
        const w = window as any;
        const session = w.cast?.framework?.CastContext?.getInstance?.()?.getCurrentSession?.();
        if (session) {
          session.endSession(true);
        }
      } catch {}
      this.cleanupChromecastListeners();
      this.emitState(null);
    }
  }
}

export const castManager = new CastManager();
