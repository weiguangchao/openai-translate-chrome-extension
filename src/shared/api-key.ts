const DATABASE = "subline";
const STORE = "keys";
const DEVICE_KEY = "api-key";

interface EncryptedApiKey {
  iv: string;
  data: string;
}

const settle = async <T>(request: IDBRequest<T>): Promise<T> =>
  // oxlint-disable-next-line promise/avoid-new -- IDBRequest is an event-based API without native promises
  await new Promise((resolve, reject) => {
    request.addEventListener("success", () => {
      resolve(request.result);
    });
    request.addEventListener("error", () => {
      reject(request.error ?? new Error("IndexedDB request failed"));
    });
  });

const deviceKey = async (): Promise<CryptoKey> => {
  const created = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
  const open = indexedDB.open(DATABASE, 1);
  open.addEventListener("upgradeneeded", () => {
    open.result.createObjectStore(STORE);
  });
  const database = await settle(open);
  try {
    const transaction = database.transaction(STORE, "readwrite");
    const store = transaction.objectStore(STORE);
    const saved: unknown = await settle(store.get(DEVICE_KEY));
    if (saved instanceof CryptoKey) {
      return saved;
    }
    store.add(created, DEVICE_KEY);
    // oxlint-disable-next-line promise/avoid-new -- IDBTransaction is an event-based API without native promises
    await new Promise<void>((resolve, reject) => {
      const fail = () => {
        reject(transaction.error ?? new Error("IndexedDB transaction failed"));
      };
      transaction.addEventListener("complete", () => {
        resolve();
      });
      transaction.addEventListener("error", fail);
      transaction.addEventListener("abort", fail);
    });
    return created;
  } finally {
    database.close();
  }
};

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCodePoint(...bytes));
const fromBase64 = (text: string) =>
  Uint8Array.from(atob(text), (char) => char.codePointAt(0) ?? 0);

export const encryptApiKey = async (
  apiKey: string
): Promise<EncryptedApiKey> => {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await deviceKey(),
    new TextEncoder().encode(apiKey)
  );
  return { iv: toBase64(iv), data: toBase64(new Uint8Array(data)) };
};

export const decryptApiKey = async (stored: unknown): Promise<string> => {
  if (
    stored === null ||
    typeof stored !== "object" ||
    !("iv" in stored) ||
    !("data" in stored)
  ) {
    return "";
  }
  const { iv, data } = stored;
  if (typeof iv !== "string" || typeof data !== "string") {
    return "";
  }
  const key = await deviceKey();
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(iv) },
      key,
      fromBase64(data)
    );
    return new TextDecoder().decode(plain);
  } catch {
    return "";
  }
};
