import { NextResponse } from "next/server";
import { getTvSession } from "@/lib/tv-cast-store";

export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ code: string }> }
) {
  const { code } = await params;
  const session = getTvSession(code);

  if (!session) {
    return NextResponse.json(
      { code: 404, msg: "未找到该投屏码对应的电视端，请确认电视已打开 /tv 页面" },
      { status: 404 }
    );
  }

  return NextResponse.json({ code: 200, data: session });
}
