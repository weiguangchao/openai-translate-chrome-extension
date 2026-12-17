import { t } from "../i18n";
import { ProviderTimeoutError } from "../provider-error";

const timeoutError = (): Error => new ProviderTimeoutError();

const invalidJson = (): Error =>
  new Error(
    t(
      "接口没有返回有效的 JSON。",
      "The provider returned invalid JSON.",
      "API 沒有傳回有效的 JSON。",
      "API から有効な JSON が返されませんでした。"
    )
  );

const readBody = async (
  response: Response,
  signal: AbortSignal
): Promise<string> => {
  if (!response.body) {
    return await response.text();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  const onAbort = () => {
    void reader.cancel(signal.reason).catch(() => null);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      if (signal.aborted) {
        throw timeoutError();
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- ReadableStream chunks must be read sequentially
      const { done, value } = await reader.read();
      if (signal.aborted) {
        throw timeoutError();
      }
      if (value) {
        pending += decoder.decode(value, { stream: !done });
      }
      if (!done) {
        continue;
      }
      return pending + decoder.decode();
    }
  } catch (error) {
    if (signal.aborted) {
      throw timeoutError();
    }
    if (
      error instanceof Error &&
      ["TimeoutError", "AbortError"].includes(error.name)
    ) {
      throw timeoutError();
    }
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
};

const parseModelPayload = (raw: string): unknown => {
  const source = raw.codePointAt(0) === 0xfe_ff ? raw.slice(1) : raw;
  try {
    return JSON.parse(source);
  } catch {
    throw invalidJson();
  }
};

export const readProviderJson = async (
  response: Response,
  signal: AbortSignal
): Promise<unknown> => parseModelPayload(await readBody(response, signal));
