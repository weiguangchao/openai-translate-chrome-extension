export const TOKEN_USAGE_KEY = 'subline.tokens.v1';

export interface TokenUsage {
  input: number;
  output: number;
  cache: number;
}

function positiveCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.round(value), Number.MAX_SAFE_INTEGER);
}

function addCounts(left: number, right: number): number {
  return Math.min(left + right, Number.MAX_SAFE_INTEGER);
}

function definedCount(values: unknown[]): number {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    return positiveCount(value);
  }
  return 0;
}

function usageDetails(usage: object): object | null {
  const details =
    ('prompt_tokens_details' in usage ? usage.prompt_tokens_details : undefined) ??
    ('input_tokens_details' in usage ? usage.input_tokens_details : undefined);
  return details && typeof details === 'object' ? details : null;
}

export function normalizeTokenUsage(value: unknown): TokenUsage {
  if (!value || typeof value !== 'object') return { input: 0, output: 0, cache: 0 };
  return {
    input: positiveCount('input' in value ? value.input : undefined),
    output: positiveCount('output' in value ? value.output : undefined),
    cache: positiveCount('cache' in value ? value.cache : undefined),
  };
}

export function readProviderUsage(payload: unknown): TokenUsage | null {
  const usage =
    payload && typeof payload === 'object' && 'usage' in payload ? payload.usage : undefined;
  if (!usage || typeof usage !== 'object') return null;
  const details = usageDetails(usage);
  const tokens = normalizeTokenUsage({
    input: definedCount([
      'prompt_tokens' in usage ? usage.prompt_tokens : undefined,
      'input_tokens' in usage ? usage.input_tokens : undefined,
    ]),
    output: definedCount([
      'completion_tokens' in usage ? usage.completion_tokens : undefined,
      'output_tokens' in usage ? usage.output_tokens : undefined,
    ]),
    cache: addCounts(
      definedCount([
        details && 'cached_tokens' in details ? details.cached_tokens : undefined,
        'cached_tokens' in usage ? usage.cached_tokens : undefined,
        'prompt_cache_hit_tokens' in usage ? usage.prompt_cache_hit_tokens : undefined,
        'cache_read_input_tokens' in usage ? usage.cache_read_input_tokens : undefined,
        details && 'cache_read_input_tokens' in details
          ? details.cache_read_input_tokens
          : undefined,
      ]),
      definedCount([
        details && 'cache_write_tokens' in details ? details.cache_write_tokens : undefined,
        'cache_creation_input_tokens' in usage ? usage.cache_creation_input_tokens : undefined,
        'cache_write_tokens' in usage ? usage.cache_write_tokens : undefined,
      ]),
    ),
  });
  return tokens.input || tokens.output || tokens.cache ? tokens : null;
}

export function tokenTotal(usage: TokenUsage): number {
  return addCounts(usage.input, usage.output);
}

export function formatTokenCount(value: number): string {
  const rounded = Math.max(0, Math.round(Number.isFinite(value) ? value : 0));
  return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
    .format(rounded)
    .replace(/[\s\u202f]/g, '');
}

export function formatExactTokens(value: number): string {
  return Math.max(0, Math.round(Number.isFinite(value) ? value : 0)).toLocaleString('en-US');
}

function extensionStorage(): boolean {
  try {
    return (
      typeof chrome !== 'undefined' && Boolean(chrome.runtime?.id) && Boolean(chrome.storage?.local)
    );
  } catch {
    return false;
  }
}

function pageStorage(): Storage | null {
  if (typeof localStorage === 'undefined') return null;
  return localStorage;
}

async function readStored(): Promise<TokenUsage> {
  if (extensionStorage()) {
    const stored = await chrome.storage.local.get(TOKEN_USAGE_KEY);
    return normalizeTokenUsage(stored[TOKEN_USAGE_KEY]);
  }
  const storage = pageStorage();
  if (!storage) return { input: 0, output: 0, cache: 0 };
  return normalizeTokenUsage(JSON.parse(storage.getItem(TOKEN_USAGE_KEY) ?? 'null'));
}

async function writeStored(usage: TokenUsage): Promise<void> {
  if (extensionStorage()) {
    await chrome.storage.local.set({ [TOKEN_USAGE_KEY]: usage });
    return;
  }
  pageStorage()?.setItem(TOKEN_USAGE_KEY, JSON.stringify(usage));
}

let pending = Promise.resolve();

export function addTokenUsage(delta: TokenUsage): Promise<void> {
  const amount = normalizeTokenUsage(delta);
  if (!amount.input && !amount.output && !amount.cache) return Promise.resolve();
  const run = pending.then(async () => {
    const current = await readStored();
    await writeStored({
      input: addCounts(current.input, amount.input),
      output: addCounts(current.output, amount.output),
      cache: addCounts(current.cache, amount.cache),
    });
  });
  pending = run.then(
    () => undefined,
    () => undefined,
  );
  return run.catch(() => undefined);
}

export function loadTokenUsage(): Promise<TokenUsage> {
  return readStored().catch(() => ({ input: 0, output: 0, cache: 0 }));
}

export function watchTokenUsage(onChange: (usage: TokenUsage) => void): () => void {
  if (!extensionStorage()) return () => undefined;
  const listener: Parameters<typeof chrome.storage.onChanged.addListener>[0] = (changes, area) => {
    if (area !== 'local' || !changes[TOKEN_USAGE_KEY]) return;
    onChange(normalizeTokenUsage(changes[TOKEN_USAGE_KEY].newValue));
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}
