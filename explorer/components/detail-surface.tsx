"use client";

/**
 * EPIC-268 / SLICE-268-05 — the ONE detail surface (r5 Q7): Detail /
 * Timeline / Replay-controls as sections of a single view, never
 * three subsystems.
 *
 * Replay is presentation over the FIXED canonical timeline
 * (D-266-28): the only legal states are positions on the recorded
 * event list (G23), controls create no platform/financial events and
 * never recompute verdicts. Every object carries its own trust
 * fields (G53 — no aggregated "green"). Synthetic evidence is
 * visually distinct with values (D-266-11); advisory flags carry
 * human explanations ("requires policy review", not a verdict).
 */
import { useEffect, useMemo, useState } from "react";
import { SceneCanvas, type SceneEntityRef } from "./scene-canvas";
import { SnapshotStamp } from "./snapshot-stamp";
import { TrustBanner } from "./trust-banner";
import { detailToScene } from "@/lib/detail-scene";
import { layoutNodes } from "@/lib/iso";
import { explainFlag } from "@/lib/advisory";
import {
  clampCursor,
  maxCursor,
  replayState,
  REPLAY_BASE_MS,
  REPLAY_SPEEDS,
  type ReplaySpeed,
} from "@/lib/replay";
import { hrefHost, safeHref, shortId, statusMark } from "@/lib/format";
import type {
  ExplorerEvidenceRef,
  ExplorerProcessDetail,
  ExplorerStep,
  ExplorerViewMode,
  SnapshotMeta,
} from "@/lib/contract";

const MONO = "font-mono";
const chip = `${MONO} rounded border border-line px-2 py-0.5 text-[10px] text-dim`;
const sectionTitle = `${MONO} text-[11px] uppercase tracking-[0.2em] text-dim`;
const cell = "rounded-lg border border-line bg-panel px-4 py-3";

// ─── small verbatim atoms ─────────────────────────────────────────

function Field({ k, v }: { k: string; v?: string }) {
  return v ? (
    <span className={`${MONO} text-[11px] text-faint`}>
      {k} <span className="text-dim">{v}</span>
    </span>
  ) : null;
}

