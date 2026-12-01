import type { CodemodeErrorInfo, CodemodeOutputItem, CodemodeStoreWrites } from "./types.ts";

/** Tool metadata serialized into the isolated worker. */
export interface WorkerToolMeta {
	name: string;
	jsName: string;
	description: string;
	inputSchema?: Record<string, unknown>;
	outputSchema?: Record<string, unknown>;
}

export interface WorkerInitData {
	code: string;
	tools: WorkerToolMeta[];
	store: Record<string, unknown>;
	maxOutputChars: number;
	maxOutputItems: number;
	maxStoreValueChars: number;
	maxStoreTotalChars: number;
	allowedImageMimes: string[];
	systemOneEnabled?: boolean;
}

export type WorkerToHostMessage =
	| { type: "call"; id: number; name: string; jsName: string; argsJson: string }
	| { type: "s1_evaluate"; id: number; argsJson: string }
	| {
			type: "done";
			ok: true;
			valueJson: string | undefined;
			output: CodemodeOutputItem[];
			storeWrites: CodemodeStoreWrites;
	  }
	| {
			type: "done";
			ok: false;
			error: CodemodeErrorInfo;
			output: CodemodeOutputItem[];
	  };

export type HostToWorkerMessage =
	| { type: "call_result"; id: number; ok: true; valueJson: string }
	| { type: "call_result"; id: number; ok: false; error: string };

/**
 * Pure JavaScript worker entrypoint executed via `new Worker(WORKER_SCRIPT, { eval: true })`.
 *
 * Security model (capability membrane):
 * - User code executes inside a fresh `node:vm` context with `codeGeneration: { strings: false, wasm: false }`.
 * - Dynamic `import()` is unconditionally rejected by `importModuleDynamically`.
 * - No host functions, host objects, or host Errors are ever exposed to user code: a single bootstrap
 *   bridge is captured inside a private VM closure and immediately deleted from `globalThis` before user
 *   code compiles.
 * - All cross-boundary values travel exclusively as primitive strings (JSON), parsed inside the VM realm.
 * - All user-visible exceptions (`Error`, `RangeError`, `TypeError`) are created from the VM realm's own constructors.
 * - Unsettled promise deadlocks are detected deterministically via `parentPort.unref()` + `beforeExit`.
 */
