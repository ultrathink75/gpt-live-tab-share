import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.ts";
import { FolderQueue, type Mutation } from "./storage.ts";
export { default } from "./index.ts";

// 1 インスタンスは認証済み利用者の 1 会話だけを担当する。
export class FolderCoordinator extends DurableObject<Env> {
  private queue = new FolderQueue(this.env.STORE!, this.ctx.storage);

  mutate(operation: Mutation) {
    return this.queue.mutate(operation);
  }

  alarm() {
    return this.queue.alarm();
  }
}