function EvidenceCard({ ev }: { ev: ExplorerEvidenceRef }) {
  return (
    <li className={`${cell} ${MONO} text-[11px]`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-ink">{ev.type}</span>
        {ev.synthetic ? (
          <span className="rounded border border-warn/50 bg-warn-soft px-1.5 py-0.5 text-[10px] text-warn">
            SYNTHETIC
          </span>
        ) : null}
      </div>
      <div className="mt-1 text-faint">hash {shortId(ev.hash, 18)}</div>
      <div className="mt-1 flex flex-wrap gap-x-3 text-faint">
        {ev.verdict ? (
          <span>
            verdict <span className="text-warn">{ev.verdict}</span>
          </span>
        ) : null}
        {ev.issuedAt ? <span>{ev.issuedAt}</span> : null}
        {ev.issuer?.label ? <span>issuer {ev.issuer.label}</span> : null}
        {ev.issuer?.type ? <span>issuer-type {ev.issuer.type}</span> : null}
        {ev.issuerIsParty ? <span>issuer=party</span> : null}
        {ev.issuerIsCounterparty ? <span>issuer=counterparty</span> : null}
      </div>
      {ev.verifyUrl ? (
        safeHref(ev.verifyUrl) ? (
          <a
            href={safeHref(ev.verifyUrl)}
            target="_blank"
            rel="noreferrer"
            className="mt-1 inline-block text-[10px] text-link hover:underline"
          >
            verify: {hrefHost(safeHref(ev.verifyUrl)!)} ↗
          </a>
        ) : (
          // Unsafe scheme (javascript:/data:/garbage) — shown as text,
          // never clickable (268-08 F-1).
          <span className="mt-1 inline-block text-[10px] text-faint">
            verification link withheld — unsafe scheme
          </span>
        )
      ) : null}
    </li>
  );
}

function StepCard({ step }: { step: ExplorerStep }) {
  return (
    <li className={`${cell}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className={`${MONO} text-[12px] text-ink`}>
          {step.index} · {step.stepId}
        </span>
        <span className={`${MONO} text-[11px] text-warn`}>
          {statusMark(step.status)}
        </span>
      </div>
      <div className="mt-1 flex flex-wrap gap-x-3">
        <Field k="kind" v={step.kind} />
        <Field k="label" v={step.label} />
        <Field
          k="reality"
          v={step.reality}
        />
        {step.provenance?.rolesAssertedBy ? (
          <Field
            k="rolesAssertedBy"
            v={shortId(step.provenance.rolesAssertedBy, 14)}
          />
        ) : null}
      </div>
      {step.participants?.length ? (
        <ul className="mt-2 flex flex-wrap gap-1.5">
          {step.participants.map((p, i) => (
            <li key={i} className={chip} title={p.address}>
              {p.slot}
              {p.label ? ` · ${p.label}` : ""}
              {p.type ? ` · ${p.type}` : ""}
              {p.address ? ` · ${shortId(p.address, 10)}` : ""}
            </li>
          ))}
        </ul>
      ) : null}
      {step.evidence?.length ? (
        <ul className="mt-2 grid gap-1.5">
          {step.evidence.map((e, i) => (
            <EvidenceCard key={i} ev={e} />
          ))}
        </ul>
      ) : null}
      {step.advisoryFlags?.length ? (
        <ul className="mt-2 space-y-1">
          {step.advisoryFlags.map((f) => {
            const x = explainFlag(f);
            return (
              <li
                key={f}
                className="rounded border border-warn/30 bg-warn-soft px-2 py-1.5 text-[11px]"
              >
                <span className={`${MONO} text-warn`}>{f}</span>
                <span className="text-dim"> — {x.body}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
    </li>
  );
}

// ─── the surface ───────────────────────────────────────────────────

export function DetailSurface({
  process,
  snapshot,
  viewMode,
}: {
  process: ExplorerProcessDetail;
  snapshot: SnapshotMeta;
  /** Resolved owning-world mode (268-08 H-2) — undefined means the
   *  mode is unspecified and the banner must not imply LIVE. */
  viewMode?: ExplorerViewMode;
}) {
  // One ordering for list + replay: declared ordinal (268-08 — the
  // covered prefix and the list must agree even if upstream sends
  // entries out of order).
  const timeline = useMemo(
    () => [...process.timeline].sort((a, b) => a.ordinal - b.ordinal),
    [process.timeline],
  );
  const max = maxCursor(timeline);
  const [cursor, setCursor] = useState(max);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<ReplaySpeed>(1);
  const [selected, setSelected] = useState<SceneEntityRef | null>(null);

  const replay = useMemo(
    () => replayState(process, cursor),
    [process, cursor],
  );
  const scene = useMemo(() => detailToScene(process), [process]);
  const layout = useMemo(
    () => layoutNodes(scene.model.nodes, scene.positions),
    [scene],
  );
  const activeIds = useMemo(
    () =>
      new Set(
        [...replay.activeStepIds].map((s) => scene.nodeIdFor(s)),
      ),
    [replay, scene],
  );

  useEffect(() => {
    if (!playing) return;
    const iv = setInterval(() => {
      setCursor((c) => {
        if (c >= max) {
          setPlaying(false);
          return c;
        }
        return c + 1;
      });
    }, REPLAY_BASE_MS / speed);
    return () => clearInterval(iv);
  }, [playing, speed, max]);

  const at = (i: number) => setCursor(clampCursor(i, timeline));

  return (
    <div>
      {/* Mandatory trust chrome — the object's own axes + provenance,
          shell-rendered; not derived from any package content (G52). */}
      <TrustBanner
        axes={{
          reality: process.trust.reality,
          environment: process.trust.environment,
          operatingMode: process.trust.operatingMode,
          ...(viewMode ? { viewMode } : {}),
        }}
        trust={process.trust}
      />
      {/* header — per-object trust, no aggregate */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className={`${MONO} text-[11px] uppercase tracking-[0.2em] text-dim`}>
            {process.sourceRef.type} · {process.sourceRef.id}
          </div>
          <h1 className={`mt-1 ${MONO} text-lg text-ink`}>
            {shortId(process.processId, 28)}
          </h1>
        </div>
        <SnapshotStamp snapshot={snapshot} />
      </div>
      <div className="mb-4 flex flex-wrap gap-x-4 gap-y-1">
        <span className={`${MONO} text-[12px] text-warn`}>
          {statusMark(process.status)}
        </span>
        <span className={`${MONO} text-[12px] text-dim`}>{process.reality}</span>
        <span className={`${MONO} text-[12px] text-dim`}>{process.environment}</span>
        <span className={`${MONO} text-[12px] text-dim`}>{process.operatingMode}</span>
        {process.domain ? (
          <span className={`${MONO} text-[12px] text-dim`}>{String(process.domain)}</span>
        ) : null}
        <span className={`${MONO} text-[11px] text-faint`}>
          provenance {process.trust.provenanceStatus} · verification{" "}
          {process.trust.verificationStatus}
          {process.trust.verificationDetail
            ? ` · ${process.trust.verificationDetail}`
            : ""}
        </span>
      </div>

      {/* ── replay ── presentation over a fixed timeline */}
      <section aria-label="Replay" className={`${cell} border-warn/30`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className={sectionTitle}>
            replay · recorded playback — fixed timeline
          </span>
          <span className={`${MONO} text-[10px] text-faint`}>
            presentation only — no platform events, no verdict recompute
          </span>
        </div>
        {timeline.length === 0 ? (
          <p className={`mt-3 ${MONO} text-[12px] text-faint`}>
            no timeline events recorded — replay has nothing to play
          </p>
        ) : (
          <>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  if (!playing && cursor >= max) setCursor(0);
                  setPlaying(!playing);
                }}
                aria-label={playing ? "Pause replay" : "Play replay"}
                className={`${chip} text-ink`}
              >
                {playing ? "⏸ pause" : "▶ play"}
              </button>
              <input
                type="range"
                min={0}
                max={max}
                value={cursor}
                onChange={(e) => {
                  setPlaying(false);
                  at(Number(e.target.value));
                }}
                aria-label="Scrub timeline position"
                className="min-w-40 flex-1 accent-[#56e39b]"
              />
              {REPLAY_SPEEDS.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setSpeed(s)}
                  aria-pressed={speed === s}
                  className={`${chip} ${speed === s ? "border-ink text-ink" : ""}`}
                >
                  {s}×
                </button>
              ))}
              <span className={`${MONO} text-[11px] text-dim`}>
                event {replay.cursor + 1}/{timeline.length}
                {replay.lastEvent
                  ? ` · ordinal ${replay.lastEvent.ordinal} · ${replay.lastEvent.kind}`
                  : ""}
              </span>
            </div>
            <div className="mt-3">
              <SceneCanvas
                model={scene.model}
                layout={layout}
                selected={selected}
                onSelect={setSelected}
                activeIds={activeIds}
                describedBy="canonical-timeline"
              />
            </div>
            {selected ? (
              <div
                aria-live="polite"
                className={`mt-2 flex items-center justify-between rounded border border-line bg-bg px-3 py-1.5 ${MONO} text-[11px] text-dim`}
              >
                <span>
                  selected {selected.kind}{" "}
                  <span className="text-ink">{selected.label}</span> ·{" "}
                  <span className="text-faint">
                    {selected.sourceRef.type}:{selected.sourceRef.id}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => setSelected(null)}
                  className="text-[10px] text-faint hover:text-ink"
                >
                  deselect
                </button>
              </div>
            ) : null}
            <p className={`mt-2 ${MONO} text-[10px] text-faint`}>
              state at this position is deterministic — steps lit are
              exactly the steps with covered events; dimmed ≠ absent,
              just not yet covered (G23/G39).
            </p>
          </>
        )}
      </section>

      {/* ── timeline — always available, not replay-only; this is
          also the canvas's text alternative (aria-describedby) ── */}
      <section aria-label="Timeline" className="mt-6">
        <h2 className={sectionTitle}>
          canonical timeline — canvas text equivalent
        </h2>
        <ol
          id="canonical-timeline"
          className={`mt-3 space-y-1 ${MONO} text-[12px]`}
        >
          {timeline.map((t, i) => {
            const covered = i <= replay.cursor;
            return (
              <li key={t.ordinal}>
                <button
                  type="button"
                  onClick={() => {
                    setPlaying(false);
                    at(i);
                  }}
                  {...(i === replay.cursor
                    ? { "aria-current": "true" as const }
                    : {})}
                  aria-label={`go to event ${i + 1} of ${timeline.length}: ${t.kind}`}
                  className={`flex w-full flex-wrap gap-x-3 gap-y-0.5 border-l px-3 py-1 text-left ${
                    covered
                      ? "border-ink/60 bg-panel/60 text-ink"
                      : "border-line text-faint"
                  }`}
                >
                  <span className="text-faint">#{t.ordinal}</span>
                  <span className={covered ? "text-ink" : "text-dim"}>
                    {t.kind}
                  </span>
                  <span className="text-dim">{t.ts}</span>
                  {t.stepRef ? (
                    <span className="text-faint">{t.stepRef}</span>
                  ) : null}
                  {t.producer ? (
                    <span className="text-faint">by {t.producer}</span>
                  ) : null}
                  {t.reality ? (
                    <span className="text-faint">{t.reality}</span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ol>
      </section>

      {/* ── detail — per-object statuses, no aggregate ── */}
      <section aria-label="Steps" className="mt-6">
        <h2 className={sectionTitle}>
          steps — each carries its own status
        </h2>
        <ul className="mt-3 grid gap-2">
          {process.steps.map((s) => (
            <StepCard key={s.stepId} step={s} />
          ))}
        </ul>
      </section>

      {process.evidence?.length ? (
        <section aria-label="Evidence" className="mt-6">
          <h2 className={sectionTitle}>evidence</h2>
          <ul className="mt-3 grid gap-2 sm:grid-cols-2">
            {process.evidence.map((e, i) => (
              <EvidenceCard key={i} ev={e} />
            ))}
          </ul>
        </section>
      ) : null}

      {process.economics ? (
        <section aria-label="Economics" className="mt-6">
          <h2 className={sectionTitle}>
            economics — canonical records, verbatim
          </h2>
          <ul className="mt-3 grid gap-2 sm:grid-cols-2">
            {process.economics.obligations.map((o) => (
              <li key={o.id} className={`${cell} ${MONO} text-[12px]`}>
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-ink">
                    {o.amount} {o.currency}
                  </span>
                  <span className="text-warn">{statusMark(o.status)}</span>
                </div>
                <div className="mt-1 text-[11px] text-faint">
                  {shortId(o.id, 20)}
                  {o.role ? ` · ${o.role}` : ""}
                  {o.condition ? ` · ${o.condition}` : ""}
                </div>
                {o.txRefs
                  ? Object.entries(o.txRefs).map(([k, h]) => (
                      <div key={k} className="mt-1 text-[11px] text-faint">
                        {k} tx <span className="text-dim">{shortId(h, 18)}</span>
                      </div>
                    ))
                  : null}
              </li>
            ))}
          </ul>
          <div className={`mt-2 flex flex-wrap gap-x-4 ${MONO} text-[11px] text-faint`}>
            {process.economics.outstanding !== undefined ? (
              <span>outstanding {process.economics.outstanding}</span>
            ) : null}
            {process.economics.settled !== undefined &&
            process.economics.settled !== null ? (
              <span>settled {process.economics.settled}</span>
            ) : null}
            {process.economics.metrics
              ? Object.entries(process.economics.metrics).map(([k, v]) => (
                  <span key={k}>
                    {k}{" "}
                    <span className="text-dim">
                      {typeof v === "string" ? shortId(v, 14) : String(v)}
                    </span>
                  </span>
                ))
              : null}
          </div>
        </section>
      ) : null}

      {process.advisoryFlags?.length ? (
        <section aria-label="Advisory flags" className="mt-6">
          <h2 className={sectionTitle}>advisory flags — explained</h2>
          <ul className="mt-3 space-y-1.5">
            {process.advisoryFlags.map((f) => {
              const x = explainFlag(f);
              return (
                <li key={f} className={`${cell} text-[12px]`}>
                  <span className={`${MONO} text-warn`}>{x.title}</span>
                  <span className={`${MONO} ml-2 text-faint`}>({f})</span>
                  <p className="mt-1 text-dim">{x.body}</p>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      <section aria-label="Declared limits" className="mt-6">
        <h2 className={sectionTitle}>what this view does not prove</h2>
        <ul className="mt-3 list-disc space-y-1 pl-5 text-[13px] text-dim">
          {process.limits.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      </section>
    </div>
  );
}
