import { readStoredTranslation } from "../caption-translation";
import { t } from "../i18n";
import { englishLanguageName } from "../languages";
import { ProviderHttpError, ProviderTimeoutError } from "../provider-error";
import { validateBaseUrl, validateSettings } from "../settings";
import type { Settings, CaptionTranslationSettings } from "../settings";
import { addTokenUsage, readProviderUsage } from "../token-usage";
import { readProviderJson } from "./response";
import { providerFetch } from "./transport";
import type { ProviderSendPolicy } from "./transport";

const endpoint = (settings: Settings, path: string): string =>
  validateBaseUrl(settings.baseUrl).href.replace(/\/+$/u, "") + path;

const timeoutError = (): Error => new ProviderTimeoutError();

const invalidJson = (): Error =>
  new Error(
    t(
      "接口没有返回有效的 JSON，请检查 Base URL 是否为 API 地址。",
      "The provider returned invalid JSON. Check that the Base URL points to an API.",
      "API 沒有傳回有效的 JSON，請檢查 Base URL 是否為 API 位址。",
      "API から有効な JSON が返されませんでした。Base URL が API のアドレスか確認してください。"
    )
  );

const fetchApi = async (
  settings: Settings,
  path: string,
  body: unknown,
  signal?: AbortSignal,
  policy?: ProviderSendPolicy
): Promise<{ response: Response; signal: AbortSignal }> => {
  if (!settings.apiKey.trim()) {
    throw new Error(
      t(
        "请先填写 API Key。",
        "Enter an API Key first.",
        "請先填寫 API Key。",
        "先に API Key を入力してください。"
      )
    );
  }
  const hasBody = body !== undefined;
  let result: { response: Response; signal: AbortSignal };
  try {
    result = await providerFetch(
      endpoint(settings, path),
      {
        method: hasBody ? "POST" : "GET",
        headers: {
          Authorization: `Bearer ${settings.apiKey.trim()}`,
          ...(hasBody ? { "Content-Type": "application/json" } : {}),
        },
        body: hasBody ? JSON.stringify(body) : undefined,
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
      },
      signal,
      policy
    );
  } catch (error) {
    if (
      error instanceof Error &&
      ["TimeoutError", "AbortError"].includes(error.name)
    ) {
      throw timeoutError();
    }
    throw new Error(
      t(
        "无法连接接口。请检查 Base URL、网络和网站访问权限；浏览器预览还需要接口允许 CORS。",
        "Could not connect to the provider. Check the Base URL, network, and site permissions. Browser previews also require CORS support.",
        "無法連線至 API。請檢查 Base URL、網路和網站存取權限；瀏覽器預覽還需要 API 允許 CORS。",
        "API に接続できません。Base URL、ネットワーク、サイトへのアクセス権限を確認してください。ブラウザプレビューでは API が CORS に対応している必要もあります。"
      ),
      { cause: error }
    );
  }
  const { response } = result;
  if (!response.ok) {
    const errors: Record<number, string> = {
      401: t(
        "API Key 无效或已过期。",
        "The API Key is invalid or expired.",
        "API Key 無效或已過期。",
        "API Key が無効か、期限切れです。"
      ),
      403: t(
        "接口拒绝访问，请检查 API Key 权限。",
        "Access denied. Check your API Key permissions.",
        "API 拒絕存取，請檢查 API Key 權限。",
        "アクセスが拒否されました。API Key の権限を確認してください。"
      ),
      404: t(
        "接口地址或模型不存在，请检查配置。",
        "The API endpoint or model was not found. Check your settings.",
        "API 位址或模型不存在，請檢查設定。",
        "API のアドレスまたはモデルが見つかりません。設定を確認してください。"
      ),
      429: t(
        "请求过于频繁或额度不足，请稍后重试。",
        "Rate limit or quota exceeded. Try again later.",
        "請求過於頻繁或額度不足，請稍後重試。",
        "リクエストが多すぎるか、利用枠が不足しています。しばらくしてから再試行してください。"
      ),
      500: t(
        "接口调用异常",
        "Provider request failed",
        "API 呼叫異常",
        "API の呼び出しでエラーが発生しました"
      ),
    };
    throw new ProviderHttpError(
      errors[response.status] ??
        t(
          `接口返回 HTTP ${response.status}，请稍后重试。`,
          `The provider returned HTTP ${response.status}. Try again later.`,
          `API 傳回 HTTP ${response.status}，請稍後重試。`,
          `API が HTTP ${response.status} を返しました。しばらくしてから再試行してください。`
        ),
      response.status
    );
  }
  return result;
};