export const WORKER_SCRIPT = `"use strict";
const vm = require("node:vm");
const { parentPort, workerData } = require("node:worker_threads");

if (!parentPort) {
  throw new Error("piroboros codemode worker requires a parentPort");
}

const init = workerData;
const allowedMimes = new Set(init.allowedImageMimes || []);
const output = [];
let outputChars = 0;
let settled = false;
let exited = false;
let nextCallId = 1;
const pendingCalls = new Map();
const pendingSet = Object.create(null);
const pendingDelete = new Set();

const storeMap = Object.create(null);
let storeTotalChars = 0;
if (init.store && typeof init.store === "object") {
  for (const [k, v] of Object.entries(init.store)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    try {
      const s = JSON.stringify(v);
      if (s !== undefined) {
        storeMap[k] = s;
        storeTotalChars += k.length + s.length;
      }
    } catch {
      // Ignore non-serializable initial store entries.
    }
  }
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function normalizeStack(stack) {
  if (typeof stack !== "string") return undefined;
  const lines = stack.split("\\n");
  const filtered = [];
  for (const line of lines) {
    if (line.includes("node:vm") || line.includes("node:internal") || line.includes("[worker eval]")) continue;
    filtered.push(line);
  }
  return filtered.length > 0 ? filtered.join("\\n") : stack;
}

function clipValueJson(raw, maxChars) {
  if (typeof raw !== "string" || raw.length <= maxChars) return raw;
  const suffix = "\\n[codemode output clipped at " + maxChars + " characters]";
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = raw;
  }
  const str = typeof parsed === "string" ? parsed : raw;
  const minSuffix = JSON.stringify(suffix);
  if (minSuffix.length > maxChars) {
    return JSON.stringify(suffix.slice(0, Math.max(0, maxChars - 2)));
  }
  let lo = 0;
  let hi = str.length;
  let best = minSuffix;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    let head = str.slice(0, mid);
    if (head.length > 0) {
      const code = head.charCodeAt(head.length - 1);
      if (code >= 0xd800 && code <= 0xdbff) head = head.slice(0, -1);
    }
    const candidate = JSON.stringify(head + suffix);
    if (candidate.length <= maxChars) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function finalizeOk(valueJson) {
  if (settled) return;
  try {
    const setObj = Object.create(null);
    for (const k of Object.keys(pendingSet)) {
      setObj[k] = JSON.parse(pendingSet[k]);
    }
    const clippedValueJson = typeof valueJson === "string" ? clipValueJson(valueJson, init.maxOutputChars) : undefined;
    settled = true;
    parentPort.postMessage({
      type: "done",
      ok: true,
      valueJson: clippedValueJson,
      output,
      storeWrites: {
        set: Object.assign({}, setObj),
        delete: Array.from(pendingDelete),
      },
    });
    parentPort.unref();
  } catch {
    finalizeError("script", "Failed to finalize codemode execution");
  }
}

function finalizeError(kind, message, stack) {
  if (settled) return;
  settled = true;
  parentPort.postMessage({
    type: "done",
    ok: false,
    error: {
      kind,
      message: String(message || "Unknown codemode error"),
      ...(stack ? { stack: normalizeStack(stack) } : {}),
    },
    output,
  });
  parentPort.unref();
}

function checkOutputBudget(addedChars) {
  if (output.length >= init.maxOutputItems) {
    return "Output item limit exceeded (" + init.maxOutputItems + " items)";
  }
  if (outputChars + addedChars > init.maxOutputChars) {
    return "Output size limit exceeded (" + init.maxOutputChars + " chars)";
  }
  return null;
}

function parseImagePayload(rawJson) {
  let payload;
  try {
    payload = JSON.parse(rawJson);
  } catch {
    return { err: "image() expects a data URL string or image object" };
  }
  let dataUrl = null;
  if (typeof payload === "string") {
    dataUrl = payload;
  } else if (payload && typeof payload === "object") {
    if (typeof payload.image_url === "string") {
      dataUrl = payload.image_url;
    } else if (payload.type === "image" && typeof payload.data === "string" && typeof payload.mimeType === "string") {
      const mime = payload.mimeType.toLowerCase().trim();
      if (!allowedMimes.has(mime)) {
        return { err: "Unsupported image mimeType: " + mime };
      }
      const clean = payload.data.replace(/\\s+/g, "");
      if (clean.length === 0 || !/^[A-Za-z0-9+/=]+$/.test(clean)) {
        return { err: "Invalid base64 image data" };
      }
      return { item: { type: "image", data: clean, mimeType: mime === "image/jpg" ? "image/jpeg" : mime } };
    }
  }
  if (typeof dataUrl !== "string") {
    return { err: "image() expects a base64 data: URL, { image_url }, or { type: 'image', data, mimeType }" };
  }
  if (/^https?:/i.test(dataUrl.trim())) {
    return { err: "Remote image URLs are not allowed in image(); pass a base64 data: URL or image block" };
  }
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\\s]+)$/i.exec(dataUrl.trim());
  if (!match) {
    return { err: "Invalid base64 data: URL passed to image()" };
  }
  const mime = match[1].toLowerCase().trim();
  if (!allowedMimes.has(mime)) {
    return { err: "Unsupported image MIME type: " + mime };
  }
  const clean = match[2].replace(/\\s+/g, "");
  return { item: { type: "image", data: clean, mimeType: mime === "image/jpg" ? "image/jpeg" : mime } };
}

function updatePortRef() {
  if (pendingCalls.size > 0 && !settled) {
    parentPort.ref();
  } else {
    parentPort.unref();
  }
}

const toolLookup = new Map();
for (const t of init.tools) {
  toolLookup.set(t.jsName, t);
}
for (const t of init.tools) {
  if (!toolLookup.has(t.name)) {
    toolLookup.set(t.name, t);
  }
}

// Host bridge invoked ONLY from the private VM-prelude closure.
// Returns primitive strings exclusively so no host object ever enters the VM.
function hostBridge(op, a, b) {
  if (settled) return "E:settled";
  try {
    switch (op) {
      case "text": {
        if (typeof a !== "string") return "T:text() expects a string";
        const str = a;
        const isConsole = b === "1";
        const budgetErr = checkOutputBudget(str.length);
        if (budgetErr) {
          return "R:" + budgetErr;
        }
        output.push(isConsole ? { type: "text", text: str, console: true } : { type: "text", text: str });
        outputChars += str.length;
        return "OK";
      }
      case "image": {
        if (typeof a !== "string") return "T:image() expects a string";
        const parsed = parseImagePayload(a);
        if (parsed.err) return "T:" + parsed.err;
        const budgetErr = checkOutputBudget(parsed.item.data.length);
        if (budgetErr) {
          return "R:" + budgetErr;
        }
        output.push(parsed.item);
        outputChars += parsed.item.data.length;
        return "OK";
      }
      case "load": {
        if (typeof a !== "string") return "T:load(key): key must be a string";
        const key = a;
        if (FORBIDDEN_KEYS.has(key)) return "T:Invalid store key: " + key;
        const val = storeMap[key];
        return val === undefined ? "U" : "V:" + val;
      }
      case "store": {
        if (typeof a !== "string") return "T:store(key, value): key must be a string";
        const key = a;
        if (key.length === 0 || key.length > 256) return "R:Store key must be 1..256 characters";
        if (FORBIDDEN_KEYS.has(key)) return "T:Invalid store key: " + key;
        if (b === undefined) {
          if (storeMap[key] !== undefined) {
            storeTotalChars -= key.length + storeMap[key].length;
            delete storeMap[key];
          }
          delete pendingSet[key];
          pendingDelete.add(key);
          return "OK";
        }
        if (typeof b !== "string") return "T:store(key, value): value must be JSON-serializable";
        const valJson = b;
        try {
          JSON.parse(valJson);
        } catch {
          return "T:store(key, value): value must be JSON-serializable";
        }
        if (valJson.length > init.maxStoreValueChars) {
          return "R:Store value exceeds max size (" + init.maxStoreValueChars + " chars)";
        }
        const prevLen = storeMap[key] !== undefined ? key.length + storeMap[key].length : 0;
        const nextTotal = storeTotalChars - prevLen + key.length + valJson.length;
        if (nextTotal > init.maxStoreTotalChars) {
          return "R:Total store size exceeds max limit (" + init.maxStoreTotalChars + " chars)";
        }
        storeMap[key] = valJson;
        storeTotalChars = nextTotal;
        pendingSet[key] = valJson;
        pendingDelete.delete(key);
        return "OK";
      }
      case "call": {
        if (typeof a !== "string") return "E:Unknown tool";
        if (b !== undefined && typeof b !== "string") return "T:Invalid tool arguments";
        const name = a;
        const argsJson = b || "{}";
        const meta = toolLookup.get(name);
        if (!meta) return "E:Unknown tool: " + name;
        const id = nextCallId++;
        pendingCalls.set(id, true);
        updatePortRef();
        parentPort.postMessage({ type: "call", id, name: meta.name, jsName: meta.jsName, argsJson });
        return "C:" + id;
      }
      case "__s1_evaluate": {
        if (init.systemOneEnabled !== true) return "E:System One is not enabled";
        if (typeof a !== "string") return "T:s1.evaluate() arguments must be JSON-serializable";
        const id = nextCallId++;
        pendingCalls.set(id, true);
        updatePortRef();
        parentPort.postMessage({ type: "s1_evaluate", id, argsJson: a });
        return "C:" + id;
      }
      case "exit": {
        exited = true;
        finalizeOk(undefined);
        return "OK";
      }
      case "resolve": {
        if (a !== undefined && typeof a !== "string") return "T:Invalid return value";
        finalizeOk(a);
        return "OK";
      }
      case "reject": {
        if (!exited) {
          const msg = typeof a === "string" && a.length > 0 ? a : "Script error";
          finalizeError("script", msg, typeof b === "string" ? b : undefined);
        }
        return "OK";
      }
      default:
        return "E:Unknown bridge op";
    }
  } catch {
    return "E:bridge error";
  }
}

const sandbox = Object.create(null);
const context = vm.createContext(sandbox, {
  name: "piroboros-codemode",
  codeGeneration: { strings: false, wasm: false },
});

// Temporarily attach bootstrap bridge & metadata string; prelude immediately captures and deletes both.
sandbox.__piro_bridge__ = hostBridge;
sandbox.__piro_tools_json__ = JSON.stringify(init.tools);
sandbox.__piro_s1_enabled__ = init.systemOneEnabled === true ? "1" : "0";

let deliverToVm = null;
let settleInVm = null;
let makeVmError = null;
sandbox.__piro_register_hooks__ = (deliverFn, settleFn, makeErrFn) => {
  deliverToVm = deliverFn;
  settleInVm = settleFn;
  makeVmError = makeErrFn;
};

const PRELUDE = \`(function () {
  "use strict";
  const VmError = Error;
  const VmTypeError = TypeError;
  const VmRangeError = RangeError;
  const VmPromise = Promise;
  const VmMap = Map;
  const vmString = String;
  const vmJsonStringify = JSON.stringify;
  const vmJsonParse = JSON.parse;
  const vmPromiseResolve = Function.prototype.call.bind(Promise.resolve, Promise);
  const vmPromiseReject = Function.prototype.call.bind(Promise.reject, Promise);
  const promiseThen = Function.prototype.call.bind(Promise.prototype.then);
  const mapGet = Function.prototype.call.bind(Map.prototype.get);
  const mapSet = Function.prototype.call.bind(Map.prototype.set);
  const mapDelete = Function.prototype.call.bind(Map.prototype.delete);
  const strStartsWith = Function.prototype.call.bind(String.prototype.startsWith);
  const strSlice = Function.prototype.call.bind(String.prototype.slice);

  const rawBridge = globalThis.__piro_bridge__;
  const toolsList = vmJsonParse(globalThis.__piro_tools_json__);
  const s1Enabled = globalThis.__piro_s1_enabled__ === "1";
  const registerHooks = globalThis.__piro_register_hooks__;
  delete globalThis.__piro_bridge__;
  delete globalThis.__piro_tools_json__;
  delete globalThis.__piro_s1_enabled__;
  delete globalThis.__piro_register_hooks__;

  // Require stack headroom inside the VM realm before crossing into hostBridge so stack exhaustion
  // ALWAYS raises a VM-realm RangeError and never triggers V8 StackGuard in outer hostBridge's prologue.
  function ensureVmStack(depth) {
    if (depth > 0) return ensureVmStack(depth - 1);
    return 0;
  }
  function bridge(op, a, b) {
    ensureVmStack(64);
    return rawBridge(op, a, b);
  }

  const EXIT_SIGNAL = new VmError("codemode exit");
  const resolvers = new VmMap();

  function createVmError(msg) {
    return new VmError(typeof msg === "string" ? msg : vmString(msg));
  }

  function deliver(idStr, okFlag, payloadStr) {
    const id = Number(idStr);
    const entry = mapGet(resolvers, id);
    if (!entry) return;
    mapDelete(resolvers, id);
    if (okFlag === "1") {
      try {
        entry.resolve(payloadStr === "" ? undefined : vmJsonParse(payloadStr));
      } catch (err) {
        entry.reject(new VmError("Failed to decode tool response: " + vmString(err)));
      }
    } else {
      entry.reject(new VmError(payloadStr || "Tool call failed"));
    }
  }

  function settle(promise) {
    promiseThen(
      vmPromiseResolve(promise),
      (val) => {
        if (val === undefined) {
          bridge("resolve", undefined, "");
          return;
        }
        let encoded;
        try {
          encoded = vmJsonStringify(val);
        } catch {
          bridge("reject", "Return value is not JSON-serializable", "");
          return;
        }
        bridge("resolve", encoded, "");
      },
      (err) => {
        if (err === EXIT_SIGNAL) {
          bridge("exit", "", "");
          return;
        }
        let msg = "Script error";
        let stack = "";
        try {
          msg = err && typeof err === "object" && "message" in err ? vmString(err.message) : vmString(err);
        } catch {}
        try {
          stack = err && typeof err === "object" && "stack" in err && typeof err.stack === "string" ? err.stack : "";
        } catch {}
        bridge("reject", msg, stack);
      }
    );
  }

  registerHooks(deliver, settle, createVmError);

  function checkResp(resp) {
    if (resp === "OK") return;
    if (strStartsWith(resp, "R:")) throw new VmRangeError(strSlice(resp, 2));
    if (strStartsWith(resp, "T:")) throw new VmTypeError(strSlice(resp, 2));
    if (strStartsWith(resp, "E:")) throw new VmError(strSlice(resp, 2));
  }

  function formatValue(val) {
    if (typeof val === "string") return val;
    if (val === undefined) return "undefined";
    if (val instanceof VmError) {
      if (typeof val.stack === "string" && val.stack.length > 0) return val.stack;
      return vmString(val.name) + ": " + vmString(val.message);
    }
    try {
      const s = vmJsonStringify(val);
      return s === undefined ? vmString(val) : s;
    } catch {
      try {
        return vmString(val);
      } catch {
        return "[unstringifiable value]";
      }
    }
  }

  function formatConsoleArgs(args) {
    let out = "";
    for (let i = 0; i < args.length; i++) {
      if (i > 0) out += " ";
      out += formatValue(args[i]);
    }
    return out;
  }

  function text(value) {
    checkResp(bridge("text", formatValue(value), "0"));
  }

  function image(input) {
    let serialized;
    try {
      serialized = vmJsonStringify(input);
    } catch {
      throw new VmTypeError("image() argument must be JSON-serializable");
    }
    checkResp(bridge("image", serialized, "0"));
  }

  function store(key, value) {
    if (typeof key !== "string") throw new VmTypeError("store(key, value): key must be a string");
    if (value === undefined) {
      checkResp(bridge("store", key, undefined));
      return;
    }
    let serialized;
    try {
      serialized = vmJsonStringify(value);
    } catch {
      throw new VmTypeError("store(key, value): value must be JSON-serializable");
    }
    if (serialized === undefined) {
      checkResp(bridge("store", key, undefined));
      return;
    }
    checkResp(bridge("store", key, serialized));
  }

  function load(key) {
    if (typeof key !== "string") throw new VmTypeError("load(key): key must be a string");
    const resp = bridge("load", key, "");
    if (resp === "U") return undefined;
    if (strStartsWith(resp, "V:")) return vmJsonParse(strSlice(resp, 2));
    checkResp(resp);
    return undefined;
  }

  function exit() {
    bridge("exit", "", "");
    throw EXIT_SIGNAL;
  }

  const consoleObj = Object.freeze({
    log: (...args) => checkResp(bridge("text", formatConsoleArgs(args), "1")),
    info: (...args) => checkResp(bridge("text", formatConsoleArgs(args), "1")),
    warn: (...args) => checkResp(bridge("text", formatConsoleArgs(args), "1")),
    error: (...args) => checkResp(bridge("text", formatConsoleArgs(args), "1")),
    debug: (...args) => checkResp(bridge("text", formatConsoleArgs(args), "1")),
  });

  const allTools = Object.freeze(
    toolsList.map((t) => Object.freeze({ name: t.jsName, rawName: t.name, description: t.description || "" }))
  );

  function searchTools(query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return allTools.map((t) => ({ name: t.name, rawName: t.rawName, description: t.description }));
    const terms = q.split(/\\s+/);
    return allTools
      .filter((t) => {
        const hay = (t.name + " " + t.rawName + " " + t.description).toLowerCase();
        return terms.every((term) => hay.includes(term));
      })
      .map((t) => ({ name: t.name, rawName: t.rawName, description: t.description }));
  }

  function describeTool(name) {
    const needle = vmString(name || "");
    const found = toolsList.find((t) => t.jsName === needle || t.name === needle);
    if (!found) return undefined;
    return vmJsonParse(vmJsonStringify({
      name: found.jsName,
      rawName: found.name,
      description: found.description || "",
      ...(found.inputSchema ? { inputSchema: found.inputSchema } : {}),
      ...(found.outputSchema ? { outputSchema: found.outputSchema } : {}),
    }));
  }

  function describeNamespace(prefix) {
    const p = vmString(prefix || "").toLowerCase();
    return allTools
      .filter((t) => t.name.toLowerCase().startsWith(p) || t.rawName.toLowerCase().startsWith(p))
      .map((t) => ({ name: t.name, rawName: t.rawName, description: t.description }));
  }

  const toolsTarget = Object.create(null);
  const invokers = new Map();
  for (const t of toolsList) {
    const invoker = function (args) {
      let argsJson = "{}";
      if (args !== undefined) {
        if (typeof args !== "object" || args === null || Array.isArray(args)) {
          return vmPromiseReject(new VmTypeError("Tool '" + t.jsName + "' expects an arguments object"));
        }
        try {
          argsJson = vmJsonStringify(args);
        } catch {
          return vmPromiseReject(new VmTypeError("Tool '" + t.jsName + "' arguments must be JSON-serializable"));
        }
      }
      const resp = bridge("call", t.jsName, argsJson);
      if (!strStartsWith(resp, "C:")) {
        try {
          checkResp(resp);
        } catch (err) {
          return vmPromiseReject(err);
        }
        return vmPromiseReject(new VmError("Tool invocation failed"));
      }
      const id = Number(strSlice(resp, 2));
      return new VmPromise((resolve, reject) => {
        mapSet(resolvers, id, { resolve, reject });
      });
    };
    invokers.set(t, invoker);
    toolsTarget[t.jsName] = invoker;
  }
  for (const t of toolsList) {
    if (t.name !== t.jsName && !(t.name in toolsTarget)) {
      toolsTarget[t.name] = invokers.get(t);
    }
  }
  const tools = Object.freeze(toolsTarget);

  const props = {
    tools: { value: tools, enumerable: true, writable: false, configurable: false },
    ALL_TOOLS: { value: allTools, enumerable: true, writable: false, configurable: false },
    searchTools: { value: searchTools, enumerable: true, writable: false, configurable: false },
    describeTool: { value: describeTool, enumerable: true, writable: false, configurable: false },
    describeNamespace: { value: describeNamespace, enumerable: true, writable: false, configurable: false },
    text: { value: text, enumerable: true, writable: false, configurable: false },
    image: { value: image, enumerable: true, writable: false, configurable: false },
    store: { value: store, enumerable: true, writable: false, configurable: false },
    load: { value: load, enumerable: true, writable: false, configurable: false },
    exit: { value: exit, enumerable: true, writable: false, configurable: false },
    console: { value: consoleObj, enumerable: true, writable: false, configurable: false },
  };

  if (s1Enabled) {
    function s1Evaluate(state, questions) {
      if (typeof state !== "string" && (typeof state !== "object" || state === null)) {
        return vmPromiseReject(new VmTypeError("s1.evaluate(state, questions): state must be a string, object, or array"));
      }
      if (typeof questions !== "object" || questions === null || Array.isArray(questions)) {
        return vmPromiseReject(new VmTypeError("s1.evaluate(state, questions): questions must be a plain object"));
      }
      let payloadJson;
      try {
        payloadJson = vmJsonStringify({ state, questions });
      } catch {
        return vmPromiseReject(new VmTypeError("s1.evaluate() arguments must be JSON-serializable"));
      }
      const resp = bridge("__s1_evaluate", payloadJson, "");
      if (!strStartsWith(resp, "C:")) {
        try {
          checkResp(resp);
        } catch (err) {
          return vmPromiseReject(err);
        }
        return vmPromiseReject(new VmError("System One invocation failed"));
      }
      const id = Number(strSlice(resp, 2));
      return new VmPromise((resolve, reject) => {
        mapSet(resolvers, id, { resolve, reject });
      });
    }

    function s1Noul(state, instructions) {
      return promiseThen(
        s1Evaluate(state, { q: { type: "noul", instructions } }),
        (res) => ({ prob: res.answers.q.noul })
      );
    }

    function s1Choice(state, instructions, criteria) {
      return promiseThen(
        s1Evaluate(state, { q: { type: "choice", instructions, criteria } }),
        (res) => {
          const a = res.answers.q;
          return { choice: a.choice, confidence: a.confidence, probabilities: a.probabilities };
        }
      );
    }

    function s1Score(state, instructions, criteria) {
      return promiseThen(
        s1Evaluate(state, { q: { type: "score", instructions, criteria } }),
        (res) => {
          const a = res.answers.q;
          return { score: a.score, confidence: a.confidence, probabilities: a.probabilities, legend: a.legend };
        }
      );
    }

    function s1Triage(items, instructions, opts) {
      if (!Array.isArray(items)) {
        return vmPromiseReject(new VmTypeError("s1.triage(items, instructions, opts): items must be an array"));
      }
      if (typeof instructions !== "string" || instructions.trim().length === 0) {
        return vmPromiseReject(new VmTypeError("s1.triage(items, instructions, opts): instructions must be a non-empty string"));
      }
      if (opts !== undefined && (typeof opts !== "object" || opts === null || Array.isArray(opts))) {
        return vmPromiseReject(new VmTypeError("s1.triage() opts must be an object"));
      }
      const o = opts || {};
      const high = o.high === undefined ? 0.8 : Number(o.high);
      const low = o.low === undefined ? 0.2 : Number(o.low);
      const conc = o.concurrency === undefined ? 4 : Number(o.concurrency);
      const toState = o.toState === undefined ? null : o.toState;
      if (!Number.isFinite(high) || !Number.isFinite(low) || low < 0 || high > 1 || low > high) {
        return vmPromiseReject(new VmRangeError("s1.triage() thresholds must satisfy 0 <= low <= high <= 1"));
      }
      if (!Number.isInteger(conc) || conc < 1 || conc > 16) {
        return vmPromiseReject(new VmRangeError("s1.triage() concurrency must be an integer between 1 and 16"));
      }
      if (toState !== null && typeof toState !== "function") {
        return vmPromiseReject(new VmTypeError("s1.triage() opts.toState must be a function"));
      }
      if (items.length === 0) {
        return vmPromiseResolve({ keep: [], uncertain: [], drop: [] });
      }
      return new VmPromise((resolve, reject) => {
        const probs = new Array(items.length);
        let cursor = 0;
        let active = 0;
        let failed = false;
        const limit = conc < items.length ? conc : items.length;
        function launch() {
          if (failed) return;
          while (active < limit && cursor < items.length) {
            const idx = cursor++;
            active += 1;
            let st;
            try {
              const rawItem = items[idx];
              st = toState ? toState(rawItem) : (typeof rawItem === "string" || (rawItem && typeof rawItem === "object") ? rawItem : vmString(rawItem));
            } catch (err) {
              failed = true;
              reject(err instanceof VmError ? err : new VmError(err && typeof err === "object" && "message" in err ? vmString(err.message) : vmString(err)));
              return;
            }
            promiseThen(
              s1Noul(st, instructions),
              (ans) => {
                probs[idx] = ans.prob;
                active -= 1;
                if (failed) return;
                if (cursor >= items.length && active === 0) {
                  const keep = [];
                  const uncertain = [];
                  const drop = [];
                  for (let i = 0; i < items.length; i += 1) {
                    const p = probs[i];
                    const entry = { item: items[i], prob: p };
                    if (p >= high) keep.push(entry);
                    else if (p <= low) drop.push(entry);
                    else uncertain.push(entry);
                  }
                  resolve({ keep, uncertain, drop });
                  return;
                }
                launch();
              },
              (err) => {
                active -= 1;
                if (!failed) {
                  failed = true;
                  reject(err);
                }
              }
            );
          }
        }
        launch();
      });
    }

    const s1 = Object.freeze({
      evaluate: s1Evaluate,
      noul: s1Noul,
      choice: s1Choice,
      score: s1Score,
      triage: s1Triage,
    });
    props.s1 = { value: s1, enumerable: true, writable: false, configurable: false };
  }

  Object.defineProperties(globalThis, props);
})();\`;

try {
  new vm.Script(PRELUDE, { filename: "piroboros-prelude.js" }).runInContext(context);
} catch (err) {
  finalizeError("sandbox", "Failed to initialize codemode VM prelude: " + (err && err.message ? err.message : String(err)));
  process.exit(0);
}

parentPort.on("message", (msg) => {
  if (!msg || msg.type !== "call_result") return;
  if (!pendingCalls.has(msg.id)) return;
  pendingCalls.delete(msg.id);
  updatePortRef();
  if (settled || !deliverToVm) return;
  try {
    deliverToVm(
      String(msg.id),
      msg.ok ? "1" : "0",
      msg.ok ? (msg.valueJson === undefined ? "" : String(msg.valueJson)) : String(msg.error || "Tool error")
    );
  } catch (err) {
    finalizeError("sandbox", "Failed delivering tool result to VM: " + (err && err.message ? err.message : String(err)));
  }
});

// Deadlock detector: if all microtasks drain with zero pending tool calls and the script still has not settled,
// nothing in this timer-less VM can ever resolve the pending promise.
process.on("beforeExit", () => {
  if (!settled && pendingCalls.size === 0) {
    finalizeError("script", "Script suspended on an unsettled promise with no pending tool calls");
  }
});

// Compile and run the user's async function body in strict mode; intersect arrow/object-method/class-method
// syntax parses so crafted inputs (e.g. '})(); ...') cannot escape the async IIFE wrapper.
const wrapped = "(async () => { \\"use strict\\"; " + init.code + "\\n})()";
try {
  const importHook = () => {
    throw makeVmError ? makeVmError("dynamic import() is disabled in codemode") : new Error("dynamic import() is disabled in codemode");
  };
  new vm.Script("({ async __piro_v() { \\"use strict\\"; " + init.code + "\\n} })", { filename: "codemode.js" });
  new vm.Script("(class { async __piro_v() { \\"use strict\\"; " + init.code + "\\n} })", { filename: "codemode.js" });
  const userScript = new vm.Script(wrapped, {
    filename: "codemode.js",
    lineOffset: 0,
    importModuleDynamically: importHook,
  });
  const runPromise = userScript.runInContext(context);
  settleInVm(runPromise);
  updatePortRef();
} catch (err) {
  const msg = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
  const stack = err && typeof err === "object" && "stack" in err ? String(err.stack) : undefined;
  finalizeError("script", msg, stack);
}
`;
