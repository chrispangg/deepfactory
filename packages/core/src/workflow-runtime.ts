import {
  getQuickJS,
  type QuickJSContext,
  type QuickJSRuntime,
  type QuickJSWASMModule,
} from "quickjs-emscripten";

export class WorkflowScriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowScriptError";
  }
}

export class WorkflowScriptCancelledError extends Error {
  constructor(message = "Workflow script was cancelled.") {
    super(message);
    this.name = "WorkflowScriptCancelledError";
  }
}

export interface WorkflowScriptHost {
  /** Dispatches one agent() call. `ordinal` is assigned in invocation order. */
  onAgent(call: unknown, ordinal: number): Promise<unknown>;
  onPhase(title: unknown): void;
  onLog(message: unknown): void;
}

export interface WorkflowScriptRuntimeLimits {
  memoryLimitBytes?: number;
  maxStackBytes?: number;
  /** Longest single synchronous stretch (QuickJS bytecode) before interruption. */
  maxSyncCpuMs?: number;
  /** Total synchronous CPU time spent in the script. Waiting on child runs doesn't count. */
  maxCpuMs?: number;
}

export interface RunWorkflowScriptOptions {
  code: string;
  args: unknown;
  maxParallel: number;
  maxSteps: number;
  host: WorkflowScriptHost;
  signal?: AbortSignal;
  limits?: WorkflowScriptRuntimeLimits;
}

export const DEFAULT_WORKFLOW_SCRIPT_MEMORY_LIMIT = 64 * 1024 * 1024;
export const DEFAULT_WORKFLOW_SCRIPT_STACK_LIMIT = 512 * 1024;
export const DEFAULT_WORKFLOW_SCRIPT_MAX_SYNC_CPU_MS = 5_000;
export const DEFAULT_WORKFLOW_SCRIPT_MAX_CPU_MS = 60_000;

let quickJsPromise: Promise<QuickJSWASMModule> | undefined;

function loadQuickJs(): Promise<QuickJSWASMModule> {
  if (!quickJsPromise) quickJsPromise = getQuickJS();
  return quickJsPromise;
}

function isAbortError(error: unknown): boolean {
  return error instanceof WorkflowScriptCancelledError;
}

function abortErrorFor(signal: AbortSignal | undefined): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return new WorkflowScriptCancelledError();
}

function errorInfo(ctx: QuickJSContext, handle: unknown): { name: string; message: string; stack?: string } {
  let dumped: unknown;
  try {
    dumped = ctx.dump(handle as never);
  } catch {
    dumped = undefined;
  }
  if (dumped && typeof dumped === "object") {
    const record = dumped as Record<string, unknown>;
    return {
      name: typeof record.name === "string" ? record.name : "Error",
      message: typeof record.message === "string" ? record.message : String(dumped),
      ...(typeof record.stack === "string" ? { stack: record.stack } : {}),
    };
  }
  return { name: "Error", message: dumped === undefined ? "unknown error" : String(dumped) };
}

function formatThrown(info: { name: string; message: string; stack?: string }): string {
  const head = `${info.name}: ${info.message}`;
  if (!info.stack) return head;
  const stack = info.stack.trim().split("\n").slice(0, 4).join("\n");
  return stack ? `${head}\n${stack}` : head;
}

function toQuickJS(ctx: QuickJSContext, value: unknown): ReturnType<QuickJSContext["newNumber"]> {
  if (value === null || value === undefined) return ctx.null;
  if (typeof value === "boolean") return value ? ctx.true : ctx.false;
  if (typeof value === "number") return ctx.newNumber(value);
  if (typeof value === "string") return ctx.newString(value);
  if (Array.isArray(value)) {
    const arr = ctx.newArray();
    value.forEach((item, index) => {
      const child = toQuickJS(ctx, item);
      ctx.setProp(arr, index, child);
      child.dispose();
    });
    return arr;
  }
  if (typeof value === "object") {
    const obj = ctx.newObject();
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined) continue;
      const child = toQuickJS(ctx, entry);
      ctx.setProp(obj, key, child);
      child.dispose();
    }
    return obj;
  }
  return ctx.null;
}

function jsonRoundTrip(value: unknown, what: string): unknown {
  if (value === undefined) {
    throw new WorkflowScriptError(`${what} is not JSON-serializable.`);
  }
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    text = undefined;
  }
  if (text === undefined) {
    throw new WorkflowScriptError(`${what} is not JSON-serializable.`);
  }
  return JSON.parse(text);
}

