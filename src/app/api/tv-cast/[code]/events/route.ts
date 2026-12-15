import { subscribeTvSession } from "@/lib/tv-cast-store";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ code: string }> }
) {
  const { code } = await params;
  const { searchParams } = new URL(request.url);
  const roleParam = searchParams.get("role");
  const role: "tv" | "controller" = roleParam === "tv" ? "tv" : "controller";

  let unsubscribe: (() => void) | null = null;
  let pingTimer: NodeJS.Timeout | null = null;

  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();

      const safeEnqueue = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {}
      };

      const unsub = subscribeTvSession(code, role, (eventData) => {
        safeEnqueue(`data: ${JSON.stringify(eventData)}\n\n`);
      });

      if (!unsub) {
        safeEnqueue(`data: ${JSON.stringify({ type: "not_found" })}\n\n`);
        try {
          controller.close();
        } catch {}
        return;
      }

      unsubscribe = unsub;

      // 每 20 秒发送 SSE 注释保活，防止 Nginx/代理长连接超时断开
      pingTimer = setInterval(() => {
        safeEnqueue(`: keepalive ${Date.now()}\n\n`);
      }, 20000);
    },
    cancel() {
      if (pingTimer) clearInterval(pingTimer);
      if (unsubscribe) unsubscribe();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
