"use client";

import React, { useEffect, useRef, useState, useCallback } from "react";
import Artplayer from "artplayer";
import Hls from "hls.js";

interface ArtPlayerProps {
  url: string;
  title: string;
  poster?: string;
  onEnded?: () => void;
  onTimeUpdate?: (currentTime: number, duration: number) => void;
  initialTime?: number;
  getInstance?: (art: Artplayer) => void;
  onCastClick?: () => void;
  isCasting?: boolean;
}

interface HudState {
  type: "brightness" | "volume" | "seek";
  value?: number;
  targetTime?: number;
  duration?: number;
  delta?: number;
}

const FULLSCREEN_ON_SVG = `<svg class="icon" width="22" height="22" viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg"><path d="M625.777778 256h142.222222V398.222222h113.777778V142.222222H625.777778v113.777778zM256 398.222222V256H398.222222v-113.777778H142.222222V398.222222h113.777778zM768 625.777778v142.222222H625.777778v113.777778h256V625.777778h-113.777778zM398.222222 768H256V625.777778h-113.777778v256H398.222222v-113.777778z" fill="currentColor" /></svg>`;

const FULLSCREEN_OFF_SVG = `<svg class="icon" width="22" height="22" viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg"><path d="M768 298.666667h170.666667v85.333333h-256V128h85.333333v170.666667zM341.333333 384H85.333333V298.666667h170.666667V128h85.333333v256z m426.666667 341.333333v170.666667h-85.333333v-256h256v85.333333h-170.666667zM341.333333 640v256H256v-170.666667H85.333333v-85.333333h256z" fill="currentColor" /></svg>`;

const CAST_SVG = `<svg class="icon" width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg"><path d="M2 8V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-6"/><path d="M2 12a9 9 0 0 1 8 8"/><path d="M2 16a5 5 0 0 1 4 4"/><line x1="2" y1="20" x2="2.01" y2="20"/></svg>`;

const isMobileDevice = () => {
  if (typeof window === "undefined") return false;
  const ua = navigator.userAgent;
  const isIOS =
    /iPad|iPhone|iPod/i.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return (
    isIOS ||
    /Android|webOS|BlackBerry|IEMobile|Opera Mini/i.test(ua) ||
    window.matchMedia("(max-width: 768px)").matches
  );
};

