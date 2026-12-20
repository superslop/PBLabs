export type TamperReason =
  | "websocket-patched"
  | "fetch-patched"
  | "xhr-patched"
  | "raf-patched"
  | "clock-patched"
  | "foreign-script"
  | "devtools-hook";

export interface TamperEvent {
  reason: TamperReason;
  detail: string;
  fatal: boolean; // true = sarankan putus battle, false = cukup heal/catat
}

type TamperHandler = (e: TamperEvent) => void;

const WATCHDOG_MS = 5000; // lebih longgar agar tidak membebani frame battle

let installed = false;
let watchdogTimer: ReturnType<typeof setInterval> | null = null;
let tamperHandler: TamperHandler | null = null;
let tripped = false;
let lastEvent: TamperEvent | null = null;

const clean: {
  websocket: unknown;
  fetchFn: unknown;
  xhrOpen: unknown;
  xhrSend: unknown;
  perfNow: unknown;
  raf: unknown;
  caf: unknown;
} = {
  websocket: undefined,
  fetchFn: undefined,
  xhrOpen: undefined,
  xhrSend: undefined,
  perfNow: undefined,
  raf: undefined,
  caf: undefined,
};

function notify(reason: TamperReason, detail: string, fatal: boolean): void {
  const ev: TamperEvent = { reason, detail, fatal };
  if (fatal) {
    if (tripped) return;
    tripped = true;
    lastEvent = ev;
  }
  try {
    tamperHandler?.(ev);
  } catch {
    /* handler tidak boleh mengganggu loop game */
  }
}

function harvestCleanRealm(): void {
  let iframe: HTMLIFrameElement | null = null;
  try {
    iframe = document.createElement("iframe");
    iframe.style.cssText = "position:fixed;width:0;height:0;border:0;opacity:0;pointer-events:none;";
    iframe.setAttribute("aria-hidden", "true");
    iframe.setAttribute("tabindex", "-1");
    iframe.setAttribute("sandbox", "");
    (document.documentElement || document.body).appendChild(iframe);

    const w = iframe.contentWindow as (Window & Record<string, unknown>) | null;
    if (w) {
      clean.websocket = w.WebSocket;
      clean.fetchFn = w.fetch;
      const xhr = w.XMLHttpRequest as typeof XMLHttpRequest | undefined;
      clean.xhrOpen = xhr?.prototype?.open;
      clean.xhrSend = xhr?.prototype?.send;
      clean.perfNow = w.performance?.now;
      clean.raf = w.requestAnimationFrame;
      clean.caf = w.cancelAnimationFrame;
    }
  } catch {
    /* fallback ke snapshot saat install */
  } finally {
    iframe?.remove();
  }
}

function tryLockProperty(owner: object, key: string, value: unknown): boolean {
  try {
    Object.defineProperty(owner, key, {
      value,
      writable: false,
      configurable: false,
      enumerable: true,
    });
    return true;
  } catch {
    return false;
  }
}

function healGlobal(
  key: "WebSocket" | "fetch" | "requestAnimationFrame" | "cancelAnimationFrame",
  cleanRef: unknown,
  reason: TamperReason,
  fatal: boolean
): void {
  if (typeof cleanRef !== "function") return;
  const winRecord = window as unknown as Record<string, unknown>;
  if (winRecord[key] === cleanRef) return;

  tryLockProperty(window, key, cleanRef);
  notify(reason, `${key} was modified; restored clean reference`, fatal);
}

function healPerfNow(): void {
  if (typeof clean.perfNow !== "function") return;
  if (performance.now === clean.perfNow) return;

  tryLockProperty(Performance.prototype, "now", clean.perfNow);
  // Speedhack clock manipulation cukup krusial, tapi tetap bisa disesuaikan ke fatal: false jika ingin soft-heal saja
  notify("clock-patched", "performance.now was modified; restored clean reference", true);
}

function killThreeDevtools(): void {
  try {
    const fake = new EventTarget();
    const ok = tryLockProperty(window, "__THREE_DEVTOOLS__", fake);
    if (!ok && (window as unknown as { __THREE_DEVTOOLS__?: unknown }).__THREE_DEVTOOLS__ !== fake) {
      notify("devtools-hook", "__THREE_DEVTOOLS__ already present before guard", false);
    }
  } catch {
    /* abaikan */
  }
}

