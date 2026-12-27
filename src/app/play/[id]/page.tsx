"use client";

import React, { useState, useEffect, useRef } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useParams } from "next/navigation";
import { MovieCard } from "@/components/MovieCard";
import { CreateRoomModal } from "@/components/CreateRoomModal";
import { PasscodeModal } from "@/components/PasscodeModal";
import { GATED_CONFIG } from "@/config/gated-sections";
import { Film, Share2, Radio, Users, Loader2, Lock, ChevronDown, ArrowUpDown, Download, Star, Layers, Flame, Cast, Gauge } from "lucide-react";
import { VodItem, WatchHistoryItem } from "@/lib/types";
import { useOnlineWatcher } from "@/hooks/useOnlineWatcher";
import { DownloadModal } from "@/components/DownloadModal";
import { CastModal, ActiveCastControlBar } from "@/components/CastModal";
import { castManager, ActiveCastState } from "@/lib/cast-manager";
import { useAuthSync } from "@/contexts/AuthSyncContext";

const VideoPlayer = dynamic(() => import("@/components/Player/ArtPlayer"), {
  ssr: false,
  loading: () => (
    <div className="w-full aspect-video rounded-2xl bg-dark-900 flex items-center justify-center border border-white/10 text-gray-400">
      <div className="animate-pulse flex flex-col items-center gap-2">
        <div className="w-8 h-8 rounded-full border-2 border-cyan-500 border-t-transparent animate-spin" />
        <span className="text-xs">加载播放器中...</span>
      </div>
    </div>
  ),
});

function renderPersonLinks(rawText?: string) {
  if (!rawText || !rawText.trim() || rawText.trim() === "未知") {
    return <span className="text-gray-400">未知</span>;
  }
  const names = rawText
    .split(/[,/、|;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (names.length === 0) {
    return <span className="text-gray-400">{rawText}</span>;
  }

  return (
    <span className="inline-flex flex-wrap gap-x-1.5 gap-y-0.5">
      {names.map((name, i) => (
        <React.Fragment key={i}>
          <Link
            href={`/search?q=${encodeURIComponent(name)}`}
            className="text-gray-300 hover:text-cyan-400 hover:underline transition underline-offset-2"
          >
            {name}
          </Link>
          {i < names.length - 1 && <span className="text-gray-600">/</span>}
        </React.Fragment>
      ))}
    </span>
  );
}

// 智能提取剧集/系列IP根名称（去除第X季、第X部、年番、特别篇、罗马数字或后缀）
function extractSeriesBaseName(name: string): string {
  if (!name) return "";
  let clean = name.trim();
  // 过滤常见的方括号前缀如 [国语]、(超清)、【HD】
  clean = clean.replace(/^[\[【(（][^\]】)）]+[\]】)）]\s*/, "");
  // 过滤常见的季数、部数、年番、衍生篇等
  clean = clean
    .replace(/第[0-9一二三四五六七八九十百]+[季部卷篇章期]/g, "")
    .replace(/\b(season|s)\s*[0-9]+/gi, "")
    .replace(/(年番|特别篇|剧场版|电影版|重制版|真人版|动态漫画|动画版|网络版|电视版|番外篇|总集篇|精简版)/g, "")
    .replace(/[:：·\-_—].*$/, "")
    .replace(/\s*([0-9]+|[IVXLCDM]+)$/i, "")
    .trim();
  if (clean.length < 2) return name.slice(0, 4);
  return clean;
}