const formatTime = (sec: number) => {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m < 10 ? "0" : ""}${m}:${s < 10 ? "0" : ""}${s}`;
};

/**
 * 伪横屏（竖握 + CSS 旋转）的长边长度同步：
 * iOS PWA(standalone) 下 100vh/100dvh 可能比物理屏幕矮（少掉顶部安全区），
 * 导致播放器底部比 Home 条安全距离多空出一截。standalone 时改用真实屏幕长边，
 * 其余环境（普通浏览器）不设置变量，CSS 回退到 100dvh。
 */
const syncLandscapeLength = (wrapper: HTMLElement | null, isPortrait: boolean) => {
  if (!wrapper || typeof window === "undefined") return;
  const isStandalone =
    window.matchMedia("(display-mode: standalone)").matches ||
    (window.navigator as any).standalone === true;
  if (isStandalone && isPortrait) {
    const longSide = Math.max(window.screen.width, window.screen.height);
    wrapper.style.setProperty("--landscape-vh", `${longSide}px`);
  } else {
    wrapper.style.removeProperty("--landscape-vh");
  }
};

export default function VideoPlayer({
  url,
  title,
  poster,
  onEnded,
  onTimeUpdate,
  initialTime = 0,
  getInstance,
  onCastClick,
  isCasting = false,
}: ArtPlayerProps) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const artRef = useRef<HTMLDivElement>(null);
  const instanceRef = useRef<Artplayer | null>(null);
  const fsControlRef = useRef<HTMLElement | null>(null);
  const castControlRef = useRef<HTMLElement | null>(null);
  const onCastClickRef = useRef(onCastClick);
  onCastClickRef.current = onCastClick;

  useEffect(() => {
    if (castControlRef.current) {
      castControlRef.current.style.color = isCasting ? "#34d399" : "";
      castControlRef.current.setAttribute(
        "data-tooltip",
        isCasting ? "投屏中（点击管理）" : "投屏到电视"
      );
    }
  }, [isCasting]);

  const [isLandscape, setIsLandscape] = useState(false);
  const [isRealLandscape, setIsRealLandscape] = useState(false);
  const [showLandscapeHeader, setShowLandscapeHeader] = useState(true);
  const [hud, setHud] = useState<HudState | null>(null);

  const isLandscapeRef = useRef(false);
  const hudTimerRef = useRef<NodeJS.Timeout | null>(null);
  const brightnessRef = useRef<number>(1.0);
  const scrollPosRef = useRef<number>(0);

  // 手势触摸状态变量
  const touchStateRef = useRef<{
    startX: number;
    startY: number;
    initialVolume: number;
    initialBrightness: number;
    initialTime: number;
    mode: "brightness" | "volume" | "seek" | null;
    isLeftHalf: boolean;
    isRotated: boolean;
    targetSeekTime: number;
  }>({
    startX: 0,
    startY: 0,
    initialVolume: 0.8,
    initialBrightness: 1.0,
    initialTime: 0,
    mode: null,
    isLeftHalf: false,
    isRotated: false,
    targetSeekTime: 0,
  });

  const showHudMessage = useCallback((newHud: HudState) => {
    if (hudTimerRef.current) clearTimeout(hudTimerRef.current);
    setHud(newHud);
    hudTimerRef.current = setTimeout(() => {
      setHud(null);
    }, 850);
  }, []);

  // 更新全屏图标与提示
  const updateFullscreenIcon = (isFs: boolean) => {
    if (fsControlRef.current) {
      const iconContainer =
        fsControlRef.current.querySelector(".art-icon") || fsControlRef.current;
      iconContainer.innerHTML = isFs ? FULLSCREEN_OFF_SVG : FULLSCREEN_ON_SVG;
      fsControlRef.current.setAttribute(
        "data-tooltip",
        isFs ? "退出全屏" : "全屏"
      );
      fsControlRef.current.setAttribute(
        "aria-label",
        isFs ? "退出全屏" : "全屏"
      );
    }
  };

  // 移动端进入横屏伪全屏模式
  const enterLandscape = () => {
    if (typeof window !== "undefined") {
      scrollPosRef.current = window.scrollY || window.pageYOffset || 0;
    }
    isLandscapeRef.current = true;
    setIsLandscape(true);
    setShowLandscapeHeader(true);

    // 锁定背景页面滚动与滚动条
    document.documentElement.classList.add("landscape-locked");
    document.body.classList.add("landscape-locked");

    const wrapper = wrapperRef.current;
    if (wrapper) {
      wrapper.classList.add("mobile-landscape-active");
      const isPort = window.innerHeight > window.innerWidth;
      syncLandscapeLength(wrapper, isPort);
      setIsRealLandscape(!isPort);

      if (isPort) {
        wrapper.classList.remove("in-real-landscape");
      } else {
        wrapper.classList.add("in-real-landscape");
      }
      if (instanceRef.current) (instanceRef.current as any).isRotate = false;
    }

    const triggerResize = () => {
      if (instanceRef.current) {
        instanceRef.current.emit("resize");
        (instanceRef.current as any).resize?.();
      }
    };

    triggerResize();
    requestAnimationFrame(() => {
      triggerResize();
      setTimeout(triggerResize, 80);
      setTimeout(triggerResize, 250);
    });

    updateFullscreenIcon(true);

    try {
      window.history.pushState({ isLandscapeFullscreen: true }, "");
    } catch {}
  };

  // 退出横屏伪全屏模式
  const exitLandscape = (needPop = true) => {
    isLandscapeRef.current = false;
    setIsLandscape(false);
    setIsRealLandscape(false);

    // 恢复背景页面滚动
    document.documentElement.classList.remove("landscape-locked");
    document.body.classList.remove("landscape-locked");

    const wrapper = wrapperRef.current;
    if (wrapper) {
      wrapper.classList.remove("mobile-landscape-active", "in-real-landscape");
      wrapper.style.removeProperty("--landscape-vh");
    }

    const triggerResize = () => {
      if (instanceRef.current) {
        (instanceRef.current as any).isRotate = false;
        instanceRef.current.emit("resize");
        (instanceRef.current as any).resize?.();
      }
    };

    triggerResize();
    requestAnimationFrame(() => {
      triggerResize();
      setTimeout(triggerResize, 80);
      setTimeout(triggerResize, 250);
    });

    updateFullscreenIcon(false);

    // 恢复进入全屏前的页面滚动条位置
    if (typeof window !== "undefined") {
      window.scrollTo(0, scrollPosRef.current);
    }

    if (
      needPop &&
      typeof window !== "undefined" &&
      window.history.state?.isLandscapeFullscreen
    ) {
      window.history.back();
    }
  };

  // 统一全屏触发逻辑
  useEffect(() => {
    updateFullscreenIcon(isLandscape);
  }, [isLandscape]);

  const handleFullscreenToggle = () => {
    if (isMobileDevice()) {
      if (isLandscapeRef.current) {
        exitLandscape();
      } else {
        enterLandscape();
      }
    } else {
      // PC 桌面端使用标准 HTML5 全屏
      if (!document.fullscreenElement) {
        wrapperRef.current?.requestFullscreen?.();
      } else {
        document.exitFullscreen?.();
      }
    }
  };

  // 触摸手势监听处理
  useEffect(() => {
    const el = wrapperRef.current;
    if (!el) return;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const target = e.target as HTMLElement;

      // 若播放器处于锁定状态，禁止触发任何手势调节
      if ((instanceRef.current as any)?.isLock) {
        return;
      }

      // 若点击在控制条、锁定按钮、进度条等控件上，不触发手势调节
      if (
        target.closest(".art-bottom") ||
        target.closest(".art-controls") ||
        target.closest(".art-progress") ||
        target.closest(".art-settings") ||
        target.closest(".art-contextmenus") ||
        target.closest(".art-landscape-header") ||
        target.closest(".art-layer-lock") ||
        target.closest(".art-layer") ||
        target.closest("button")
      ) {
        return;
      }

      const touch = e.touches[0];
      const isPort = window.innerHeight > window.innerWidth;
      const isRotated = isLandscapeRef.current && isPort;

      // 判断触摸落在横屏视角的左半区（亮度）还是右半区（音量）
      let isLeft = false;
      if (isRotated) {
        // 手机逆时针旋转观看：物理顶部(刘海/灵动岛)位于左侧，物理底部位于右侧
        isLeft = touch.clientY < window.innerHeight / 2;
      } else {
        isLeft = touch.clientX < window.innerWidth / 2;
      }

      touchStateRef.current = {
        startX: touch.clientX,
        startY: touch.clientY,
        initialVolume: instanceRef.current ? instanceRef.current.volume : 0.8,
        initialBrightness: brightnessRef.current,
        initialTime: instanceRef.current ? instanceRef.current.currentTime : 0,
        mode: null,
        isLeftHalf: isLeft,
        isRotated,
        targetSeekTime: instanceRef.current ? instanceRef.current.currentTime : 0,
      };
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const ts = touchStateRef.current;
      if (ts.startX === 0 && ts.startY === 0) return;

      const touch = e.touches[0];
      const diffRawX = touch.clientX - ts.startX;
      const diffRawY = touch.clientY - ts.startY;

      // 换算到横屏坐标系中的横向和纵向位移
      let deltaX = 0; // 沿视频水平方向（右为正）
      let deltaY = 0; // 沿视频垂直方向（上为正）

      if (ts.isRotated) {
        // 逆时针旋转 90 度后观看：
        // 手指向物理下方滑动 (diffRawY > 0) = 沿横向视野向右滑动 (快进)
        // 手指向物理右方滑动 (diffRawX > 0) = 沿纵向视野向上滑动 (调大)
        deltaX = diffRawY;
        deltaY = diffRawX;
      } else {
        deltaX = diffRawX;
        deltaY = -diffRawY;
      }

      // 判断手势触发阈值与意图锁定
      if (ts.mode === null) {
        if (Math.abs(deltaX) > 12 && Math.abs(deltaX) > Math.abs(deltaY)) {
          ts.mode = "seek";
        } else if (Math.abs(deltaY) > 12) {
          ts.mode = ts.isLeftHalf ? "brightness" : "volume";
        }
      }

      // 处于全屏横屏或已识别手势模式时，彻底拦截浏览器默认滚动行为
      if (isLandscapeRef.current || ts.mode !== null) {
        if (e.cancelable) e.preventDefault();
      }

      if (ts.mode !== null) {
        e.stopPropagation();

        if (ts.mode === "brightness") {
          // 亮度调节：范围 0.2 ~ 1.8，默认 1.0 (50%)
          const MIN_BRI = 0.2;
          const MAX_BRI = 1.8;
          const step = deltaY / 220;
          const newBri = Math.min(Math.max(ts.initialBrightness + step, MIN_BRI), MAX_BRI);
          brightnessRef.current = newBri;
          if (instanceRef.current?.video) {
            instanceRef.current.video.style.filter = `brightness(${newBri})`;
          }
          const percent = Math.round(((newBri - MIN_BRI) / (MAX_BRI - MIN_BRI)) * 100);
          showHudMessage({
            type: "brightness",
            value: percent,
          });
        } else if (ts.mode === "volume") {
          // 音量调节：范围 0 ~ 1
          const step = deltaY / 220;
          const newVol = Math.min(Math.max(ts.initialVolume + step, 0), 1);
          if (instanceRef.current) {
            instanceRef.current.volume = newVol;
          }
          showHudMessage({
            type: "volume",
            value: Math.round(newVol * 100),
          });
        } else if (ts.mode === "seek") {
          // 进度调节：按拖拽距离快进/快退
          const duration = instanceRef.current?.duration || 0;
          const seekDelta = (deltaX / 260) * Math.min(duration * 0.15, 90);
          const target = Math.min(Math.max(ts.initialTime + seekDelta, 0), duration);
          ts.targetSeekTime = target;
          showHudMessage({
            type: "seek",
            targetTime: target,
            duration,
            delta: Math.round(seekDelta),
          });
        }
      }
    };

    const onTouchEnd = () => {
      const ts = touchStateRef.current;
      if (ts.mode === "seek" && ts.targetSeekTime !== ts.initialTime) {
        if (instanceRef.current) {
          instanceRef.current.seek = ts.targetSeekTime;
        }
      }

      touchStateRef.current = {
        startX: 0,
        startY: 0,
        initialVolume: 0.8,
        initialBrightness: 1.0,
        initialTime: 0,
        mode: null,
        isLeftHalf: false,
        isRotated: false,
        targetSeekTime: 0,
      };
    };

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });

    return () => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [showHudMessage]);

  useEffect(() => {
    // 监听移动端屏幕旋转动态更新
    const handleResize = () => {
      const isMobile = isMobileDevice();
      const isPort = window.innerHeight > window.innerWidth;

      // 移动端若用户未点击全屏但物理旋转设备至横向，自动适配全屏模式
      if (isMobile && !isPort && !isLandscapeRef.current) {
        enterLandscape();
        return;
      }

      if (!isLandscapeRef.current) return;
      const wrapper = wrapperRef.current;
      if (!wrapper) return;

      setIsRealLandscape(!isPort);
      syncLandscapeLength(wrapper, isPort);

      if (isPort) {
        wrapper.classList.remove("in-real-landscape");
      } else {
        wrapper.classList.add("in-real-landscape");
      }
      if (instanceRef.current) (instanceRef.current as any).isRotate = false;

      const triggerResize = () => {
        if (instanceRef.current) {
          instanceRef.current.emit("resize");
          (instanceRef.current as any).resize?.();
        }
      };

      triggerResize();
      requestAnimationFrame(() => {
        triggerResize();
        setTimeout(triggerResize, 100);
      });
    };

    // 监听历史记录后退（如 iOS 屏幕边缘左滑返回）
    const handlePopState = () => {
      if (isLandscapeRef.current) {
        exitLandscape(false);
      }
    };

    // 监听 PC 原生全屏状态变化（ESC 退出等）
    const handleDocFsChange = () => {
      if (!isMobileDevice()) {
        const isFs = !!document.fullscreenElement;
        updateFullscreenIcon(isFs);
      }
    };

    window.addEventListener("resize", handleResize);
    window.addEventListener("orientationchange", handleResize);
    window.addEventListener("popstate", handlePopState);
    document.addEventListener("fullscreenchange", handleDocFsChange);

    return () => {
      // 页面卸载时确保解除页面滚动锁定
      document.documentElement.classList.remove("landscape-locked");
      document.body.classList.remove("landscape-locked");

      window.removeEventListener("resize", handleResize);
      window.removeEventListener("orientationchange", handleResize);
      window.removeEventListener("popstate", handlePopState);
      document.removeEventListener("fullscreenchange", handleDocFsChange);
    };
  }, []);

  useEffect(() => {
    if (!artRef.current) return;

    const art = new Artplayer({
      container: artRef.current,
      url: url,
      poster: poster || "",
      volume: 0.8,
      autoplay: true,
      pip: false,
      autoSize: false,
      autoMini: false,
      screenshot: true,
      setting: true,
      loop: false,
      flip: true,
      playbackRate: true,
      aspectRatio: true,
      hotkey: true,
      fullscreen: false, // 禁用默认全屏以接管自定义横屏全屏
      fullscreenWeb: false, // 禁用默认网页全屏避免多余图标
      autoOrientation: false,
      playsInline: true,
      lock: true,
      fastForward: true,
      airplay: false,
      mutex: true,
      theme: "#06b6d4",
      lang: "zh-cn",
      moreVideoAttr: {
        crossOrigin: "anonymous",
        preload: "auto",
        playsInline: true,
        "webkit-playsinline": "true",
        "x-webkit-airplay": "allow",
        "x5-video-player-type": "h5",
        "x5-video-player-fullscreen": "true",
        "x5-playsinline": "true",
      } as any,
      customType: {
        m3u8: function (video: HTMLMediaElement, url: string, art: Artplayer) {
          const updateRes = (w: number, h: number) => {
            let label = "1080p";
            if (w >= 3800 || h >= 2100) label = "4K";
            else if (w >= 2500 || h >= 1400) label = "2K";
            else if (w >= 1800 || h >= 950) label = "1080p";
            else if (w >= 1200 || h >= 680) label = "720p";
            else if (w >= 800 || h >= 460) label = "480p";
            else if (h > 0) label = `${h}p`;

            const el = art.controls["resolution"];
            if (el) el.innerText = label;
          };

          // Route through clean M3U8 API to automatically strip casino / injected ad segments
          const isM3U8 = url.includes(".m3u8") || !url.includes(".");
          const cleanSourceUrl = isM3U8 ? `/api/clean-m3u8?url=${encodeURIComponent(url)}` : url;

          if (Hls.isSupported()) {
            if (art.hls) (art.hls as any).destroy();
            const hls = new Hls({
              maxBufferLength: 60,
              maxMaxBufferLength: 120,
              startFragPrefetch: true,
            });
            hls.loadSource(cleanSourceUrl);
            hls.attachMedia(video);

            hls.on(Hls.Events.MANIFEST_PARSED, (event, data) => {
              if (data.levels && data.levels.length > 0) {
                const lvl = data.levels[0];
                if (lvl && lvl.width && lvl.height) {
                  updateRes(lvl.width, lvl.height);
                }
              }
            });

            // Error recovery with automatic fallback to direct raw URL
            hls.on(Hls.Events.ERROR, (event, data) => {
              if (data.fatal) {
                switch (data.type) {
                  case Hls.ErrorTypes.NETWORK_ERROR:
                    if (hls.url === cleanSourceUrl && cleanSourceUrl !== url) {
                      console.warn("[ArtPlayer] 纯净流加载受阻，平滑切换至原画直连:", data);
                      hls.loadSource(url);
                      hls.startLoad();
                      return;
                    }
                    hls.startLoad();
                    break;
                  case Hls.ErrorTypes.MEDIA_ERROR:
                    hls.recoverMediaError();
                    break;
                  default:
                    hls.destroy();
                    break;
                }
              }
            });

            art.hls = hls;
            art.on("destroy", () => hls.destroy());
          } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
            video.src = cleanSourceUrl;
            video.onerror = () => {
              if (video.src.includes("/api/clean-m3u8")) {
                console.warn("[ArtPlayer] Safari 纯净流错误，回退至原生直连");
                video.src = url;
              }
            };
          } else {
            art.notice.show = "当前浏览器不支持播放此格式";
          }

          video.addEventListener("loadedmetadata", () => {
            const v = video as HTMLVideoElement;
            if (v.videoWidth && v.videoHeight) {
              updateRes(v.videoWidth, v.videoHeight);
            }
          });
        },
      },
      controls: [
        {
          name: "resolution",
          position: "right",
          index: 10,
          html: "1080p",
          tooltip: "实际画质",
          style: {
            fontSize: "12px",
            fontWeight: "bold",
            color: "#22d3ee",
            padding: "0 8px",
            lineHeight: "22px",
            display: "flex",
            alignItems: "center",
          },
        },
        ...(onCastClickRef.current
          ? [
              {
                name: "castButton",
                position: "right" as const,
                index: 60,
                tooltip: isCasting ? "投屏中（点击管理）" : "投屏到电视",
                html: `<i class="art-icon">${CAST_SVG}</i>`,
                click: function () {
                  onCastClickRef.current?.();
                },
                mounted: ($control: HTMLElement) => {
                  castControlRef.current = $control;
                  $control.style.color = isCasting ? "#34d399" : "";
                },
              },
            ]
          : []),
        {
          name: "customFullscreen",
          position: "right",
          index: 70,
          tooltip: "全屏",
          html: `<i class="art-icon">${FULLSCREEN_ON_SVG}</i>`,
          click: function () {
            handleFullscreenToggle();
          },
          mounted: ($control: HTMLElement) => {
            fsControlRef.current = $control;
            updateFullscreenIcon(isLandscapeRef.current);
          },
        },
      ],
    });

    instanceRef.current = art;

    // 移动端/横屏进度条精准交互处理，彻底解决旋转导致的触控坐标偏移与跳度 Bug
    const $progress = art.template?.$progress;
    let cleanupProgressListeners: (() => void) | null = null;

    if ($progress) {
      let isSeeking = false;

      const calcSeekPercentage = (e: TouchEvent | MouseEvent) => {
        const rect = $progress.getBoundingClientRect();
        if (!rect.width || !rect.height) return null;

        const isPort = window.innerHeight > window.innerWidth;
        const isRotated = isLandscapeRef.current && isPort;

        let percentage = 0;
        if (isRotated) {
          // 手机竖屏模拟横屏（CSS旋转90度）：进度轴映射在屏幕垂直Y轴上（顶部 rect.top -> 底部 rect.bottom）
          const clientY = "touches" in e && e.touches.length > 0 ? e.touches[0].clientY : (e as MouseEvent).clientY;
          percentage = (clientY - rect.top) / rect.height;
        } else {
          // 普通水平模式或真横屏：进度轴在屏幕水平X轴上（左侧 rect.left -> 右侧 rect.right）
          const clientX = "touches" in e && e.touches.length > 0 ? e.touches[0].clientX : (e as MouseEvent).clientX;
          percentage = (clientX - rect.left) / rect.width;
        }

        return Math.max(0, Math.min(1, percentage));
      };

      const handleSeek = (e: TouchEvent | MouseEvent) => {
        const percentage = calcSeekPercentage(e);
        if (percentage === null) return;

        const duration = art.duration || 0;
        const targetTime = percentage * duration;

        art.seek = targetTime;
        art.emit("setBar", "played", percentage);

        const $tip = $progress.querySelector(".art-progress-tip") as HTMLElement | null;
        if ($tip) {
          $tip.textContent = formatTime(targetTime);
          $tip.style.left = `${percentage * 100}%`;
        }

        art.template?.$player?.classList.add("art-progress-hover");

        showHudMessage({
          type: "seek",
          targetTime,
          duration,
          delta: 0,
        });
      };

      const onTouchStart = (e: TouchEvent) => {
        if ((art as any).isLock) return;
        if (e.touches.length !== 1) return;
        isSeeking = true;
        handleSeek(e);
        e.stopPropagation();
      };

      const onTouchMove = (e: TouchEvent) => {
        if (!isSeeking || (art as any).isLock) return;
        if (e.touches.length !== 1) return;
        handleSeek(e);
        if (e.cancelable) e.preventDefault();
        e.stopPropagation();
      };

      const onTouchEnd = (e: TouchEvent) => {
        if (isSeeking) {
          isSeeking = false;
          art.template?.$player?.classList.remove("art-progress-hover");
          e.stopPropagation();
        }
      };

      const onClick = (e: MouseEvent) => {
        if ((art as any).isLock) return;
        const isPort = window.innerHeight > window.innerWidth;
        const isRotated = isLandscapeRef.current && isPort;
        if (isRotated) {
          handleSeek(e);
          e.stopPropagation();
        }
      };

      $progress.addEventListener("touchstart", onTouchStart, { passive: false, capture: true });
      $progress.addEventListener("touchmove", onTouchMove, { passive: false, capture: true });
      $progress.addEventListener("touchend", onTouchEnd, { passive: true, capture: true });
      $progress.addEventListener("touchcancel", onTouchEnd, { passive: true, capture: true });
      $progress.addEventListener("click", onClick, { capture: true });

      cleanupProgressListeners = () => {
        $progress.removeEventListener("touchstart", onTouchStart, { capture: true } as any);
        $progress.removeEventListener("touchmove", onTouchMove, { capture: true } as any);
        $progress.removeEventListener("touchend", onTouchEnd, { capture: true } as any);
        $progress.removeEventListener("touchcancel", onTouchEnd, { capture: true } as any);
        $progress.removeEventListener("click", onClick, { capture: true } as any);
      };
    }

    if (getInstance) {
      getInstance(art);
    }
    if (typeof window !== "undefined") {
      (window as any).__4kvm_player__ = art;
    }

    // 控制栏显隐同步顶部退出横屏条
    art.on("control", (state: boolean) => {
      setShowLandscapeHeader(state);
    });

    art.on("ready", () => {
      if (initialTime > 0) {
        art.currentTime = initialTime;
      }
    });

    art.on("video:timeupdate", () => {
      if (onTimeUpdate) {
        onTimeUpdate(art.currentTime, art.duration);
      }
    });

    art.on("video:ended", () => {
      if (onEnded) onEnded();
    });

    return () => {
      if (cleanupProgressListeners) {
        cleanupProgressListeners();
      }
      try {
        if (art.video) {
          art.video.pause();
          art.video.removeAttribute("src");
          art.video.load();
        }
        if ((art as any).hls) {
          (art as any).hls.destroy?.();
          (art as any).hls = null;
        }
        if (art && art.destroy) {
          art.destroy(true);
        }
      } catch (e) {
        console.error(e);
      }
      if (typeof window !== "undefined" && (window as any).__4kvm_player__ === art) {
        delete (window as any).__4kvm_player__;
      }
    };
  }, [url]);

  return (
    <div
      ref={wrapperRef}
      className="relative w-full aspect-video rounded-2xl overflow-hidden shadow-2xl bg-black border border-white/10"
    >
      {/* 移动端横屏模式下的沉浸式顶部返回条 */}
      {isLandscape && (
        <div
          className={`absolute top-0 left-0 right-0 z-[65] flex items-center justify-between gap-2 px-4 pt-3 pb-6 bg-gradient-to-b from-black/90 via-black/40 to-transparent transition-opacity duration-300 pointer-events-auto ${
            showLandscapeHeader
              ? "opacity-100"
              : "opacity-0 pointer-events-none"
          }`}
          style={{
            paddingLeft: isRealLandscape
              ? "max(32px, calc(env(safe-area-inset-left, 32px) + 14px))"
              : "20px",
            paddingRight: isRealLandscape
              ? "max(32px, calc(env(safe-area-inset-right, 32px) + 14px))"
              : "20px",
            paddingTop: isRealLandscape
              ? "max(14px, calc(env(safe-area-inset-top, 14px) + 4px))"
              : "14px",
          }}
        >
          <button
            type="button"
            onClick={() => exitLandscape()}
            className="flex items-center gap-2 text-white bg-black/60 hover:bg-black/90 active:scale-95 px-3.5 py-1.5 rounded-full border border-white/20 backdrop-blur-md text-sm font-medium transition shadow-lg cursor-pointer"
          >
            <svg
              className="w-5 h-5 text-amber-400"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2.5}
                d="M15 19l-7-7 7-7"
              />
            </svg>
            <span className="truncate max-w-[180px] sm:max-w-[360px]">
              {title}
            </span>
            <span className="text-xs text-white/50 border-l border-white/20 pl-2 ml-1">
              退出横屏
            </span>
          </button>

          {onCastClick && (
            <button
              type="button"
              onClick={() => {
                exitLandscape();
                setTimeout(() => onCastClick(), 120);
              }}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full border backdrop-blur-md text-xs font-bold transition shadow-lg cursor-pointer shrink-0 ${
                isCasting
                  ? "bg-emerald-500/30 border-emerald-400/50 text-emerald-200"
                  : "bg-black/60 hover:bg-black/90 border-white/20 text-cyan-300"
              }`}
              title="投屏到电视"
            >
              <span className="inline-flex" dangerouslySetInnerHTML={{ __html: CAST_SVG }} />
              <span>{isCasting ? "投屏中" : "投屏"}</span>
            </button>
          )}
        </div>
      )}

      {/* 手势调节沉浸式 HUD 悬浮框 */}
      {hud && (
        <div className="absolute inset-0 z-[70] flex items-center justify-center pointer-events-none transition-opacity duration-200 animate-in zoom-in-95 ease-spring">
          <div className="flex flex-col items-center gap-3 bg-[#080b14]/90 backdrop-blur-2xl border border-white/20 px-7 py-5 rounded-3xl text-white shadow-[0_15px_50px_rgba(0,0,0,0.8)] min-w-[200px]">
            {hud.type === "brightness" && (
              <>
                <div className="flex items-center gap-2 text-amber-400 font-display font-bold text-base">
                  <svg
                    className="w-6 h-6 fill-current"
                    viewBox="0 0 24 24"
                  >
                    <path d="M12 7c-2.76 0-5 2.24-5 5s2.24 5 5 5 5-2.24 5-5-2.24-5-5-5zM2 13h2c.55 0 1-.45 1-1s-.45-1-1-1H2c-.55 0-1 .45-1 1s.45 1 1 1zm18 0h2c.55 0 1-.45 1-1s-.45-1-1-1h-2c-.55 0-1 .45-1 1s.45 1 1 1zM11 2v2c0 .55.45 1 1 1s1-.45 1-1V2c0-.55-.45-1-1-1s-1 .45-1 1zm0 18v2c0 .55.45 1 1 1s1-.45 1-1v-2c0-.55-.45-1-1-1s-1 .45-1 1zM5.99 4.58c-.39-.39-1.03-.39-1.41 0s-.39 1.03 0 1.41l1.06 1.06c.39.39 1.03.39 1.41 0s.39-1.03 0-1.41L5.99 4.58zm12.37 12.37c-.39-.39-1.03-.39-1.41 0s-.39 1.03 0 1.41l1.06 1.06c.39.39 1.03.39 1.41 0s.39-1.03 0-1.41l-1.06-1.06zm1.06-10.96c.39-.39.39-1.03 0-1.41s-1.03-.39-1.41 0l-1.06 1.06c-.39.39-.39 1.03 0 1.41s1.03.39 1.41 0l1.06-1.06zM7.05 18.36c.39-.39.39-1.03 0-1.41s-1.03-.39-1.41 0l-1.06 1.06c-.39.39-.39 1.03 0 1.41s1.03.39 1.41 0l1.06-1.06z" />
                  </svg>
                  <span>亮度 <span className="font-mono">{hud.value}%</span></span>
                </div>
                <div className="w-36 h-2 bg-white/15 rounded-full overflow-hidden border border-white/10">
                  <div
                    className="h-full bg-gradient-to-r from-amber-500 to-amber-300 rounded-full transition-all duration-75 shadow-[0_0_10px_rgba(251,191,36,0.6)]"
                    style={{ width: `${hud.value}%` }}
                  />
                </div>
              </>
            )}
            {hud.type === "volume" && (
              <>
                <div className="flex items-center gap-2 text-cyan-400 font-display font-bold text-base">
                  {hud.value !== undefined && hud.value > 0 ? (
                    <svg
                      className="w-6 h-6 fill-current"
                      viewBox="0 0 24 24"
                    >
                      <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z" />
                    </svg>
                  ) : (
                    <svg
                      className="w-6 h-6 fill-current"
                      viewBox="0 0 24 24"
                    >
                      <path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z" />
                    </svg>
                  )}
                  <span>音量 <span className="font-mono">{hud.value}%</span></span>
                </div>
                <div className="w-36 h-2 bg-white/15 rounded-full overflow-hidden border border-white/10">
                  <div
                    className="h-full bg-gradient-to-r from-cyan-400 to-teal-300 rounded-full transition-all duration-75 shadow-[0_0_10px_rgba(34,211,238,0.6)]"
                    style={{ width: `${hud.value}%` }}
                  />
                </div>
              </>
            )}
            {hud.type === "seek" && (
              <>
                <div className="flex items-center gap-2 text-emerald-400 font-display font-bold text-base">
                  <span>{hud.delta !== undefined && hud.delta >= 0 ? "⏩ 快进" : "⏪ 快退"}</span>
                  <span className="text-xs text-white/80 font-mono font-bold">
                    ({hud.delta !== undefined && hud.delta >= 0 ? `+${hud.delta}s` : `${hud.delta}s`})
                  </span>
                </div>
                <div className="text-sm font-mono tracking-wider text-white/95 font-semibold">
                  {formatTime(hud.targetTime || 0)} / {formatTime(hud.duration || 0)}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      <div ref={artRef} className="w-full h-full" />
    </div>
  );
}