const request = async (
  settings: Settings,
  path: string,
  body?: unknown,
  signal?: AbortSignal
): Promise<unknown> => {
  const { response } = await fetchApi(settings, path, body, signal);
  try {
    return await response.json();
  } catch {
    throw invalidJson();
  }
};

const readModelItems = (response: unknown): unknown => {
  if (Array.isArray(response)) {
    return response;
  }
  if (response !== null && typeof response === "object") {
    return (
      ("data" in response ? response.data : undefined) ??
      ("models" in response ? response.models : undefined)
    );
  }
  return undefined;
};

const readModelId = (item: unknown): unknown => {
  if (typeof item === "string") {
    return item;
  }
  if (item !== null && typeof item === "object" && "id" in item) {
    return item.id;
  }
  return undefined;
};

export const fetchModels = async (settings: Settings): Promise<string[]> => {
  let response: unknown;
  try {
    response = await request(settings, "/models");
  } catch (error) {
    if (
      !(error instanceof ProviderHttpError) ||
      ![404, 405].includes(error.status)
    ) {
      throw error;
    }
    response = await request(settings, "/model");
  }
  const items = readModelItems(response);
  if (!Array.isArray(items)) {
    throw new TypeError(
      t(
        "模型列表格式不受支持，可手动填写 Model ID。",
        "Unsupported model list format. Enter the Model ID manually.",
        "不支援此模型清單格式，可手動填寫 Model ID。",
        "モデル一覧の形式に対応していません。Model ID を手動で入力してください。"
      )
    );
  }
  const rawItems: readonly unknown[] = items;
  const ids = rawItems
    .map(readModelId)
    .filter(
      (id): id is string => typeof id === "string" && id.trim().length > 0
    );
  if (!ids.length) {
    throw new Error(
      t(
        "接口没有返回可用模型，可手动填写 Model ID。",
        "The provider returned no models. Enter the Model ID manually.",
        "API 沒有傳回可用的模型，可手動填寫 Model ID。",
        "利用できるモデルが返されませんでした。Model ID を手動で入力してください。"
      )
    );
  }
  // oxlint-disable-next-line unicorn/no-array-sort -- tsconfig lib is ES2022 without Array#toSorted
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
};

const translatorInstructions = (
  settings: Settings,
  pageTitle: string
): string => {
  const target = englishLanguageName(settings.targetLanguage);
  const context = pageTitle ? `\nPage title: ${pageTitle}` : "";
  return `Translate into natural, accurate ${target}, keeping meaning, tone, and line breaks. Output only the translation, with no notes. Leave text needing no translation unchanged.${context}`;
};

const messageText = (value: unknown): string => {
  if (typeof value === "string") {
    return value;
  }
  if (!Array.isArray(value)) {
    return "";
  }
  const parts: readonly unknown[] = value;
  return parts
    .map((part) => {
      if (typeof part === "string") {
        return part;
      }
      if (part === null || typeof part !== "object") {
        return "";
      }
      const type = "type" in part ? part.type : undefined;
      if (type === "reasoning" || type === "thinking") {
        return "";
      }
      return "text" in part && typeof part.text === "string" ? part.text : "";
    })
    .join("");
};

const choiceText = (payload: unknown): string | null => {
  if (
    payload === null ||
    typeof payload !== "object" ||
    !("choices" in payload)
  ) {
    return null;
  }
  if (!Array.isArray(payload.choices)) {
    return null;
  }
  const first: unknown = payload.choices[0];
  if (first === null || typeof first !== "object" || !("message" in first)) {
    return null;
  }
  const { message } = first;
  if (
    message === null ||
    typeof message !== "object" ||
    !("content" in message)
  ) {
    return null;
  }
  return messageText(message.content).trim() || null;
};

