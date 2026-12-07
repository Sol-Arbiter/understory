/* PWA support: app-shell service-worker registration + install-prompt
 * plumbing. No dependencies — the worker (public/sw.js) is hand-rolled and
 * never caches /api or /mcp, so knowledge-base content is never persisted
 * offline by the browser. */
import { useEffect, useState } from "react";

/** Register the app-shell service worker (production builds only). */
export function registerServiceWorker(): void {
  if (!import.meta.env.PROD) return;
  if (!("serviceWorker" in navigator)) return;
  if (!/^https?:$/.test(window.location.protocol)) return; // needs http(s)
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(() => {
      // The offline shell is an enhancement — failure changes nothing.
    });
  });
}

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
const listeners = new Set<() => void>();

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault(); // we decide when (and whether) to offer install
    deferredPrompt = e as BeforeInstallPromptEvent;
    for (const l of listeners) l();
  });
  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    for (const l of listeners) l();
  });
}

/** Install-prompt state for the Settings view / More sheet. */
export function usePwaInstall(): {
  canInstall: boolean;
  standalone: boolean;
  install: () => Promise<void>;
} {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    listeners.add(bump);
    return () => {
      listeners.delete(bump);
    };
  }, []);
  const standalone =
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true;
  return {
    canInstall: deferredPrompt != null,
    standalone,
    install: async () => {
      const prompt = deferredPrompt;
      if (!prompt) return;
      deferredPrompt = null;
      for (const l of listeners) l();
      await prompt.prompt();
      await prompt.userChoice.catch(() => undefined);
    },
  };
}
