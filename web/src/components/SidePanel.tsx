import { useState, type ReactNode } from 'react';

export function Chevron() {
  return (
    <svg
      className="chevron"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

/**
 * A list beside the page (conversations, reviewed files, suggested questions). On narrow screens it
 * folds into a button above the page, named `label`, and folds again once something in it is picked.
 */
export function SidePanel({ label, current, className, children }: { label: string; current?: string; className: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`side-fold ${open ? 'open' : ''}`}>
      <button className="fold-btn" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className={current ? 'muted' : 'grow'}>{label}</span>
        {current && <span className="grow fold-current">{current}</span>}
        <Chevron />
      </button>
      <nav
        className={className}
        aria-label={label}
        onClick={(e) => {
          if ((e.target as Element).closest('button')) setOpen(false);
        }}
      >
        {children}
      </nav>
    </div>
  );
}
