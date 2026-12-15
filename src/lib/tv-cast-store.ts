/**
 * 4KVM TV 跨屏投屏内存状态与 SSE 事件总线 (In-Memory TV Cast Store)
 *
 * 类似 YouTube "使用电视代码连接" 架构：
 * - 电视端打开 /tv 自动申请一个 4 位数字投屏码，并建立 SSE 长连接接收播放指令
 * - 手机 / PC 播放页输入投屏码连接后，直接推送 M3U8 片源与遥控指令（播放/暂停/进度/音量/换集）
 * - 电视端定期通过 SSE 回传实时播放进度与状态，实现双向低延迟遥控体验
 */

export interface TvMediaPayload {
  vodId?: string;
  vodName: string;
  episodeName: string;
  sourceName?: string;
  poster?: string;
  url: string;
  currentTime: number;
  isPlaying: boolean;
  episodeIndex?: number;
  sourceIndex?: number;
}

export interface TvPlaybackStatus {
  currentTime: number;
  duration: number;
  isPlaying: boolean;
  volume: number;
  muted: boolean;
  updatedAt: number;
}

export interface TvSessionSnapshot {
  code: string;
  createdAt: number;
  lastActiveAt: number;
  tvConnected: boolean;
  controllerCount: number;
  media: TvMediaPayload | null;
  status: TvPlaybackStatus;
}

type Listener = (event: any) => void;

interface InternalTvSession extends TvSessionSnapshot {
  tvListeners: Set<Listener>;
  controllerListeners: Set<Listener>;
}

const SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 6 小时无活动自动回收

const globalForTvCast = globalThis as unknown as {
  __4kvm_tv_cast_sessions__?: Map<string, InternalTvSession>;
  __4kvm_tv_cast_cleaner__?: NodeJS.Timeout;
};

const sessions: Map<string, InternalTvSession> =
  globalForTvCast.__4kvm_tv_cast_sessions__ ||
  (globalForTvCast.__4kvm_tv_cast_sessions__ = new Map());

if (!globalForTvCast.__4kvm_tv_cast_cleaner__) {
  globalForTvCast.__4kvm_tv_cast_cleaner__ = setInterval(() => {
    const now = Date.now();
    for (const [code, s] of sessions.entries()) {
      const noClients = s.tvListeners.size === 0 && s.controllerListeners.size === 0;
      if (noClients && now - s.lastActiveAt > SESSION_TTL_MS) {
        sessions.delete(code);
      }
    }
  }, 5 * 60 * 1000);
  if (typeof globalForTvCast.__4kvm_tv_cast_cleaner__.unref === "function") {
    globalForTvCast.__4kvm_tv_cast_cleaner__.unref();
  }
}

export function normalizeTvCode(raw: string | null | undefined): string {
  return String(raw || "")
    .replace(/\D/g, "")
    .slice(0, 6);
}

function generateUniqueCode(): string {
  for (let i = 0; i < 60; i++) {
    const code = String(Math.floor(1000 + Math.random() * 9000));
    if (!sessions.has(code)) return code;
  }
  return String(Math.floor(100000 + Math.random() * 900000));
}

function toSnapshot(s: InternalTvSession): TvSessionSnapshot {
  return {
    code: s.code,
    createdAt: s.createdAt,
    lastActiveAt: s.lastActiveAt,
    tvConnected: s.tvListeners.size > 0,
    controllerCount: s.controllerListeners.size,
    media: s.media,
    status: s.status,
  };
}

function broadcast(set: Set<Listener>, payload: any) {
  for (const fn of set) {
    try {
      fn(payload);
    } catch {}
  }
}

export function createOrReuseTvSession(preferredCode?: string): TvSessionSnapshot {
  const clean = normalizeTvCode(preferredCode);
  const now = Date.now();

  if (clean && clean.length >= 4 && sessions.has(clean)) {
    const existing = sessions.get(clean)!;
    existing.lastActiveAt = now;
    return toSnapshot(existing);
  }

  const code = clean && clean.length === 4 && !sessions.has(clean) ? clean : generateUniqueCode();
  const created: InternalTvSession = {
    code,
    createdAt: now,
    lastActiveAt: now,
    tvConnected: false,
    controllerCount: 0,
    media: null,
    status: {
      currentTime: 0,
      duration: 0,
      isPlaying: false,
      volume: 0.85,
      muted: false,
      updatedAt: now,
    },
    tvListeners: new Set(),
    controllerListeners: new Set(),
  };

  sessions.set(code, created);
  return toSnapshot(created);
}

export function getTvSession(rawCode: string): TvSessionSnapshot | null {
  const code = normalizeTvCode(rawCode);
  const s = sessions.get(code);
  if (!s) return null;
  return toSnapshot(s);
}

export function subscribeTvSession(
  rawCode: string,
  role: "tv" | "controller",
  listener: Listener
): (() => void) | null {
  const code = normalizeTvCode(rawCode);
  const s = sessions.get(code);
  if (!s) return null;

  s.lastActiveAt = Date.now();
  const targetSet = role === "tv" ? s.tvListeners : s.controllerListeners;
  targetSet.add(listener);

  // 立即向新连接下发完整快照
  listener({ type: "state", session: toSnapshot(s) });

  // 通知对端连接状态变更
  if (role === "tv") {
    broadcast(s.controllerListeners, {
      type: "presence",
      tvConnected: s.tvListeners.size > 0,
      controllerCount: s.controllerListeners.size,
    });
  } else {
    broadcast(s.tvListeners, {
      type: "presence",
      tvConnected: s.tvListeners.size > 0,
      controllerCount: s.controllerListeners.size,
    });
  }

  return () => {
    targetSet.delete(listener);
    s.lastActiveAt = Date.now();
    if (role === "tv") {
      broadcast(s.controllerListeners, {
        type: "presence",
        tvConnected: s.tvListeners.size > 0,
        controllerCount: s.controllerListeners.size,
      });
    } else {
      broadcast(s.tvListeners, {
        type: "presence",
        tvConnected: s.tvListeners.size > 0,
        controllerCount: s.controllerListeners.size,
      });
    }
  };
}

