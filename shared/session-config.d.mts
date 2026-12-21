// Workers 版（TypeScript）から使うための型宣言
export declare const DEFAULT_BACKEND_MODEL: string;
export declare const MODEL: string;
export declare const VOICES: string[];
export declare const EAGERNESS: string[];
export declare const STANDBY_IDLE: number[];
export declare const TALKS: Record<string, { label: string; rule: string }>;
export declare const LEVELS: Record<string, { label: string; rule: string }>;
export declare const SEARCH_PRESETS: Record<string, { label: string; domains: string[] | null }>;
export declare const MAX_CUSTOM_DOMAINS: number;
export declare function cleanDomains(input: unknown): string[];
export declare function resolveSearch(preset: unknown, customDomains: unknown): { preset: string; domains: string[] | null } | null;
export declare function buildInstructions(opts?: {
  talk?: string;
  focus?: string;
  level?: string;
  site?: string;
  os?: string;
  search?: { preset: string; domains: string[] | null };
}): string;
export declare function buildHistory(history: unknown): unknown[];
export declare function buildDelegation(search: unknown, backendModel?: string, site?: string, os?: string): unknown;
export declare function buildCreateRequest(
  body: unknown,
  env?: { backendModel?: string; liveModel?: string }
): { ok: true; payload: unknown } | { ok: false; status: number; error: string };
export declare function buildDiaryRequest(
  body: unknown,
  env?: { model?: string }
): { ok: true; payload: unknown } | { ok: false; status: number; error: string };