const FORBID_PRELUDE = `(function () {
  "use strict";
  const fail = (name) => { throw new Error(name + " is not available in workflow scripts."); };
  const deny = (name) => new Proxy(function () {}, {
    apply() { fail(name); },
    construct() { fail(name); },
    get(_target, prop) {
      if (typeof prop === "string" && prop !== "then") fail(name + "." + prop);
      return fail(name);
    },
  });
  const defineHidden = (name, value) => {
    Object.defineProperty(globalThis, name, { value, configurable: false, writable: false });
  };
  defineHidden("Date", deny("Date"));
  defineHidden("console", deny("console"));
  defineHidden("fetch", () => fail("fetch"));
  defineHidden("XMLHttpRequest", deny("XMLHttpRequest"));
  defineHidden("WebSocket", deny("WebSocket"));
  defineHidden("setTimeout", () => fail("setTimeout"));
  defineHidden("setInterval", () => fail("setInterval"));
  defineHidden("clearTimeout", () => fail("clearTimeout"));
  defineHidden("clearInterval", () => fail("clearInterval"));
  defineHidden("setImmediate", () => fail("setImmediate"));
  defineHidden("queueMicrotask", () => fail("queueMicrotask"));
  defineHidden("process", deny("process"));
  defineHidden("require", () => fail("require"));
  defineHidden("Bun", deny("Bun"));
  defineHidden("Deno", deny("Deno"));
  defineHidden("importScripts", () => fail("importScripts"));
  defineHidden("navigator", deny("navigator"));
  Math.random = () => fail("Math.random");
  Object.freeze(Math);
  globalThis.__deepFreeze = (value) => {
    if (value && typeof value === "object") {
      Object.freeze(value);
      for (const key of Object.keys(value)) globalThis.__deepFreeze(value[key]);
    }
    return value;
  };
  globalThis.agent = (spec) => __hostAgent(spec);
  globalThis.phase = (title) => { __hostPhase(title); };
  globalThis.log = (message) => { __hostLog(message); };
  globalThis.parallel = (tasks) => Promise.all(tasks.map((task) => (typeof task === "function" ? task() : task)));
  globalThis.pipeline = async (items, fn) => {
    const list = Array.from(items);
    const results = new Array(list.length);
    let next = 0;
    const run = async () => {
      for (;;) {
        const index = next++;
        if (index >= list.length) return;
        results[index] = await fn(list[index], index);
      }
    };
    const workers = Array.from({ length: Math.min(__MAX_PARALLEL__, list.length) }, () => run());
    await Promise.all(workers);
    return results;
  };
})();`;

function buildPrelude(maxParallel: number): string {
  return FORBID_PRELUDE.replace("__MAX_PARALLEL__", String(Math.max(1, Math.floor(maxParallel))));
}

function buildWrapper(code: string): string {
  return `(async function(__workflowArgs) {\n"use strict";\nconst args = __deepFreeze(__workflowArgs);\n${code}\n})`;
}

/**
 * Runs a workflow strategy script in an isolated QuickJS/WASM runtime. Only JSON-serializable
 * values cross the host bridge; globals are limited to args/agent/parallel/pipeline/phase/log.
 */
