import { NextResponse } from "next/server";
import { dispatchTvCommand, TvCastCommand } from "@/lib/tv-cast-store";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ code: string }> }
) {
  const { code } = await params;
  try {
    const body = (await request.json()) as TvCastCommand;
    if (!body || !body.action) {
      return NextResponse.json({ code: 400, msg: "缺少指令 action" }, { status: 400 });
    }

    const res = dispatchTvCommand(code, body);
    if (!res.ok) {
      return NextResponse.json({ code: 404, msg: res.error }, { status: 404 });
    }

    return NextResponse.json({ code: 200, data: res.session });
  } catch (err: any) {
    return NextResponse.json(
      { code: 400, msg: err?.message || "无效的投屏指令请求" },
      { status: 400 }
    );
  }
}
