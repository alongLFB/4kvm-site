import { NextResponse } from "next/server";
import { createOrReuseTvSession } from "@/lib/tv-cast-store";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    let preferredCode: string | undefined;
    try {
      const body = await request.json();
      if (body && typeof body.code === "string") {
        preferredCode = body.code;
      }
    } catch {}

    const session = createOrReuseTvSession(preferredCode);
    return NextResponse.json({ code: 200, data: session });
  } catch (err: any) {
    return NextResponse.json(
      { code: 500, msg: err?.message || "创建电视投屏会话失败" },
      { status: 500 }
    );
  }
}
