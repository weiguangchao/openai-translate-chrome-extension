export const required = <T>(
  value: T | null | undefined,
  label = "value"
): T => {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
};

export const bodyText = (init: RequestInit | undefined): string => {
  if (typeof init?.body !== "string") {
    throw new TypeError("Expected string request body");
  }
  return init.body;
};

export const parseJson = (raw: string): unknown => {
  const value: unknown = JSON.parse(raw);
  return value;
};

export const setInputValue = (input: HTMLInputElement, value: string): void => {
  const descriptor = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  );
  if (!descriptor?.set) {
    throw new Error("Missing HTMLInputElement.prototype.value setter");
  }
  descriptor.set.call(input, value);
};

export const fakeTab = (
  overrides: Partial<chrome.tabs.Tab> & { id: number }
): chrome.tabs.Tab => ({
  active: false,
  autoDiscardable: true,
  discarded: false,
  groupId: -1,
  highlighted: false,
  incognito: false,
  index: 0,
  pinned: false,
  // oxlint-disable-next-line typescript/no-deprecated -- required by @types/chrome Tab type
  selected: false,
  windowId: 1,
  ...overrides,
});
