// Content-Length は早期拒否にだけ使う。宣言値にかかわらず実際に届いたバイトを数える。
type ReadResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; status: 400 | 413 };

export async function readBounded(source: Request | Response, max: number, signal?: AbortSignal): Promise<ReadResult> {
  const length = source.headers.get("Content-Length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > max)) {
    void source.body?.cancel().catch(() => {});
    return { ok: false, status: /^\d+$/.test(length) ? 413 : 400 };
  }
  let bytes = new Uint8Array(0);
  if (!source.body) return { ok: true, bytes };
  const reader = source.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort",cancel,{once:true});
  let used = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const end = used + value.byteLength;
      if (end > max) {
        void reader.cancel().catch(() => {});
        return { ok: false, status: 413 };
      }
      // 小さな断片が大量に届いても、断片ごとの参照を保持しない。
      if (end > bytes.length) {
        const next = new Uint8Array(Math.min(max, Math.max(end, bytes.length * 2, 4096)));
        next.set(bytes);
        bytes = next;
      }
      bytes.set(value, used);
      used = end;
    }
    return { ok: true, bytes: bytes.subarray(0, used) };
  } catch {
    return { ok: false, status: 400 };
  } finally {
    signal?.removeEventListener("abort",cancel);
    reader.releaseLock();
  }
}
