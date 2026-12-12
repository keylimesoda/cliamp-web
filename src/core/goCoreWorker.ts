/**
 * Web Worker hosting upstream bjarneo/cliamp's Go Core compiled to js/wasm
 * (public/wasm/cliamp-core.wasm + matching public/wasm/wasm_exec.js).
 */

type CoreReq =
  | { id: number; type: "boot"; wasmUrl: string; execUrl: string }
  | { id: number; type: "call"; method: string; params: unknown };

declare global {
  var Go: new () => { importObject: WebAssembly.Imports; run(instance: WebAssembly.Instance): Promise<void> };
  var __cliampCore: ((method: string, paramsJson: string) => Promise<string>) | undefined;
  var __cliampCoreReady: (() => void) | undefined;
}

let bootPromise: Promise<void> | null = null;

async function bootCore(wasmUrl: string, execUrl: string): Promise<void> {
  if (bootPromise) return bootPromise;
  bootPromise = (async () => {
    const execRes = await fetch(execUrl);
    if (!execRes.ok) throw new Error(`fetch ${execUrl}: HTTP ${execRes.status}`);
    const execCode = await execRes.text();
    // Evaluate Go's version-locked wasm_exec.js inside the Worker global scope.
    (0, eval)(execCode);

    const go = new globalThis.Go();
    const ready = new Promise<void>((resolve) => {
      globalThis.__cliampCoreReady = resolve;
    });

    const wasmRes = await fetch(wasmUrl);
    if (!wasmRes.ok) throw new Error(`fetch ${wasmUrl}: HTTP ${wasmRes.status}`);
    let instantiated: WebAssembly.WebAssemblyInstantiatedSource;
    if (typeof WebAssembly.instantiateStreaming === "function") {
      try {
        instantiated = await WebAssembly.instantiateStreaming(wasmRes.clone(), go.importObject);
      } catch {
        instantiated = await WebAssembly.instantiate(await wasmRes.arrayBuffer(), go.importObject);
      }
    } else {
      instantiated = await WebAssembly.instantiate(await wasmRes.arrayBuffer(), go.importObject);
    }

    // go.run resolves only if main() exits; main() blocks in select{}.
    void go.run(instantiated.instance);
    await ready;
  })();
  try {
    await bootPromise;
  } catch (e) {
    bootPromise = null;
    throw e;
  }
}

self.onmessage = async (ev: MessageEvent<CoreReq>) => {
  const msg = ev.data;
  try {
    if (msg.type === "boot") {
      await bootCore(msg.wasmUrl, msg.execUrl);
      self.postMessage({ id: msg.id, ok: true, result: true });
      return;
    }
    if (msg.type === "call") {
      if (typeof globalThis.__cliampCore !== "function") {
        throw new Error("cliamp Go core not booted");
      }
      const rawReply = await globalThis.__cliampCore(msg.method, JSON.stringify(msg.params ?? {}));
      const parsed = JSON.parse(rawReply) as { result?: unknown; error?: string };
      if (parsed.error) throw new Error(parsed.error);
      self.postMessage({ id: msg.id, ok: true, result: parsed.result ?? null });
    }
  } catch (e) {
    self.postMessage({ id: msg.id, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
};
