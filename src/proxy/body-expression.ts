import { Worker } from "node:worker_threads";

const DEFAULT_WALL_TIMEOUT_MS = 5000;

/** Admin-authored expressions execute in a disposable worker thread. VM's
 * synchronous timeout alone cannot interrupt a loop after an await.
 * Not an untrusted-code security boundary.
 * Inline ordinary JS also works in tsx and packaged SEA binaries without
 * needing a separate worker file or inheriting transpiler helpers. */
const SOURCE = String.raw`
const {parentPort, workerData} = require("node:worker_threads");
const {runInNewContext} = require("node:vm");
const controller = new AbortController();
parentPort.on("message", message => {
  if (message === "abort") controller.abort();
});
const scopedFetch = async (input, init) => {
  controller.signal.throwIfAborted();
  const request = input instanceof Request ? input : undefined;
  const url = new URL(request?.url ?? String(input));
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("fetch requires an HTTP(S) URL");
  const requestSignal = init?.signal ?? request?.signal;
  return fetch(input, { ...init, signal: requestSignal ? AbortSignal.any([controller.signal, requestSignal]) : controller.signal });
};
(async () => {
  try {
    const result = await runInNewContext("(" + workerData.expression + ")", {
      body: workerData.body, console, Date, JSON, Math, structuredClone,
      fetch: scopedFetch, URL, URLSearchParams, Headers, Request, Response, AbortSignal,
      secret: key => {
        if (typeof key !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error("Invalid expression secret name");
        return process.env["NANOLLM_EXPRESSION_" + key];
      },
    }, { filename: "bodyExpression:" + workerData.name, timeout: 1000 });
    parentPort.postMessage({ ok: true, result });
  } catch (error) {
    parentPort.postMessage({ ok: false, error: typeof error?.message === "string" ? error.message : String(error) });
  } finally {
    controller.abort();
    parentPort.close();
  }
})();
`;

export function evaluateBodyExpression(
  expression: string, body: unknown, name: string,
  options: { signal?: AbortSignal; wallTimeoutMs?: number } = {},
): Promise<unknown> {
  return new Promise((resolve,reject) => {
    if (options.signal?.aborted) { reject(options.signal.reason); return; }
    let worker: Worker;
    try {
      worker = new Worker(SOURCE, {eval:true,execArgv:[],workerData:{expression,body,name}});
    } catch (error) { reject(error); return; }
    let settled = false;
    const finish = (error: unknown, result?:unknown) => {
      if (settled) return;
      settled=true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort",onAbort);
      // If a fetch is pending, let the thread cancel it natively, but do not
      // wait on its JS (an infinite continuation could otherwise hang).
      if (error !== undefined) {
        try { worker.postMessage("abort"); } catch {}
        const force = setTimeout(() => { void worker.terminate(); },20);
        force.unref();
        worker.once("exit",()=>clearTimeout(force));
        reject(error);
      } else {
        void worker.terminate();
        resolve(result);
      }
    };
    const onAbort=()=>finish(options.signal!.reason ?? new Error("Body expression cancelled"));
    const timer=setTimeout(()=>finish(new Error("Body expression timed out")),options.wallTimeoutMs ?? DEFAULT_WALL_TIMEOUT_MS);
    // Keep the timer live until the thread exits; all external resources are
    // bounded even if user code returns a never-resolving Promise.
    worker.once("message", (message: {ok:boolean;result?:unknown;error?:string}) => {
      if (message.ok) finish(undefined,message.result);
      else finish(new Error(message.error ?? "Body expression failed"));
    });
    worker.once("error",error=>finish(error));
    worker.once("exit",code=>{if(!settled)finish(new Error("Body expression thread exited: "+code));});
    options.signal?.addEventListener("abort",onAbort,{once:true});
    if (options.signal?.aborted) onAbort();
  });
}
