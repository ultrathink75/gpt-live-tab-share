import { readBounded } from "./body.ts";

// ブラウザー側の待機期限より短くし、応答本文を読み終えるまで計測する。
const deadlines = { access_keys: 5000, models: 8000, session: 20000, diary: 150000, history: 150000 };
export type Operation = keyof typeof deadlines;
export class UpstreamTimeout extends Error {}

export async function fetchJson(operation: Operation, send: (signal: AbortSignal) => Promise<Response>) {
  const start = Date.now();
  const controller = new AbortController();
  const {signal} = controller;
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_,reject) => {
    timer = setTimeout(() => {
      reject(new UpstreamTimeout());
      controller.abort();
    }, deadlines[operation]);
  });
  async function receive() {
    const res = await send(signal);
    if (signal.aborted || !res.ok) {
      void res.body?.cancel().catch(() => {});
      if (!signal.aborted) console.error({event:"upstream_error", operation, status:res.status, elapsedMs:Date.now()-start});
      return {res,data:null};
    }
    const read = await readBounded(res,4*1024*1024,signal);
    if (signal.aborted) throw new UpstreamTimeout();
    if (read.ok) {
      try {
        const value: unknown = JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(read.bytes));
        if (value && typeof value === "object" && !Array.isArray(value)) return {res,data:value};
      } catch { /* 解析エラーには本文が含まれる場合がある */ }
    }
    console.error({event:"invalid_upstream_response",operation,status:res.status,elapsedMs:Date.now()-start});
    return {res,data:null};
  }
  try {
    // バインディング側が中断に対応しない場合も、呼び出し元は期限で復帰する。
    const result = await Promise.race([receive(),timeout]);
    const elapsedMs = Date.now()-start;
    if (result.data && elapsedMs >= 3000) console.warn({event:"upstream_slow",operation,status:result.res.status,elapsedMs});
    return result;
  } catch (error) {
    if (error instanceof UpstreamTimeout)
      console.error({event:"upstream_timeout",operation,elapsedMs:Date.now()-start});
    throw error;
  } finally { clearTimeout(timer!); }
}