const readModelText = async (
  response: Response,
  signal: AbortSignal
): Promise<string> => {
  const payload = await readProviderJson(response, signal);
  const text = choiceText(payload) ?? "";
  const usage = readProviderUsage(payload);
  if (usage) {
    await addTokenUsage(usage);
  }
  return text;
};

const complete = async (
  settings: Settings,
  instructions: string,
  input: string,
  maxTokens: number,
  signal: AbortSignal | undefined,
  caption = false,
  policy?: ProviderSendPolicy
): Promise<string> => {
  validateSettings(settings, true);
  const { response, signal: deadline } = await fetchApi(
    settings,
    "/chat/completions",
    {
      model: settings.model.trim(),
      messages: [
        {
          role: "system",
          content: instructions,
        },
        {
          role: "user",
          content: `Translate to ${englishLanguageName(settings.targetLanguage)}:\n\n${input}`,
        },
      ],
      stream: false,
      max_tokens: maxTokens,
      thinking: { type: "disabled" },
      reasoning_effort: "none",
    },
    signal,
    policy
  );
  const text = await readModelText(response, deadline);
  if (!caption && !text.trim()) {
    throw new Error(
      t(
        "模型未返回译文，请确认该模型支持 /chat/completions。",
        "The model returned no translation. Check that it supports /chat/completions.",
        "模型未傳回譯文，請確認該模型支援 /chat/completions。",
        "モデルが翻訳を返しませんでした。/chat/completions に対応しているか確認してください。"
      )
    );
  }
  return text.trim();
};

const multiItemProtocol = `

The input is a JSON object mapping string ids ("0", "1", ...) to captions. Translate each caption on its own using the others only as context. Return only one valid JSON object with the exact same keys ("0", "1", ...) and translated string values; escape any \`"\` inside values as \`\\"\`.`;

const formatBatchInput = (texts: readonly string[]): string =>
  JSON.stringify(
    Object.fromEntries(texts.map((text, index) => [String(index), text]))
  );

const stripJsonFence = (reply: string): string => {
  const trimmed = reply.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n(?<body>[\s\S]*?)\r?\n```$/iu.exec(
    trimmed
  );
  return fenced?.groups?.body === undefined
    ? trimmed
    : fenced.groups.body.trim();
};

const readSingleCaptionTranslation = (reply: string): string[] | null => {
  const translation = readStoredTranslation(reply);
  return translation === null ? null : [translation];
};

const readCaptionTranslations = (
  reply: string,
  count: number
): string[] | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonFence(reply));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const items = new Map<string, string>();
  for (const [key, value] of Object.entries(parsed)) {
    const translation = readStoredTranslation(value);
    if (translation === null) {
      return null;
    }
    items.set(key, translation);
  }
  if (items.size !== count) {
    return null;
  }
  const translations: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const translation = items.get(String(index));
    if (translation === undefined) {
      return null;
    }
    translations.push(translation);
  }
  return translations;
};

export const translate = async (
  settings: Settings,
  text: string,
  signal?: AbortSignal
): Promise<string> =>
  await complete(
    settings,
    translatorInstructions(settings, ""),
    text,
    65_536,
    signal
  );

export const translateCaptionBatch = async (
  settings: CaptionTranslationSettings,
  texts: readonly string[],
  signal?: AbortSignal,
  onTranslation?: (index: number, translation: string) => void,
  policy?: ProviderSendPolicy
): Promise<string[] | null> => {
  const single = texts.length === 1;
  const input = single ? texts[0] : formatBatchInput(texts);
  const instructions = single
    ? translatorInstructions(settings, settings.pageTitle)
    : translatorInstructions(settings, settings.pageTitle) + multiItemProtocol;
  const response = await complete(
    settings,
    instructions,
    input,
    65_536,
    signal,
    true,
    policy
  );
  signal?.throwIfAborted();
  const translations = single
    ? readSingleCaptionTranslation(response)
    : readCaptionTranslations(response, texts.length);
  if (!translations) {
    return null;
  }
  for (const [index, translation] of translations.entries()) {
    onTranslation?.(index, translation);
  }
  return translations;
};
