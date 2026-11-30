"use client";

/**
 * ViewContext provider — the presentation context flows through the
 * whole scene tree (268-01 AC). One mechanism for LIVE and RECORDED:
 * the provider receives a derived ViewContext; components read it via
 * useViewContext(). Trust chrome (268-06) and every scene surface read
 * the same context — it complements, never replaces, the object-scope
 * trust fields on processes/steps/evidence (D-266-26).
 */
import { createContext, useContext, type ReactNode } from "react";
import type { ViewContext } from "@/lib/contract";

const ViewCtx = createContext<ViewContext | null>(null);

export function ViewContextProvider({
  context,
  children,
}: {
  context: ViewContext;
  children: ReactNode;
}) {
  return <ViewCtx.Provider value={context}>{children}</ViewCtx.Provider>;
}

/** Read the mounted view's presentation context. Throws outside a
 *  mounted view — a component that renders without context is a bug,
 *  not a state (trust labels must never silently miss their axes). */
export function useViewContext(): ViewContext {
  const ctx = useContext(ViewCtx);
  if (ctx === null) {
    throw new Error("useViewContext outside ViewContextProvider");
  }
  return ctx;
}
