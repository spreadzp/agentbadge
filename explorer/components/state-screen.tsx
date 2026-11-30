/**
 * Empty / error states (D-266-16, G27) — each condition gets a
 * distinct, honest screen. Semantic empties (200-level `state`
 * markers) are never styled as failures; technical errors keep an
 * error tone and never masquerade as a pretty empty scene.
 */
import type { ExplorerEmptyState } from "@/lib/contract";
import type { MountErrorCode } from "@/lib/mount";

interface StateSpec {
  tone: "empty" | "error";
  title: string;
  body: string;
}

const EMPTY_SPECS: Record<ExplorerEmptyState, StateSpec> = {
  EMPTY_WORLD: {
    tone: "empty",
    title: "Empty world",
    body: "This world has no published processes right now — honest rarity, not a failure.",
  },
  NO_PUBLIC_PROCESSES: {
    tone: "empty",
    title: "No public processes",
    body: "Nothing has been published to the explorer yet. The publication registry is empty.",
  },
  NO_REPLAY_AVAILABLE: {
    tone: "empty",
    title: "No replay available",
    body: "No recorded timeline exists for this process — nothing to replay.",
  },
};

const ERROR_SPECS: Record<string, StateSpec> = {
  PROCESS_HIDDEN: {
    tone: "error",
    title: "Process withdrawn",
    body: "This process was removed from the public registry. The link is known but no longer published.",
  },
  NOT_FOUND: {
    tone: "error",
    title: "Not found",
    body: "Unknown id — this object was never published to the explorer.",
  },
  DATA_UNAVAILABLE: {
    tone: "error",
    title: "Data unavailable",
    body: "The canonical source could not be read. This is an honest error, not an empty scene.",
  },
  SOURCE_UNAVAILABLE: {
    tone: "error",
    title: "Source unavailable",
    body: "The canonical source is temporarily unreachable.",
  },
  RATE_LIMITED: {
    tone: "error",
    title: "Rate limited",
    body: "Too many requests — the public API caps anonymous polling.",
  },
  CONTRACT_DRIFT: {
    tone: "error",
    title: "Contract drift",
    body: "The upstream response did not match the explorer.v1 contract — the view is withheld rather than rendered wrong.",
  },
  UNAVAILABLE: {
    tone: "error",
    title: "Unavailable",
    body: "The explorer API is unreachable right now.",
  },
};

const MOUNT_SPECS: Record<MountErrorCode, StateSpec> = {
  MAP_NOT_FOUND: {
    tone: "error",
    title: "Unknown map",
    body: "No such map is registered on the platform.",
  },
  INVALID_DESCRIPTOR: {
    tone: "error",
    title: "Invalid map package",
    body: "The map descriptor failed contract validation and was refused before mount.",
  },
  INVALID_PACKAGE: {
    tone: "error",
    title: "Invalid map package",
    body: "The package failed schema validation and was refused before mount.",
  },
  UNKNOWN_ADAPTER: {
    tone: "error",
    title: "Unknown adapter",
    body: "The package names an adapter that is not in the trusted registry — package code is never executed.",
  },
  PACKAGE_OVERSIZE: {
    tone: "error",
    title: "Package too large",
    body: "The package exceeds the serialized-size limit and was refused before mount.",
  },
  TOO_MANY_OBJECTS: {
    tone: "error",
    title: "Too many objects",
    body: "The package declares more scene objects than the runtime allows. Mount refused.",
  },
  URL_NOT_ALLOWED: {
    tone: "error",
    title: "URL not allowed",
    body: "Packages cannot carry arbitrary URLs — assets resolve only through the local allowlist.",
  },
  UNKNOWN_ASSET_TYPE: {
    tone: "error",
    title: "Unknown asset type",
    body: "An asset reference uses a type outside the whitelist. Mount refused.",
  },
  TEXT_TOO_LONG: {
    tone: "error",
    title: "Text too long",
    body: "A package text field exceeds the runtime limit. Mount refused.",
  },
  INCOMPATIBLE_SHELL_API: {
    tone: "error",
    title: "Incompatible map",
    body: "This map targets a shell API version the shell does not support. Mount refused.",
  },
  UNSUPPORTED_SCHEMA_VERSION: {
    tone: "error",
    title: "Unsupported schema",
    body: "The map was authored against a contract schema this shell cannot read. Mount refused.",
  },
  UNSUPPORTED_COORDINATE_SPACE: {
    tone: "error",
    title: "Unsupported coordinate space",
    body: "This shell renders SCHEMATIC maps only — the map's space is reserved but not drawable yet.",
  },
  API_UNAVAILABLE: {
    tone: "error",
    title: "API unavailable",
    body: "The map could not be fetched — the explorer API did not answer.",
  },
};

function Screen({
  spec,
  code,
  detail,
}: {
  spec: StateSpec;
  code: string;
  detail?: string;
}) {
  const isErr = spec.tone === "error";
  return (
    <section
      role={isErr ? "alert" : "status"}
      className={`rounded-xl border p-8 text-center ${
        isErr ? "border-warn/40 bg-warn-soft" : "border-line bg-panel"
      }`}
    >
      <div
        className={`font-mono text-[11px] uppercase tracking-[0.2em] ${
          isErr ? "text-warn" : "text-dim"
        }`}
      >
        {code}
      </div>
      <h2 className="mt-3 text-lg font-semibold text-ink">{spec.title}</h2>
      <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-dim">
        {spec.body}
      </p>
      {detail ? (
        <p className="mx-auto mt-3 max-w-md font-mono text-[11px] text-faint">
          {detail}
        </p>
      ) : null}
    </section>
  );
}

export function EmptyStateScreen({
  state,
  detail,
}: {
  state: ExplorerEmptyState;
  detail?: string;
}) {
  // Upstream `state` strings are unchecked — an unknown value must
  // fall back to a neutral spec, never to an Object.prototype member
  // (268-08 audit M-4).
  const spec = Object.hasOwn(EMPTY_SPECS, state)
    ? EMPTY_SPECS[state]
    : EMPTY_SPECS.EMPTY_WORLD;
  return <Screen spec={spec} code={state} detail={detail} />;
}

export function ErrorStateScreen({
  code,
  detail,
}: {
  code: string;
  detail?: string;
}) {
  const spec = Object.hasOwn(ERROR_SPECS, code)
    ? ERROR_SPECS[code]!
    : ERROR_SPECS.UNAVAILABLE!;
  return <Screen spec={spec} code={code} detail={detail} />;
}

export function MountErrorScreen({
  reason,
  detail,
}: {
  reason: MountErrorCode;
  detail?: string;
}) {
  return <Screen spec={MOUNT_SPECS[reason]} code={reason} detail={detail} />;
}
