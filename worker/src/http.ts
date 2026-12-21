import { readBounded } from "./body.ts";

// 通話と録画の両方で受け付けるリクエスト ID の形式。
export const RID = /^[0-9a-f-]{36}$/;

export const json = (status: number, body: unknown, extra: HeadersInit = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store", ...extra },
  });

export function sameOrigin(request: Request): boolean {
  return request.headers.get("Origin") === new URL(request.url).origin;
}

export async function readBody(request: Request, maxBytes: number) {
  const read = await readBounded(request, maxBytes);
  if (read.ok) return read;
  const res = read.status === 413
    ? json(413, { code: "BODY_TOO_LARGE", error: "送信データが容量制限を超えています。", maxBytes })
    : json(400, { error: "送信データを読み取れませんでした。" });
  return { ok: false as const, res };
}

export async function readJson(request: Request, maxBytes: number): Promise<{ ok: true; body: any } | { ok: false; res: Response }> {
  const read = await readBody(request, maxBytes);
  if (!read.ok) return read;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
    return { ok: true, body: JSON.parse(text) };
  } catch {
    return { ok: false, res: json(400, { error: "JSON を読めませんでした" }) };
  }
}