export type TvCastCommand =
  | { action: "load"; media: TvMediaPayload }
  | { action: "play"; currentTime?: number }
  | { action: "pause"; currentTime?: number }
  | { action: "seek"; currentTime: number }
  | { action: "volume"; volume: number }
  | { action: "mute"; muted: boolean }
  | { action: "stop" }
  | { action: "status"; status: Partial<TvPlaybackStatus> }
  | { action: "ended" };

export function dispatchTvCommand(
  rawCode: string,
  command: TvCastCommand
): { ok: boolean; error?: string; session?: TvSessionSnapshot } {
  const code = normalizeTvCode(rawCode);
  const s = sessions.get(code);
  if (!s) {
    return { ok: false, error: "投屏码无效或已过期，请确认电视端 /tv 页面显示的 4 位投屏码" };
  }

  const now = Date.now();
  s.lastActiveAt = now;

  switch (command.action) {
    case "load": {
      if (!command.media?.url) {
        return { ok: false, error: "缺少有效视频播放地址" };
      }
      s.media = {
        ...command.media,
        currentTime: Math.max(0, Number(command.media.currentTime) || 0),
        isPlaying: command.media.isPlaying !== false,
      };
      s.status = {
        ...s.status,
        currentTime: s.media.currentTime,
        isPlaying: s.media.isPlaying,
        updatedAt: now,
      };
      broadcast(s.tvListeners, { type: "command", command });
      broadcast(s.controllerListeners, { type: "state", session: toSnapshot(s) });
      break;
    }

    case "play": {
      s.status.isPlaying = true;
      if (typeof command.currentTime === "number" && !isNaN(command.currentTime)) {
        s.status.currentTime = Math.max(0, command.currentTime);
      }
      s.status.updatedAt = now;
      if (s.media) s.media.isPlaying = true;
      broadcast(s.tvListeners, { type: "command", command });
      broadcast(s.controllerListeners, { type: "status", status: s.status });
      break;
    }

    case "pause": {
      s.status.isPlaying = false;
      if (typeof command.currentTime === "number" && !isNaN(command.currentTime)) {
        s.status.currentTime = Math.max(0, command.currentTime);
      }
      s.status.updatedAt = now;
      if (s.media) s.media.isPlaying = false;
      broadcast(s.tvListeners, { type: "command", command });
      broadcast(s.controllerListeners, { type: "status", status: s.status });
      break;
    }

    case "seek": {
      const target = Math.max(0, Number(command.currentTime) || 0);
      s.status.currentTime = target;
      s.status.updatedAt = now;
      if (s.media) s.media.currentTime = target;
      broadcast(s.tvListeners, { type: "command", command: { action: "seek", currentTime: target } });
      broadcast(s.controllerListeners, { type: "status", status: s.status });
      break;
    }

    case "volume": {
      const vol = Math.max(0, Math.min(1, Number(command.volume)));
      if (!isNaN(vol)) {
        s.status.volume = vol;
        s.status.muted = vol === 0;
        s.status.updatedAt = now;
        broadcast(s.tvListeners, { type: "command", command: { action: "volume", volume: vol } });
        broadcast(s.controllerListeners, { type: "status", status: s.status });
      }
      break;
    }

    case "mute": {
      s.status.muted = Boolean(command.muted);
      s.status.updatedAt = now;
      broadcast(s.tvListeners, { type: "command", command: { action: "mute", muted: s.status.muted } });
      broadcast(s.controllerListeners, { type: "status", status: s.status });
      break;
    }

    case "stop": {
      s.media = null;
      s.status = {
        ...s.status,
        currentTime: 0,
        duration: 0,
        isPlaying: false,
        updatedAt: now,
      };
      broadcast(s.tvListeners, { type: "command", command: { action: "stop" } });
      broadcast(s.controllerListeners, { type: "state", session: toSnapshot(s) });
      break;
    }

    case "status": {
      const incoming = command.status || {};
      if (typeof incoming.currentTime === "number" && !isNaN(incoming.currentTime)) {
        s.status.currentTime = Math.max(0, incoming.currentTime);
        if (s.media) s.media.currentTime = s.status.currentTime;
      }
      if (typeof incoming.duration === "number" && !isNaN(incoming.duration)) {
        s.status.duration = Math.max(0, incoming.duration);
      }
      if (typeof incoming.isPlaying === "boolean") {
        s.status.isPlaying = incoming.isPlaying;
        if (s.media) s.media.isPlaying = incoming.isPlaying;
      }
      if (typeof incoming.volume === "number" && !isNaN(incoming.volume)) {
        s.status.volume = Math.max(0, Math.min(1, incoming.volume));
      }
      if (typeof incoming.muted === "boolean") {
        s.status.muted = incoming.muted;
      }
      s.status.updatedAt = now;
      broadcast(s.controllerListeners, { type: "status", status: s.status });
      break;
    }

    case "ended": {
      s.status.isPlaying = false;
      s.status.updatedAt = now;
      broadcast(s.controllerListeners, { type: "ended", status: s.status });
      break;
    }

    default:
      return { ok: false, error: "不支持的投屏指令" };
  }

  return { ok: true, session: toSnapshot(s) };
}
