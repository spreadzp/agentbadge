"use client";

/**
 * Snapshot-versioned polling (D-266-8/31): foreground 15s, background
 * 45s — visibility-driven, configurable, never hardcoded into call
 * sites. Refresh is honest: a 200 carries a new snapshotVersion +
 * generatedAt; 304 keeps the last confirmed state; an error marks the
 * view stale without hiding the last good data (G27 — a technical
 * failure never pretends to be an empty scene).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { z } from "zod";
import { pollOnce } from "@/lib/api";
import type { ExplorerEnvelope, SnapshotMeta } from "@/lib/contract";

export const POLL_FG_MS = 15_000;
export const POLL_BG_MS = 45_000;

export interface PollState<T> {
  data: T;
  snapshot: SnapshotMeta;
  etag: string | null;
  /** fetch error text; null while healthy */
  error: string | null;
  /** last fetch returned a new snapshotVersion */
  lastChangeAtMs: number;
}

export function useSnapshotPoll<T>(
  path: string,
  inner: z.ZodType<T>,
  initial: ExplorerEnvelope<T>,
  opts?: { fgMs?: number; bgMs?: number },
): PollState<T> {
  const fgMs = opts?.fgMs ?? POLL_FG_MS;
  const bgMs = opts?.bgMs ?? POLL_BG_MS;
  const [state, setState] = useState<PollState<T>>({
    data: initial.data,
    snapshot: initial.snapshot,
    etag: initial.etag,
    error: null,
    lastChangeAtMs: Date.now(),
  });
  const etagRef = useRef(initial.etag);
  const versionRef = useRef(initial.snapshot.snapshotVersion);

  const tick = useCallback(async () => {
    try {
      const res = await pollOnce(path, inner, etagRef.current);
      if (res === "unchanged") return;
      etagRef.current = res.etag;
      const changed = res.snapshot.snapshotVersion !== versionRef.current;
      versionRef.current = res.snapshot.snapshotVersion;
      setState((s) => ({
        data: res.data,
        snapshot: res.snapshot,
        etag: res.etag,
        error: null,
        lastChangeAtMs: changed ? Date.now() : s.lastChangeAtMs,
      }));
    } catch (err) {
      setState((s) => ({
        ...s,
        error: err instanceof Error ? err.message : "poll failed",
      }));
    }
  }, [path, inner]);

  useEffect(() => {
    let t: ReturnType<typeof setTimeout>;
    const loop = () => {
      const interval = document.hidden ? bgMs : fgMs;
      t = setTimeout(async () => {
        await tick();
        loop();
      }, interval);
    };
    loop();
    const onVis = () => {
      clearTimeout(t);
      loop();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearTimeout(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [tick, fgMs, bgMs]);

  return state;
}
