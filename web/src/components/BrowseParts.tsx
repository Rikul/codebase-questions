import { type ReactNode, useEffect, useState } from 'react';
import { SYMBOL_GROUPS, symbolGroup } from '@cq/shared';

/** A symbol's kind as a small colored letter (ƒ function, C class, K constant, ...). */
export function KindIcon({ kind }: { kind: string }) {
  const g = symbolGroup(kind);
  const meta = SYMBOL_GROUPS.find((x) => x.id === g)!;
  return (
    <span className={`kind-icon k-${g}`} title={kind} aria-label={kind}>
      {meta.icon}
    </span>
  );
}

/** Text with the given character ranges marked. */
export function Highlighted({ text, ranges }: { text: string; ranges: [number, number][] }) {
  if (!ranges.length) return <>{text}</>;
  const out: ReactNode[] = [];
  let at = 0;
  ranges
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0])
    .forEach(([s, e], i) => {
      if (s < at) return;
      if (s > at) out.push(text.slice(at, s));
      out.push(<mark key={i}>{text.slice(s, e)}</mark>);
      at = e;
    });
  if (at < text.length) out.push(text.slice(at));
  return <>{out}</>;
}

/** The file name, with its folder muted before it. */
export function PathLabel({ path }: { path: string }) {
  const i = path.lastIndexOf('/');
  return (
    <span className="path-label" title={path}>
      {i >= 0 && <span className="muted">{path.slice(0, i + 1)}</span>}
      {path.slice(i + 1)}
    </span>
  );
}

/** Debounced value: follows `value` once it has stopped changing for `ms`. */
export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}
