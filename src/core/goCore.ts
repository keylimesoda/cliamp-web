/**
 * Main-thread typed RPC client for the upstream cliamp Go Core Worker
 * (public/wasm/cliamp-core.wasm). Lazy-booted on first call.
 */

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

let worker: Worker | null = null;
let bootPromise: Promise<void> | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();

function resetWorker(reason: string): void {
  if (worker) {
    worker.terminate();
    worker = null;
  }
  bootPromise = null;
  for (const p of pending.values()) {
    clearTimeout(p.timer);
    p.reject(new Error(reason));
  }
  pending.clear();
}

function send<T>(payload: Record<string, unknown>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (!worker) {
      reject(new Error("Go core worker not running"));
      return;
    }
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`cliamp core call timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
    worker.postMessage({ ...payload, id });
  });
}

async function ensureBooted(): Promise<void> {
  if (bootPromise) return bootPromise;
  if (typeof Worker === "undefined" || typeof document === "undefined") {
    throw new Error("Go core worker unavailable in this environment");
  }
  bootPromise = (async () => {
    worker = new Worker(new URL("./goCoreWorker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (ev: MessageEvent) => {
      const data = ev.data as { id?: number; ok?: boolean; result?: unknown; error?: string };
      if (typeof data.id !== "number") return;
      const req = pending.get(data.id);
      if (!req) return;
      pending.delete(data.id);
      clearTimeout(req.timer);
      if (data.ok) req.resolve(data.result);
      else req.reject(new Error(data.error ?? "Go core error"));
    };
    worker.onerror = (err) => {
      resetWorker(err.message || "Go core worker crashed");
    };
    const wasmUrl = new URL("wasm/cliamp-core.wasm", document.baseURI).href;
    const execUrl = new URL("wasm/wasm_exec.js", document.baseURI).href;
    await send({ type: "boot", wasmUrl, execUrl }, 30_000);
  })();
  try {
    await bootPromise;
  } catch (e) {
    resetWorker(e instanceof Error ? e.message : String(e));
    throw e;
  }
}

export function isGoCoreAvailable(): boolean {
  return typeof Worker !== "undefined" && typeof document !== "undefined";
}

export async function goCoreCall<T = unknown>(method: string, params: unknown = {}, timeoutMs = 30_000): Promise<T> {
  await ensureBooted();
  return send<T>({ type: "call", method, params }, timeoutMs);
}
