// Worker と保存処理で共有するバインディングの型。
interface OpenAiBinding {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface Env {
  ASSETS: Fetcher;
  OPENAI?: OpenAiBinding;
  LIVE_MODEL?: string;
  DB?: D1Database;
  STORE?: R2Bucket;
  FOLDERS?: DurableObjectNamespace<import("./entry.ts").FolderCoordinator>;
  STORE_PREFIX?: string;
  DIARY_MODEL?: string;
  BACKEND_MODEL?: string;
  DAILY_MAX_MINUTES?: string;
  DAILY_MAX_SESSIONS?: string;
  DAILY_MAX_AI?: string;
  LIMIT_SCOPE?: string;
  REQUIRE_D1?: string;
  ADMIN_USER_IDS?: string;
  TIMEZONE?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
}