export default function PlayPage() {
  const params = useParams();
  const id = params?.id as string;

  const [loading, setLoading] = useState(true);
  const [item, setItem] = useState<VodItem | null>(null);
  const [seriesList, setSeriesList] = useState<VodItem[]>([]);
  const [genreList, setGenreList] = useState<VodItem[]>([]);
  const [seriesBaseName, setSeriesBaseName] = useState<string>("");
  const [currentSourceIndex, setCurrentSourceIndex] = useState(0);
  const [currentEpIndex, setCurrentEpIndex] = useState(0);
  const [copied, setCopied] = useState(false);
  const [createRoomOpen, setCreateRoomOpen] = useState(false);
  const [downloadModalOpen, setDownloadModalOpen] = useState(false);
  const [castModalOpen, setCastModalOpen] = useState(false);
  const [castState, setCastState] = useState<ActiveCastState | null>(null);
  const [isGatedLocked, setIsGatedLocked] = useState(false);
  const [passcodeModalOpen, setPasscodeModalOpen] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const { isFavorite, toggleFavorite, autoPlayNext, autoResume } = useAuthSync();
  const favorited = item ? isFavorite(String(item.id)) : false;

  // 新增：自动续播初始进度与提示、选集正反序、剧情简介折叠状态
  const [initialTime, setInitialTime] = useState<number>(0);
  const [historyPrompt, setHistoryPrompt] = useState<{ epName: string; timeText: string } | null>(null);
  const hasRestoredHistoryRef = useRef(false);
  const [isEpReversed, setIsEpReversed] = useState(false);
  const [isContentExpanded, setIsContentExpanded] = useState(false);
  const [isTestingSources, setIsTestingSources] = useState(false);
  const [sourceLatencies, setSourceLatencies] = useState<
    Record<number, { status: "testing" | "ok" | "timeout"; ms?: number }>
  >({});

  // 切换影片时重置线路测速结果
  useEffect(() => {
    setSourceLatencies({});
    setIsTestingSources(false);
  }, [item?.id]);

  // 客户端直连并发测速各播放源首包延迟（真实反映当前用户本地网络速度）
  const handleSpeedTestSources = async () => {
    if (!item?.sources || item.sources.length === 0 || isTestingSources) return;
    setIsTestingSources(true);

    const initial: Record<number, { status: "testing" | "ok" | "timeout"; ms?: number }> = {};
    item.sources.forEach((_, idx) => {
      initial[idx] = { status: "testing" };
    });
    setSourceLatencies(initial);

    await Promise.all(
      item.sources.map(async (src, idx) => {
        const probeEp = src.episodes?.[currentEpIndex] || src.episodes?.[0];
        if (!probeEp?.url) {
          setSourceLatencies((prev) => ({ ...prev, [idx]: { status: "timeout" } }));
          return;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3500);
        const start = performance.now();
        try {
          // 优先使用 no-cors 直接探测目标视频源域名 RTT，避免被 CORS 误判为失败
          await fetch(probeEp.url, {
            method: "GET",
            mode: "no-cors",
            cache: "no-store",
            signal: controller.signal,
          });
          clearTimeout(timer);
          const ms = Math.max(1, Math.round(performance.now() - start));
          setSourceLatencies((prev) => ({ ...prev, [idx]: { status: "ok", ms } }));
        } catch {
          clearTimeout(timer);
          setSourceLatencies((prev) => ({ ...prev, [idx]: { status: "timeout" } }));
        }
      })
    );

    setIsTestingSources(false);
  };

  const onlineStats = useOnlineWatcher({
    pageType: "play",
    targetId: id,
    vodName: item?.name,
    enabled: !!item && !loading && !isGatedLocked,
  });

  // Playback state restoration when opening/closing modal
  const wasPlayingRef = useRef(false);
  const playerRef = useRef<any>(null);

  // 订阅三合一投屏状态（Google Cast / 电视码遥控）
  useEffect(() => {
    const unsub = castManager.subscribe(setCastState);
    return unsub;
  }, []);

  // 电视端一集播完且开启自动连播时，自动切下一集并推送到电视
  useEffect(() => {
    const unsub = castManager.onRemoteEnded(() => {
      if (!autoPlayNext || !item) return;
      const src = item.sources[currentSourceIndex] || item.sources[0];
      if (!src) return;
      const nextIdx = currentEpIndex + 1;
      if (nextIdx < src.episodes.length) {
        const nextEp = src.episodes[nextIdx];
        setInitialTime(0);
        setHistoryPrompt(null);
        setCurrentEpIndex(nextIdx);
        void castManager.loadNewMedia({
          vodId: item.id,
          vodName: item.name,
          episodeName: nextEp.name,
          sourceName: src.sourceName,
          poster: item.banner || item.pic,
          url: nextEp.url,
          currentTime: 0,
          episodeIndex: nextIdx,
          sourceIndex: currentSourceIndex,
        });
      }
    });
    return unsub;
  }, [autoPlayNext, item, currentSourceIndex, currentEpIndex]);

  const loadVodDetail = (pinOverride?: string) => {
    if (!id) return;
    setLoading(true);
    setErrorMsg("");

    const savedPin =
      pinOverride !== undefined
        ? pinOverride
        : typeof window !== "undefined"
        ? localStorage.getItem(GATED_CONFIG.storageKey) || ""
        : "";

    const headers: Record<string, string> = {};
    if (savedPin) {
      headers[GATED_CONFIG.headerKey] = savedPin;
    }

    fetch(`/api/vod?action=detail&id=${id}`, { headers })
      .then(async (res) => {
        if (res.status === 403) {
          setIsGatedLocked(true);
          setPasscodeModalOpen(true);
          setLoading(false);
          return null;
        }
        return res.json();
      })
      .then((data) => {
        if (!data) return;
        if (data.code === 200 && data.data) {
          const vod = data.data;
          setItem(vod);
          setIsGatedLocked(false);
          setPasscodeModalOpen(false);

          // 自动跳转到历史记录/URL参数中对应的集数与播放进度
          if (!hasRestoredHistoryRef.current && vod.sources && vod.sources.length > 0) {
            hasRestoredHistoryRef.current = true;
            let targetSrc = -1;
            let targetEp = -1;
            let targetTime = 0;

            if (typeof window !== "undefined") {
              const urlParams = new URLSearchParams(window.location.search);
              const spSrc = urlParams.get("src");
              const spEp = urlParams.get("ep");
              const spT = urlParams.get("t");
              if (spEp !== null) {
                targetEp = parseInt(spEp, 10);
                targetSrc = spSrc !== null ? parseInt(spSrc, 10) : 0;
                targetTime = spT !== null ? parseInt(spT, 10) : 0;
              } else {
                try {
                  if (autoResume) {
                    const histStr = localStorage.getItem("watch_history") || "[]";
                    const histList: WatchHistoryItem[] = JSON.parse(histStr);
                    const found = histList.find((h) => h.vodId === vod.id && !h.deleted);
                    if (found) {
                      targetSrc = found.sourceIndex ?? 0;
                      targetEp = found.episodeIndex ?? 0;
                      targetTime = found.currentTime ?? 0;
                    }
                  }
                } catch (e) {}
              }
            }

            if (targetEp >= 0) {
              const safeSrc = targetSrc >= 0 && targetSrc < vod.sources.length ? targetSrc : 0;
              const source = vod.sources[safeSrc];
              if (source && targetEp < source.episodes.length) {
                setCurrentSourceIndex(safeSrc);
                setCurrentEpIndex(targetEp);
                if (targetTime > 2) {
                  setInitialTime(targetTime);
                  const mins = Math.floor(targetTime / 60);
                  const secs = targetTime % 60;
                  const timeText = `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
                  setHistoryPrompt({
                    epName: source.episodes[targetEp]?.name || `第${targetEp + 1}集`,
                    timeText,
                  });
                  setTimeout(() => setHistoryPrompt(null), 6000);
                }
              }
            }
          }
        } else if (data.code === 403) {
          setIsGatedLocked(true);
          setPasscodeModalOpen(true);
        } else {
          setErrorMsg(data.msg || "该影视不存在或已被下线");
        }
        setLoading(false);
      })
      .catch((err) => {
        console.error(err);
        setErrorMsg("网络异常，无法加载视频详情");
        setLoading(false);
      });
  };

  useEffect(() => {
    loadVodDetail();
  }, [id]);

  // 根据当前影视动态拉取：1. IP系列/续作精选；2. 同类别热门推荐
  useEffect(() => {
    if (!item?.id || !item?.name) return;

    const baseName = extractSeriesBaseName(item.name);
    setSeriesBaseName(baseName);

    let isMounted = true;

    // 1. 获取系列续作作品
    const fetchSeries = async () => {
      try {
        if (baseName && baseName.length >= 2) {
          const res = await fetch(`/api/vod?wd=${encodeURIComponent(baseName)}&limit=24`);
          const data = await res.json();
          if (isMounted && data?.list) {
            // 过滤当前作品，且名称中包含基准IP名
            const filtered = data.list.filter(
              (x: VodItem) =>
                String(x.id) !== String(item.id) &&
                x.name.toLowerCase().includes(baseName.toLowerCase())
            );
            // 优先同类型排序（例如同样是动漫、同样是电视剧）
            filtered.sort((a: VodItem, b: VodItem) => {
              const aSame = a.type_name === item.type_name ? 1 : 0;
              const bSame = b.type_name === item.type_name ? 1 : 0;
              return bSame - aSame;
            });
            setSeriesList(filtered.slice(0, 10));
          }
        } else {
          setSeriesList([]);
        }
      } catch (err) {
        console.error("加载系列作品失败:", err);
      }
    };

    // 2. 获取同类热门推荐
    const fetchGenre = async () => {
      try {
        const typeParam = item.type_name ? `type=${encodeURIComponent(item.type_name)}` : `type=电影`;
        const subTypeParam = item.sub_type ? `&sub_type=${encodeURIComponent(item.sub_type)}` : "";
        const res = await fetch(`/api/vod?${typeParam}${subTypeParam}&sort=hot&limit=20`);
        const data = await res.json();
        if (isMounted && data?.list) {
          // 过滤掉当前作品以及系列作品中已有的作品
          const filtered = data.list.filter(
            (x: VodItem) =>
              String(x.id) !== String(item.id) &&
              !(baseName && baseName.length >= 2 && x.name.toLowerCase().includes(baseName.toLowerCase()))
          );
          setGenreList(filtered.slice(0, 10));
        }
      } catch (err) {
        console.error("加载同类推荐失败:", err);
      }
    };

    fetchSeries();
    fetchGenre();

    return () => {
      isMounted = false;
    };
  }, [item?.id, item?.name, item?.type_name, item?.sub_type]);

  // 离开页面或路由切换时，确保停止视频播放并释放媒体资源
  useEffect(() => {
    return () => {
      const player = playerRef.current || (typeof window !== "undefined" ? (window as any).__4kvm_player__ : null);
      if (player) {
        try {
          player.pause();
          if (player.video) {
            player.video.pause();
            player.video.removeAttribute("src");
            player.video.load();
          }
        } catch (e) {}
      }
    };
  }, []);

  if (isGatedLocked) {
    return (
      <>
        <div className="py-32 flex flex-col items-center justify-center gap-4 text-center px-4">
          <div className="w-16 h-16 rounded-2xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400 shadow-xl shadow-amber-500/5">
            <Lock className="w-8 h-8" />
          </div>
          <h2 className="text-xl font-bold text-white">此内容属于【特约专区】受限板块</h2>
          <p className="text-sm text-gray-400 max-w-md">
            当前视频已开启专区访问保护，请输入访问口令后解锁观看。
          </p>
          <div className="flex items-center gap-3 mt-3">
            <button
              onClick={() => setPasscodeModalOpen(true)}
              className="px-6 py-2.5 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-black font-bold text-sm shadow-lg shadow-cyan-500/20 transition cursor-pointer"
            >
              输入口令解锁
            </button>
            <Link
              href="/"
              className="px-5 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-gray-300 text-sm font-medium transition"
            >
              返回首页
            </Link>
          </div>
        </div>

        <PasscodeModal
          isOpen={passcodeModalOpen}
          onClose={() => setPasscodeModalOpen(false)}
          onSuccess={(pin) => {
            setPasscodeModalOpen(false);
            loadVodDetail(pin);
          }}
          onUnlock={(pin) => {
            setPasscodeModalOpen(false);
            loadVodDetail(pin);
          }}
        />
      </>
    );
  }

  if (errorMsg) {
    return (
      <div className="py-36 flex flex-col items-center justify-center gap-3 text-gray-400 text-center px-4">
        <p className="text-base text-gray-300">{errorMsg}</p>
        <Link href="/" className="text-sm text-cyan-400 hover:underline">
          返回主页探索更多影视
        </Link>
      </div>
    );
  }

  if (loading || !item) {
    return (
      <div className="py-40 flex flex-col items-center justify-center gap-3 text-gray-400">
        <Loader2 className="w-10 h-10 text-cyan-400 animate-spin" />
        <span className="text-sm">正在加载视频播放流与剧集列表...</span>
      </div>
    );
  }

  const currentSource = item.sources[currentSourceIndex] || item.sources[0] || { sourceName: "默认线路", episodes: [] };
  const currentEpisode = currentSource.episodes[currentEpIndex] || currentSource.episodes[0] || { name: "正片", url: "" };

  const saveWatchHistory = (
    srcIdx: number,
    epIdx: number,
    currentTime = 0,
    duration = 0
  ) => {
    if (typeof window === "undefined" || !item) return;
    try {
      const src = item.sources[srcIdx] || item.sources[0];
      const ep = src?.episodes[epIdx] || src?.episodes[0];
      const historyStr = localStorage.getItem("watch_history") || "[]";
      let list: WatchHistoryItem[] = JSON.parse(historyStr);
      list = list.filter((h) => h.vodId !== item.id);
      list.unshift({
        vodId: item.id,
        vodName: item.name,
        vodPic: item.pic,
        sourceIndex: srcIdx,
        episodeIndex: epIdx,
        episodeName: ep?.name || `第${epIdx + 1}集`,
        currentTime: Math.floor(currentTime),
        duration: Math.floor(duration),
        timestamp: Date.now(),
      });
      localStorage.setItem("watch_history", JSON.stringify(list.slice(0, 30)));
      window.dispatchEvent(
        new CustomEvent("4kvm-sync-updated", { detail: { syncRemote: true } }),
      );
    } catch (e) {
      console.error(e);
    }
  };

  const handleEpisodeChange = (newEpIndex: number) => {
    if (newEpIndex === currentEpIndex) return;
    setInitialTime(0);
    setHistoryPrompt(null);
    setCurrentEpIndex(newEpIndex);
    saveWatchHistory(currentSourceIndex, newEpIndex, 0, 0);

    // 若当前正在投屏，同步将新选集推送到电视并暂停本地播放器
    if (castManager.getState() && item) {
      const targetEp = currentSource.episodes[newEpIndex];
      if (targetEp) {
        void castManager.loadNewMedia({
          vodId: item.id,
          vodName: item.name,
          episodeName: targetEp.name,
          sourceName: currentSource.sourceName,
          poster: item.banner || item.pic,
          url: targetEp.url,
          currentTime: 0,
          episodeIndex: newEpIndex,
          sourceIndex: currentSourceIndex,
        });
        setTimeout(() => {
          playerRef.current?.pause?.();
        }, 400);
      }
    }

    if (typeof window !== "undefined") {
      const newUrl = new URL(window.location.href);
      newUrl.searchParams.set("ep", String(newEpIndex));
      newUrl.searchParams.set("src", String(currentSourceIndex));
      newUrl.searchParams.delete("t");
      window.history.replaceState(null, "", newUrl.toString());
    }
  };

  const handleSourceChange = (newSrcIndex: number) => {
    if (newSrcIndex === currentSourceIndex) return;
    setInitialTime(0);
    setHistoryPrompt(null);
    setCurrentSourceIndex(newSrcIndex);

    const targetSrc = item?.sources[newSrcIndex];
    let nextEpIndex = currentEpIndex;
    if (targetSrc && currentEpIndex >= targetSrc.episodes.length) {
      nextEpIndex = 0;
      setCurrentEpIndex(0);
    }

    saveWatchHistory(newSrcIndex, nextEpIndex, 0, 0);

    // 若当前正在投屏，同步将新线路推送到电视并保留当前播放进度
    if (castManager.getState() && item && targetSrc) {
      const targetEp = targetSrc.episodes[nextEpIndex];
      if (targetEp) {
        const curCastTime = castManager.getState()?.currentTime || 0;
        void castManager.loadNewMedia({
          vodId: item.id,
          vodName: item.name,
          episodeName: targetEp.name,
          sourceName: targetSrc.sourceName,
          poster: item.banner || item.pic,
          url: targetEp.url,
          currentTime: curCastTime,
          episodeIndex: nextEpIndex,
          sourceIndex: newSrcIndex,
        });
        setTimeout(() => {
          playerRef.current?.pause?.();
        }, 400);
      }
    }

    if (typeof window !== "undefined") {
      const newUrl = new URL(window.location.href);
      newUrl.searchParams.set("ep", String(nextEpIndex));
      newUrl.searchParams.set("src", String(newSrcIndex));
      newUrl.searchParams.delete("t");
      window.history.replaceState(null, "", newUrl.toString());
    }
  };

  const handleTimeUpdate = (currentTime: number, duration: number) => {
    if (typeof window === "undefined" || currentTime <= 2) return;
    saveWatchHistory(currentSourceIndex, currentEpIndex, currentTime, duration);
  };

  const handleShare = () => {
    if (typeof window !== "undefined") {
      const shareUrl = new URL(window.location.href);
      shareUrl.searchParams.set("ep", String(currentEpIndex));
      shareUrl.searchParams.set("src", String(currentSourceIndex));
      const player = playerRef.current || (window as any).__4kvm_player__;
      const curTime = player ? Math.floor(player.currentTime || 0) : 0;
      if (curTime > 5) {
        shareUrl.searchParams.set("t", String(curTime));
      } else {
        shareUrl.searchParams.delete("t");
      }
      navigator.clipboard.writeText(shareUrl.toString());
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  // 1. Pause video when opening room modal, and record playing state
  const handleOpenCreateRoom = () => {
    const player = playerRef.current || (typeof window !== "undefined" ? (window as any).__4kvm_player__ : null);
    if (player) {
      if (player.playing) {
        wasPlayingRef.current = true;
        player.pause();
      } else {
        wasPlayingRef.current = false;
      }
    }
    setCreateRoomOpen(true);
  };

  // 2. Resume video if it was playing before when room modal is closed
  const handleCloseCreateRoom = () => {
    setCreateRoomOpen(false);
    const player = playerRef.current || (typeof window !== "undefined" ? (window as any).__4kvm_player__ : null);
    if (player && wasPlayingRef.current) {
      player.play().catch(() => {});
      wasPlayingRef.current = false;
    }
  };

  // 3. Pause video when opening download modal, and record playing state
  const handleOpenDownloadModal = () => {
    const player = playerRef.current || (typeof window !== "undefined" ? (window as any).__4kvm_player__ : null);
    if (player) {
      if (player.playing) {
        wasPlayingRef.current = true;
        player.pause();
      } else {
        wasPlayingRef.current = false;
      }
    }
    setDownloadModalOpen(true);
  };

  // 4. Resume video if it was playing before when download modal is closed
  const handleCloseDownloadModal = () => {
    setDownloadModalOpen(false);
    const player = playerRef.current || (typeof window !== "undefined" ? (window as any).__4kvm_player__ : null);
    if (player && wasPlayingRef.current) {
      player.play().catch(() => {});
      wasPlayingRef.current = false;
    }
  };

  return (
    <div className="space-y-8 sm:space-y-12">
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 sm:gap-6 lg:gap-8">
        <div className="lg:col-span-2 min-w-0 space-y-4 sm:space-y-5">
          {historyPrompt && (
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 sm:px-4 py-2.5 sm:py-3 rounded-2xl bg-cyan-500/10 border border-cyan-500/30 text-xs text-cyan-300 shadow-[0_0_25px_rgba(6,182,212,0.15)] backdrop-blur-md">
              <span className="flex items-center gap-2 min-w-0 flex-1">
                <span className="w-2 h-2 rounded-full bg-cyan-400 animate-ping shrink-0" />
                <span className="leading-snug break-words">已为您自动定位至上次观看的【<strong className="text-white font-bold">{historyPrompt.epName}</strong>】({historyPrompt.timeText})</span>
              </span>
              <div className="flex items-center gap-2.5 shrink-0 ml-auto">
                <button
                  type="button"
                  onClick={() => {
                    setHistoryPrompt(null);
                    setInitialTime(0);
                    if (playerRef.current) {
                      playerRef.current.currentTime = 0;
                    }
                    saveWatchHistory(currentSourceIndex, currentEpIndex, 0, 0);
                    if (typeof window !== "undefined") {
                      const newUrl = new URL(window.location.href);
                      newUrl.searchParams.delete("t");
                      window.history.replaceState(null, "", newUrl.toString());
                    }
                  }}
                  className="hover:text-white underline underline-offset-2 cursor-pointer font-medium whitespace-nowrap"
                >
                  从头播放
                </button>
                <button
                  type="button"
                  onClick={() => setHistoryPrompt(null)}
                  className="text-gray-400 hover:text-white cursor-pointer px-1.5 py-0.5 rounded-md hover:bg-white/10 shrink-0"
                >
                  ✕
                </button>
              </div>
            </div>
          )}

          {/* 正在投屏时显示的实时电视遥控控制条 */}
          {castState && (
            <ActiveCastControlBar
              castState={castState}
              canPrevEpisode={currentEpIndex > 0}
              canNextEpisode={currentEpIndex < currentSource.episodes.length - 1}
              onPrevEpisode={() => handleEpisodeChange(currentEpIndex - 1)}
              onNextEpisode={() => handleEpisodeChange(currentEpIndex + 1)}
              onOpenCastModal={() => setCastModalOpen(true)}
            />
          )}

          {/* Video Player Container with Ambient Backlight Reflection */}
          <div className="relative rounded-2xl sm:rounded-3xl overflow-visible group/player">
            <div className="ambient-backlight" />
            <div className="relative rounded-2xl sm:rounded-3xl overflow-hidden border border-white/10 shadow-[0_20px_60px_-15px_rgba(0,0,0,0.9)] bg-black z-10 player-container-wrapper">
              <VideoPlayer
                url={currentEpisode.url}
                title={`${item.name} - ${currentEpisode.name}`}
                poster={item.banner || item.pic}
                initialTime={initialTime}
                isCasting={Boolean(castState)}
                onCastClick={() => setCastModalOpen(true)}
                getInstance={(art) => {
                  playerRef.current = art;
                }}
                onEnded={() => {
                  if (autoPlayNext && currentEpIndex < currentSource.episodes.length - 1) {
                    handleEpisodeChange(currentEpIndex + 1);
                  }
                }}
                onTimeUpdate={handleTimeUpdate}
              />
            </div>
          </div>

          {/* Main Info Glass Panel */}
          <div className="p-4 sm:p-6 lg:p-8 rounded-2xl sm:rounded-3xl bg-[#0c0f18]/80 backdrop-blur-2xl border border-white/[0.08] shadow-2xl space-y-4 sm:space-y-5">
            <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-4">
              <div className="min-w-0">
                <h1 className="font-display text-xl sm:text-3xl lg:text-4xl font-black text-white tracking-tight flex flex-wrap items-center gap-2 sm:gap-3">
                  <span className="break-words">{item.name}</span>
                  <span className="text-xs sm:text-sm font-bold text-cyan-400 px-2.5 sm:px-3 py-0.5 sm:py-1 rounded-full bg-cyan-400/10 border border-cyan-400/25 shrink-0 shadow-sm">
                    {currentEpisode.name}
                  </span>
                </h1>
                <p className="text-xs text-gray-400 mt-2 font-medium leading-relaxed break-words">
                  {item.year} · {item.area} · {item.lang} · {item.type_name} · 当前线路：<span className="text-gray-200 font-semibold">{currentSource.sourceName}</span>
                </p>
                <div className="flex items-center gap-2 mt-2.5">
                  <div className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-1 max-w-full px-3 py-1 rounded-full bg-cyan-500/10 border border-cyan-500/20 text-xs text-cyan-300 shadow-sm select-none">
                    <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse shrink-0" />
                    <span className="font-bold text-white whitespace-nowrap">
                      🔥 {onlineStats.currentTargetOnline}
                    </span>
                    <span className="text-cyan-400/90 font-medium whitespace-nowrap">人正在观影</span>
                    <span className="text-white/20 mx-0.5">·</span>
                    <span className="text-gray-400 whitespace-nowrap">
                      全站 <strong className="text-white font-semibold">{onlineStats.totalOnline}</strong> 人在线
                    </span>
                  </div>
                </div>
              </div>

              {/* Action Buttons with Tactile Elevation - Balanced 4+1 mobile grid, single row on sm+ */}
              <div className="grid grid-cols-4 sm:flex sm:flex-wrap items-center gap-2 sm:gap-2.5 w-full sm:w-auto">
                {/* Watch Party Button (Primary CTA: full-width hero row on mobile, inline on sm+) */}
                <button
                  type="button"
                  onClick={handleOpenCreateRoom}
                  className="col-span-4 sm:col-span-1 sm:order-4 px-4 py-2.5 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-600 hover:from-cyan-400 hover:to-blue-500 text-xs font-black text-dark-950 flex items-center justify-center gap-1.5 transition-all shadow-[0_4px_20px_rgba(6,182,212,0.3)] active:scale-95 cursor-pointer whitespace-nowrap"
                >
                  <Users className="w-4 h-4 shrink-0" />
                  <span>邀请好友一起看</span>
                </button>

                {/* Favorite Button */}
                <button
                  type="button"
                  onClick={() => {
                    if (!item) return;
                    toggleFavorite({
                      id: String(item.id),
                      name: item.name,
                      pic: item.pic,
                      remarks: item.remarks,
                      rating: item.rating,
                      type_name: item.type_name,
                      year: item.year,
                    });
                  }}
                  className={`sm:order-1 px-2 sm:px-3.5 py-2.5 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition-all border active:scale-95 cursor-pointer whitespace-nowrap ${
                    favorited
                      ? "bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border-amber-500/40 shadow-[0_0_15px_rgba(245,158,11,0.2)]"
                      : "bg-white/[0.06] hover:bg-white/[0.12] text-gray-200 border-white/10"
                  }`}
                  title={favorited ? "点击取消收藏" : "收藏该影片并多端同步"}
                >
                  <Star
                    className={`w-4 h-4 shrink-0 ${
                      favorited ? "fill-amber-400 text-amber-400" : "text-amber-400"
                    }`}
                  />
                  <span>{favorited ? "已收藏" : "收藏"}</span>
                </button>

                {/* Cast to TV Button (3-in-1: Google Cast / AirPlay / TV Code) */}
                <button
                  type="button"
                  onClick={() => setCastModalOpen(true)}
                  className={`sm:order-2 px-2 sm:px-3.5 py-2.5 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-all border active:scale-95 cursor-pointer whitespace-nowrap ${
                    castState
                      ? "bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border-emerald-400/45 shadow-[0_0_15px_rgba(16,185,129,0.25)]"
                      : "bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 border-emerald-500/30"
                  }`}
                  title="投屏到电视 (支持 Google Cast / Apple AirPlay / 万能电视码)"
                >
                  <Cast className={`w-4 h-4 shrink-0 ${castState ? "animate-pulse" : ""}`} />
                  <span>{castState ? "投屏中" : "投屏"}</span>
                </button>

                {/* Download Button */}
                <button
                  type="button"
                  onClick={handleOpenDownloadModal}
                  className="sm:order-3 px-2 sm:px-4 py-2.5 rounded-xl bg-cyan-500/15 hover:bg-cyan-500/25 text-xs font-bold text-cyan-300 hover:text-cyan-200 flex items-center justify-center gap-1.5 transition-all border border-cyan-500/35 hover:border-cyan-500/50 shadow-sm cursor-pointer active:scale-95 whitespace-nowrap"
                  title="离线下载当前视频或全集"
                >
                  <Download className="w-4 h-4 text-cyan-400 shrink-0" />
                  <span>下载</span>
                </button>

                {/* Share Button */}
                <button
                  type="button"
                  onClick={handleShare}
                  className="sm:order-5 px-2 sm:px-3.5 py-2.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] text-xs font-semibold text-gray-200 flex items-center justify-center gap-1.5 transition border border-white/10 active:scale-95 cursor-pointer whitespace-nowrap"
                >
                  <Share2 className="w-4 h-4 text-cyan-400 shrink-0" />
                  <span className="sm:hidden">{copied ? "已复制" : "分享"}</span>
                  <span className="hidden sm:inline">{copied ? "已复制链接" : "分享"}</span>
                </button>
              </div>
            </div>

            <div className="flex flex-wrap gap-2 pt-3 border-t border-white/[0.06]">
              {item.tags.map((t, idx) => (
                <span key={idx} className="px-3 py-1 rounded-lg bg-white/[0.04] text-xs text-gray-300 border border-white/[0.06] font-medium">
                  #{t}
                </span>
              ))}
            </div>

            {/* 剧情简介：自适应展开全部与折叠 */}
            {(() => {
              const cleanContent = item.content
                ? item.content.replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").trim()
                : "暂无剧情简介";
              const isLongContent = cleanContent.length > 130;
              return (
                <div className="text-sm text-gray-300/90 leading-relaxed bg-[#07090f]/60 p-4 sm:p-5 rounded-2xl border border-white/[0.05] space-y-2">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-bold text-gray-400">剧情故事梗概：</p>
                    {isLongContent && (
                      <button
                        type="button"
                        onClick={() => setIsContentExpanded((prev) => !prev)}
                        className="text-xs text-cyan-400 hover:text-cyan-300 flex items-center gap-1 transition cursor-pointer select-none font-semibold"
                      >
                        <span>{isContentExpanded ? "收起简介" : "展开全部"}</span>
                        <ChevronDown
                          className={`w-3.5 h-3.5 transition-transform duration-200 ${
                            isContentExpanded ? "rotate-180" : ""
                          }`}
                        />
                      </button>
                    )}
                  </div>
                  <p className={`transition-all duration-300 ${!isContentExpanded && isLongContent ? "line-clamp-3" : ""}`}>
                    {cleanContent}
                  </p>
                </div>
              );
            })()}

            {/* 导演与主演 */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs text-gray-400 pt-2 border-t border-white/[0.06]">
              <div className="flex items-start gap-1.5">
                <span className="text-gray-500 font-medium shrink-0">导演：</span>
                {renderPersonLinks(item.director)}
              </div>
              <div className="flex items-start gap-1.5">
                <span className="text-gray-500 font-medium shrink-0">主演：</span>
                {renderPersonLinks(item.actor)}
              </div>
            </div>
          </div>
        </div>

        {/* Right Rail: Cyber-Console Episode Selector & Source Switcher */}
        <div className="min-w-0 space-y-6">
          <div className="p-4 sm:p-6 rounded-2xl sm:rounded-3xl bg-[#0c0f18]/80 backdrop-blur-2xl border border-white/[0.08] shadow-2xl space-y-5">
            <div>
              <div className="flex items-center justify-between gap-2 mb-3">
                <div className="flex items-center gap-2 text-xs font-bold text-gray-400">
                  <Radio className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                  <span>切换播放源专线</span>
                </div>
                {item.sources.length > 1 && (
                  <button
                    type="button"
                    onClick={handleSpeedTestSources}
                    disabled={isTestingSources}
                    className="px-2.5 py-1 rounded-lg bg-white/[0.05] hover:bg-cyan-500/15 text-[11px] font-bold text-cyan-300 border border-white/[0.08] hover:border-cyan-500/35 flex items-center gap-1 transition cursor-pointer active:scale-95 disabled:opacity-60"
                    title="从您的当前网络并发探测各线路延迟"
                  >
                    {isTestingSources ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <Gauge className="w-3 h-3" />
                    )}
                    <span>{isTestingSources ? "测速中..." : "一键测速"}</span>
                  </button>
                )}
              </div>
              <div className="flex flex-col gap-2">
                {(() => {
                  let fastestIdx = -1;
                  let fastestMs = Infinity;
                  for (const [k, v] of Object.entries(sourceLatencies)) {
                    if (v.status === "ok" && typeof v.ms === "number" && v.ms < fastestMs) {
                      fastestMs = v.ms;
                      fastestIdx = Number(k);
                    }
                  }

                  return item.sources.map((src, idx) => {
                    const isCurrent = idx === currentSourceIndex;
                    const lat = sourceLatencies[idx];
                    const isFastest = fastestIdx === idx && lat?.status === "ok";
                    return (
                      <button
                        key={idx}
                        onClick={() => handleSourceChange(idx)}
                        className={`w-full py-2.5 px-3.5 rounded-xl text-xs font-bold flex items-center justify-between gap-2 transition-all duration-200 cursor-pointer active:scale-98 ${
                          isCurrent
                            ? "bg-cyan-500/20 border border-cyan-400/40 text-cyan-300 shadow-[0_0_15px_rgba(6,182,212,0.2)]"
                            : "bg-white/[0.04] hover:bg-white/[0.08] text-gray-300 border border-white/[0.06]"
                        }`}
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          {isCurrent && <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 animate-ping shrink-0" />}
                          <span className="truncate">{src.sourceName}</span>
                          {isFastest && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-400/35 shrink-0">
                              最快
                            </span>
                          )}
                        </span>
                        <span className="flex items-center gap-2 shrink-0 whitespace-nowrap font-mono">
                          {lat?.status === "testing" && (
                            <Loader2 className="w-3 h-3 animate-spin text-gray-400" />
                          )}
                          {lat?.status === "ok" && typeof lat.ms === "number" && (
                            <span
                              className={`text-[10px] px-1.5 py-0.5 rounded border ${
                                lat.ms < 300
                                  ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
                                  : lat.ms < 800
                                  ? "bg-amber-500/15 text-amber-300 border-amber-500/30"
                                  : "bg-rose-500/15 text-rose-300 border-rose-500/30"
                              }`}
                            >
                              {lat.ms}ms
                            </span>
                          )}
                          {lat?.status === "timeout" && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-300 border border-rose-500/30">
                              超时
                            </span>
                          )}
                          <span className="text-[11px] opacity-70">共 {src.episodes.length} 集</span>
                        </span>
                      </button>
                    );
                  });
                })()}
              </div>
            </div>

            <div className="flex items-center justify-between pt-4 border-t border-white/[0.08]">
              <h2 className="font-display text-sm font-black text-white flex items-center gap-2">
                <Film className="w-4 h-4 text-cyan-400" />
                <span>剧集全集选集</span>
              </h2>
              <div className="flex items-center gap-2">
                <span className="text-xs text-gray-400 font-mono">
                  {currentSource.episodes.length} 集
                </span>
                {currentSource.episodes.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setIsEpReversed((prev) => !prev)}
                    className="px-2.5 py-1 rounded-lg bg-white/[0.05] hover:bg-cyan-500/20 text-xs text-gray-300 hover:text-cyan-300 flex items-center gap-1 transition border border-white/[0.06] cursor-pointer active:scale-95"
                    title={isEpReversed ? "当前倒序，点击切换为正序" : "当前正序，点击切换为倒序"}
                  >
                    <ArrowUpDown className="w-3 h-3 text-cyan-400" />
                    <span className="font-bold">{isEpReversed ? "倒序" : "正序"}</span>
                  </button>
                )}
              </div>
            </div>

            {/* Episode Selector Buttons */}
            <div className="grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-3 gap-2 sm:gap-2.5 max-h-[380px] overflow-y-auto p-0.5 pr-1">
              {(isEpReversed
                ? currentSource.episodes.map((ep, idx) => ({ ep, idx })).reverse()
                : currentSource.episodes.map((ep, idx) => ({ ep, idx }))
              ).map(({ ep, idx }) => {
                const isActive = idx === currentEpIndex;
                return (
                  <button
                    key={idx}
                    onClick={() => handleEpisodeChange(idx)}
                    title={ep.name}
                    className={`py-2.5 sm:py-3 px-2 rounded-xl text-xs font-black transition-all duration-200 flex items-center justify-center text-center cursor-pointer active:scale-95 min-w-0 ${
                      isActive
                        ? "bg-gradient-to-r from-cyan-400 via-cyan-500 to-blue-500 text-dark-950 shadow-[0_0_16px_rgba(6,182,212,0.4)] ring-1 ring-cyan-300/60"
                        : "bg-white/[0.04] hover:bg-white/[0.08] text-gray-300 hover:text-white border border-white/[0.06] hover:border-cyan-500/30"
                    }`}
                  >
                    <span className="truncate">{ep.name}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* 系列续作 / 联动作品推荐 */}
      {seriesList.length > 0 && (
        <section className="space-y-4 pt-8 border-t border-white/10">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-1.5 h-5 bg-gradient-to-b from-cyan-400 to-blue-500 rounded-full shrink-0" />
              <Layers className="w-5 h-5 text-cyan-400 shrink-0" />
              <h2 className="text-base sm:text-lg font-bold text-white truncate">
                《{seriesBaseName}》系列作品 & 续作精选
              </h2>
            </div>
            <span className="text-xs text-cyan-400/80 bg-cyan-950/40 border border-cyan-500/20 px-2.5 py-0.5 rounded-full font-mono shrink-0 whitespace-nowrap">
              共 {seriesList.length} 部相关作品
            </span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3 sm:gap-4">
            {seriesList.map((rec) => (
              <MovieCard key={rec.id} item={rec} />
            ))}
          </div>
        </section>
      )}

      {/* 同类热门推荐 */}
      {genreList.length > 0 && (
        <section className={`space-y-4 ${seriesList.length > 0 ? "pt-6" : "pt-8 border-t border-white/10"}`}>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-1.5 h-5 bg-gradient-to-b from-amber-400 to-orange-500 rounded-full shrink-0" />
              <Flame className="w-5 h-5 text-amber-400 shrink-0" />
              <h2 className="text-base sm:text-lg font-bold text-white truncate">
                同类热门{item?.sub_type ? ` · ${item.sub_type}` : item?.type_name ? ` · ${item.type_name}` : ""}推荐
              </h2>
            </div>
            <Link
              href={`/search?type=${encodeURIComponent(item?.type_name || "全部")}`}
              className="text-xs text-gray-400 hover:text-cyan-400 transition shrink-0 whitespace-nowrap"
            >
              查看更多 &gt;
            </Link>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3 sm:gap-4">
            {genreList.map((rec) => (
              <MovieCard key={rec.id} item={rec} />
            ))}
          </div>
        </section>
      )}

      {/* Modal with auto pause/resume */}
      <CreateRoomModal
        vodItem={item}
        initialSourceIndex={currentSourceIndex}
        initialEpisodeIndex={currentEpIndex}
        isOpen={createRoomOpen}
        onClose={handleCloseCreateRoom}
      />

      {/* 离线视频下载中心模态框 */}
      <DownloadModal
        isOpen={downloadModalOpen}
        onClose={handleCloseDownloadModal}
        vodId={item.id}
        vodName={item.name}
        typeName={item.type_name}
        cover={item.pic}
        sources={item.sources}
        currentSourceIndex={currentSourceIndex}
        currentEpIndex={currentEpIndex}
        onSelectEpisode={(epIdx) => handleEpisodeChange(epIdx)}
        onSelectSource={(srcIdx) => handleSourceChange(srcIdx)}
      />

      {/* 三合一无线投屏弹窗 (Google Cast / Apple AirPlay / 万能电视码 /tv) */}
      <CastModal
        isOpen={castModalOpen}
        onClose={() => setCastModalOpen(false)}
        media={{
          vodId: item.id,
          vodName: item.name,
          episodeName: currentEpisode.name,
          sourceName: currentSource.sourceName,
          poster: item.banner || item.pic,
          url: currentEpisode.url,
          currentTime: playerRef.current?.currentTime || 0,
          episodeIndex: currentEpIndex,
          sourceIndex: currentSourceIndex,
        }}
        getVideoElement={() => {
          const art = playerRef.current || (typeof window !== "undefined" ? (window as any).__4kvm_player__ : null);
          return (art?.video as HTMLVideoElement | null) || null;
        }}
        getArtInstance={() =>
          playerRef.current || (typeof window !== "undefined" ? (window as any).__4kvm_player__ : null)
        }
        onCastStarted={() => {
          const art = playerRef.current || (typeof window !== "undefined" ? (window as any).__4kvm_player__ : null);
          try {
            art?.pause?.();
          } catch {}
        }}
      />
    </div>
  );
}