function installDomGuard(): void {
  if (!document.documentElement) return;
  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        const el = node as Element;
        const scripts = el.tagName === "SCRIPT" ? [el] : Array.from(el.querySelectorAll("script"));
        for (const s of scripts) {
          const src = s.getAttribute("src") ?? "";
          const own =
            !src ||
            src.startsWith("blob:") ||
            src.startsWith("/") ||
            src.startsWith("./") ||
            src.startsWith(location.origin);
          if (!own) {
            // Tidak menghapus paksa node extension agar tidak mematahkan extension pengguna;
            // cukup catat non-fatal agar validasi server/host tetap menjadi penentu utama.
            notify("foreign-script", src.slice(0, 120), false);
          }
        }
      }
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
}

export function installClientIntegrity(onTamper?: TamperHandler): void {
  if (onTamper) tamperHandler = onTamper;
  if (installed) return;
  installed = true;

  if (typeof window === "undefined" || typeof document === "undefined") return;

  harvestCleanRealm();

  if (typeof clean.websocket !== "function") clean.websocket = window.WebSocket;
  if (typeof clean.fetchFn !== "function") clean.fetchFn = window.fetch;
  if (typeof clean.perfNow !== "function") clean.perfNow = performance.now;
  if (typeof clean.raf !== "function") clean.raf = window.requestAnimationFrame;
  if (typeof clean.caf !== "function") clean.caf = window.cancelAnimationFrame;
  if (typeof XMLHttpRequest !== "undefined") {
    if (typeof clean.xhrOpen !== "function") clean.xhrOpen = XMLHttpRequest.prototype.open;
    if (typeof clean.xhrSend !== "function") clean.xhrSend = XMLHttpRequest.prototype.send;
  }

  // Heal saat install: WebSocket & clock lebih tegas; fetch & rAF cukup heal + non-fatal
  healGlobal("WebSocket", clean.websocket, "websocket-patched", true);
  healGlobal("fetch", clean.fetchFn, "fetch-patched", false);
  healGlobal("requestAnimationFrame", clean.raf, "raf-patched", false);
  healGlobal("cancelAnimationFrame", clean.caf, "raf-patched", false);
  healPerfNow();

  killThreeDevtools();

  // Kunci hanya fungsi global utama, tanpa membekukan prototype XHR/WebSocket secara penuh
  if (typeof clean.websocket === "function") tryLockProperty(window, "WebSocket", clean.websocket);
  if (typeof clean.perfNow === "function") tryLockProperty(Performance.prototype, "now", clean.perfNow);

  installDomGuard();

  watchdogTimer = setInterval(() => {
    if (tripped) return;

    if (typeof clean.websocket === "function" && window.WebSocket !== clean.websocket) {
      healGlobal("WebSocket", clean.websocket, "websocket-patched", true);
      return;
    }

    if (typeof clean.perfNow === "function" && performance.now !== clean.perfNow) {
      healPerfNow();
      return;
    }

    if (typeof clean.fetchFn === "function" && window.fetch !== clean.fetchFn) {
      healGlobal("fetch", clean.fetchFn, "fetch-patched", false);
    }

    if (typeof clean.raf === "function" && window.requestAnimationFrame !== clean.raf) {
      healGlobal("requestAnimationFrame", clean.raf, "raf-patched", false);
    }

    if (typeof XMLHttpRequest !== "undefined") {
      const proto = XMLHttpRequest.prototype;
      if (
        (typeof clean.xhrOpen === "function" && proto.open !== clean.xhrOpen) ||
        (typeof clean.xhrSend === "function" && proto.send !== clean.xhrSend)
      ) {
        notify("xhr-patched", "XMLHttpRequest prototype method changed", false);
      }
    }
  }, WATCHDOG_MS);
}

export function stopClientIntegrity(): void {
  if (watchdogTimer) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }
}

export function isTampered(): boolean {
  return tripped;
}

export function onTamper(handler: TamperHandler): void {
  tamperHandler = handler;
  if (tripped && lastEvent) {
    try {
      handler(lastEvent);
    } catch {
      /* abaikan */
    }
  }
}
