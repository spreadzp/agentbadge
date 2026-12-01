export function LoadingPanel({ label }: { label: string }) {
  return (
    <div
      role="status"
      className="rounded-xl border border-line bg-panel p-8 text-center font-mono text-[12px] text-dim"
    >
      loading {label}…
    </div>
  );
}