export async function runWorkflowScript(options: RunWorkflowScriptOptions): Promise<unknown> {
  const QuickJS = await loadQuickJs();
  const runtime: QuickJSRuntime = QuickJS.newRuntime();
  const ctx: QuickJSContext = runtime.newContext();
  const limits = options.limits ?? {};
  const memoryLimit = limits.memoryLimitBytes ?? DEFAULT_WORKFLOW_SCRIPT_MEMORY_LIMIT;
  const maxStack = limits.maxStackBytes ?? DEFAULT_WORKFLOW_SCRIPT_STACK_LIMIT;
  const maxSyncCpuMs = limits.maxSyncCpuMs ?? DEFAULT_WORKFLOW_SCRIPT_MAX_SYNC_CPU_MS;
  const maxCpuMs = limits.maxCpuMs ?? DEFAULT_WORKFLOW_SCRIPT_MAX_CPU_MS;
  runtime.setMemoryLimit(memoryLimit);
  runtime.setMaxStackSize(maxStack);

  let sliceDeadline = 0;
  let syncStartedAt = 0;
  let cpuUsedMs = 0;
  let interruptedMessage: string | undefined;
  let closed = false;
  let hostSettledTick = 0;
  const waiters = new Set<() => void>();
  const notify = () => {
    hostSettledTick++;
    for (const wake of waiters) wake();
    waiters.clear();
  };
  const signal = options.signal;
  if (signal) signal.addEventListener("abort", notify, { once: true });

  runtime.setInterruptHandler(() => {
    if (closed || signal?.aborted) return true;
    if (sliceDeadline > 0 && Date.now() > sliceDeadline) {
      interruptedMessage = "Workflow script exceeded its CPU time limit.";
      return true;
    }
    return false;
  });

  const beginSlice = () => {
    syncStartedAt = Date.now();
    sliceDeadline = syncStartedAt + maxSyncCpuMs;
  };
  const endSlice = () => {
    sliceDeadline = 0;
    cpuUsedMs += Math.max(0, Date.now() - syncStartedAt);
  };
  const throwIfAborted = () => {
    if (signal?.aborted) throw abortErrorFor(signal);
    if (interruptedMessage) throw new WorkflowScriptError(interruptedMessage);
  };
  const evalWithLimits = (source: string, label: string) => {
    throwIfAborted();
    beginSlice();
    let result;
    try {
      result = ctx.evalCode(source, `${label}.js`);
    } finally {
      endSlice();
    }
    if (interruptedMessage) {
      const handle = "value" in result ? result.value : result.error;
      try {
        handle.dispose();
      } catch {
        // ignore
      }
      throw new WorkflowScriptError(interruptedMessage);
    }
    if (result.error) {
      const info = errorInfo(ctx, result.error);
      result.error.dispose();
      throw new WorkflowScriptError(formatThrown(info));
    }
    if (!("value" in result)) {
      throw new WorkflowScriptError(`${label} did not return a value.`);
    }
    return result.value;
  };

  const pendingHostTasks = new Set<Promise<void>>();
  const openPromises = new Set<{
    deferred: ReturnType<QuickJSContext["newPromise"]>;
    settled: boolean;
  }>();
  let ordinalCounter = 0;

  const hostAgent = ctx.newFunction("__hostAgent", (argHandle) => {
    const ordinal = ordinalCounter++;
    const promise = ctx.newPromise();
    const entry = { deferred: promise, settled: false };
    openPromises.add(entry);
    const rejectWith = (message: string) => {
      if (entry.settled) return;
      entry.settled = true;
      const errHandle = ctx.newError(message);
      promise.reject(errHandle);
      errHandle.dispose();
    };
    if (closed) {
      rejectWith("Workflow script stopped.");
      return promise.handle;
    }
    if (signal?.aborted) {
      rejectWith(abortErrorFor(signal).message);
      return promise.handle;
    }
    if (ordinal >= options.maxSteps) {
      rejectWith(
        `Workflow step limit reached: this plan allows at most ${options.maxSteps} agent() call${options.maxSteps === 1 ? "" : "s"}.`,
      );
      return promise.handle;
    }
    let call: unknown;
    try {
      const argType = ctx.typeof(argHandle);
      if (argType === "function" || argType === "symbol" || argType === "bigint") {
        throw new WorkflowScriptError("agent() argument is not JSON-serializable.");
      }
      call = jsonRoundTrip(ctx.dump(argHandle), "agent() argument");
    } catch (err) {
      rejectWith(err instanceof Error ? err.message : String(err));
      return promise.handle;
    }
    let done = false;
    const task = (async () => {
      try {
        const value = await options.host.onAgent(call, ordinal);
        if (closed || done) return;
        const json = jsonRoundTrip(value, "agent() result");
        if (closed || done) return;
        done = true;
        entry.settled = true;
        const handle = toQuickJS(ctx, json);
        promise.resolve(handle);
        handle.dispose();
      } catch (err) {
        if (closed || done) return;
        done = true;
        const message = err instanceof Error ? err.message : String(err);
        rejectWith(message);
      } finally {
        notify();
      }
    })();
    pendingHostTasks.add(task);
    void task.finally(() => pendingHostTasks.delete(task));
    return promise.handle;
  });
  ctx.setProp(ctx.global, "__hostAgent", hostAgent);
  hostAgent.dispose();

  const hostPhase = ctx.newFunction("__hostPhase", (argHandle) => {
    try {
      options.host.onPhase(ctx.dump(argHandle));
    } catch {
      // Progress markers must never crash the script.
    }
    return ctx.undefined;
  });
  ctx.setProp(ctx.global, "__hostPhase", hostPhase);
  hostPhase.dispose();

  const hostLog = ctx.newFunction("__hostLog", (argHandle) => {
    try {
      options.host.onLog(ctx.dump(argHandle));
    } catch {
      // Logging must never crash the script.
    }
    return ctx.undefined;
  });
  ctx.setProp(ctx.global, "__hostLog", hostLog);
  hostLog.dispose();

  let promiseHandle: ReturnType<QuickJSContext["newString"]> | undefined;
  try {
    evalWithLimits(buildPrelude(options.maxParallel), "workflow-prelude");

    const wrappedHandle = evalWithLimits(buildWrapper(options.code), "workflow-script");
    let callResult: ReturnType<QuickJSContext["callFunction"]>;
    const argsValue = jsonRoundTrip(options.args ?? {}, "workflow args");
    const argsHandle = toQuickJS(ctx, argsValue);
    beginSlice();
    try {
      callResult = ctx.callFunction(wrappedHandle, ctx.undefined, argsHandle);
    } finally {
      endSlice();
    }
    argsHandle.dispose();
    wrappedHandle.dispose();
    if (interruptedMessage) {
      if ("value" in callResult) callResult.value.dispose();
      else callResult.error.dispose();
      throw new WorkflowScriptError(interruptedMessage);
    }
    if (callResult.error) {
      const info = errorInfo(ctx, callResult.error);
      callResult.error.dispose();
      throw new WorkflowScriptError(formatThrown(info));
    }
    if (!("value" in callResult)) {
      throw new WorkflowScriptError("Workflow script did not start.");
    }
    promiseHandle = callResult.value;

    const startedAt = Date.now();
    const wallLimitMs = 30 * 60 * 1000;
    for (;;) {
      throwIfAborted();
      if (Date.now() - startedAt > wallLimitMs) {
        throw new WorkflowScriptError("Workflow script ran longer than 30 minutes.");
      }
      beginSlice();
      let jobs;
      try {
        jobs = runtime.executePendingJobs();
      } finally {
        endSlice();
      }
      if (jobs.error) {
        const info = errorInfo(ctx, jobs.error);
        jobs.error.dispose();
        if (interruptedMessage) throw new WorkflowScriptError(interruptedMessage);
        throw new WorkflowScriptError(formatThrown(info));
      }
      if (interruptedMessage) throw new WorkflowScriptError(interruptedMessage);
      if (cpuUsedMs > maxCpuMs) {
        throw new WorkflowScriptError(
          `Workflow script exceeded its CPU time limit (${maxCpuMs}ms).`,
        );
      }
      throwIfAborted();
      const state = ctx.getPromiseState(promiseHandle);
      if (state.type === "fulfilled") {
        const valueType = ctx.typeof(state.value);
        if (valueType === "function" || valueType === "symbol" || valueType === "bigint") {
          state.value.dispose();
          promiseHandle.dispose();
          promiseHandle = undefined;
          throw new WorkflowScriptError("Workflow script return value is not JSON-serializable.");
        }
        const raw = ctx.dump(state.value);
        state.value.dispose();
        promiseHandle.dispose();
        promiseHandle = undefined;
        await waitForPendingHostTasks();
        if (raw === undefined) {
          await waitForPendingHostTasks();
          return null;
        }
        return jsonRoundTrip(raw, "Workflow script return value");
      }
      if (state.type === "rejected") {
        const info = errorInfo(ctx, state.error);
        state.error.dispose();
        promiseHandle.dispose();
        promiseHandle = undefined;
        await waitForPendingHostTasks();
        throw new WorkflowScriptError(formatThrown(info));
      }
      await waitForHost(20);
    }
  } catch (err) {
    if (isAbortError(err)) throw err;
    if (signal?.aborted) throw abortErrorFor(signal);
    throw err;
  } finally {
    closed = true;
    notify();
    if (signal) signal.removeEventListener("abort", notify);
    try {
      promiseHandle?.dispose();
    } catch {
      // ignore
    }
    for (const entry of openPromises) {
      try {
        if (!entry.settled) {
          entry.settled = true;
          const errHandle = ctx.newError("Workflow script stopped.");
          entry.deferred.reject(errHandle);
          errHandle.dispose();
        }
        entry.deferred.dispose();
      } catch {
        // The context may already be disposing after an interrupt.
      }
    }
    openPromises.clear();
    try {
      ctx.dispose();
    } catch {
      // ignore
    }
    try {
      runtime.dispose();
    } catch {
      // ignore
    }
  }

  function waitForHost(timeoutMs: number): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    if (hostSettledTick > 0) {
      hostSettledTick = 0;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        waiters.delete(finish);
        if (signal) signal.removeEventListener("abort", finish);
        resolve();
      };
      waiters.add(finish);
      if (signal) signal.addEventListener("abort", finish, { once: true });
      timer = setTimeout(finish, timeoutMs);
    });
  }

  async function waitForPendingHostTasks(): Promise<void> {
    if (pendingHostTasks.size === 0) return;
    const all = Promise.allSettled([...pendingHostTasks]).then(() => undefined);
    if (!signal) {
      await all;
      return;
    }
    if (signal.aborted) return;
    await Promise.race([
      all,
      new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      }),
    ]);
  }
}
