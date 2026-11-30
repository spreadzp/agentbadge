"use client";

/**
 * Client-only scene canvas — Pixi never reaches SSR (dynamic import
 * with ssr:false per Next.js lazy-loading guidance). The wrapper
 * itself is thin: props pass through to the impl.
 */
import dynamic from "next/dynamic";
import type { SceneCanvasProps } from "./scene-canvas-impl";

const Impl = dynamic(() => import("./scene-canvas-impl"), {
  ssr: false,
  loading: () => (
    <div className="flex h-[420px] w-full items-center justify-center rounded-lg border border-line bg-bg font-mono text-[11px] text-faint">
      loading scene…
    </div>
  ),
});

export type { SceneCanvasProps, SceneEntityRef } from "./scene-canvas-impl";

export function SceneCanvas(props: SceneCanvasProps) {
  return <Impl {...props} />;
}
