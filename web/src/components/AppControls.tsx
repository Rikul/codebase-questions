import { useEffect, useState } from 'react';
import { post } from '../lib/api';
import { usePopup } from '../lib/usePopup';

// Theme cycles system -> dark -> light; 'system' follows the OS setting.
const NEXT = { system: 'dark', dark: 'light', light: 'system' } as const;
const GLYPH = { system: '◐', dark: '☾', light: '☀' } as const;
const TITLE = { system: 'Theme: follow system', dark: 'Theme: dark', light: 'Theme: light' } as const;
type Theme = keyof typeof NEXT;

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(() => {
    try {
      const saved = localStorage.getItem('theme');
      return saved === 'dark' || saved === 'light' ? saved : 'system';
    } catch {
      return 'system';
    }
  });
  useEffect(() => {
    if (theme === 'system') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('theme', theme);
    } catch {
      /* private mode: the choice just doesn't persist */
    }
  }, [theme]);
  return [theme, () => setTheme((t) => NEXT[t])] as const;
}

/** One row of the overflow menu. `href` rows navigate/download; the rest call `onClick`. */
export type AppMenuItem = {
  label: string;
  hint?: string;
  href?: string;
  onClick?: () => void | Promise<void>;
  disabled?: boolean;
  title?: string;
  /** Opens in a new tab. */
  external?: boolean;
  /** Only on narrow screens, where the page has no room for it outside the menu. */
  narrowOnly?: boolean;
};

function SignOutIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <path d="M16 17l5-5-5-5" />
      <path d="M21 12H9" />
    </svg>
  );
}

export function SyncIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 0 1-15.5 6.2L3 16" />
      <path d="M3 21v-5h5" />
      <path d="M3 12a9 9 0 0 1 15.5-6.2L21 8" />
      <path d="M21 3v5h-5" />
    </svg>
  );
}

/**
 * App-level controls: an icon-only theme toggle, an icon-only sign-out, and an overflow
 * menu holding the page's own actions (`items`, e.g. Export and Re-analyze on a repo page)
 * followed by "Add device". Icons only, so the bars stay short.
 * Rendered in the top bar, and in the repo header on repo pages.
 */
export function AppControls({ onLogout, authDisabled, items = [] }: { onLogout: () => void; authDisabled: boolean; items?: AppMenuItem[] }) {
  const [theme, cycle] = useTheme();
  const { open, setOpen, ref } = usePopup<HTMLDivElement>();
  const [code, setCode] = useState<string | null>(null);
  const addDevice = async () => {
    setOpen(false);
    setCode((await post<{ code: string }>('/auth/rotate')).code);
  };
  const run = async (item: AppMenuItem) => {
    setOpen(false);
    await item.onClick?.();
  };

  const hasAccount = !authDisabled;
  // Without page actions or an account row there is nothing to put in the menu.
  const hasMenu = items.length > 0 || hasAccount;

  return (
    <div className="app-controls" ref={ref}>
      <button className="btn sm ghost icon" onClick={cycle} title={TITLE[theme]} aria-label={TITLE[theme]}>
        {GLYPH[theme]}
      </button>
      {hasAccount && (
        <button
          className="btn sm ghost icon"
          title="Sign out"
          aria-label="Sign out"
          onClick={async () => {
            await post('/auth/logout');
            onLogout();
          }}
        >
          <SignOutIcon />
        </button>
      )}
      {hasMenu && (
        <div className="menu-anchor">
          <button className="btn sm ghost icon" onClick={() => setOpen((o) => !o)} title="More" aria-label="More" aria-haspopup="menu" aria-expanded={open}>
            ⋯
          </button>
          {open && (
            <div className="menu-pop" role="menu">
              {items.map((item) =>
                item.href ? (
                  <a
                    key={item.label}
                    className={`link-row ${item.narrowOnly ? 'narrow-only' : ''}`}
                    role="menuitem"
                    target={item.external ? '_blank' : undefined}
                    rel={item.external ? 'noreferrer' : undefined}
                    href={item.disabled ? undefined : item.href}
                    title={item.title}
                    aria-disabled={item.disabled}
                    onClick={() => setOpen(false)}
                  >
                    <span className="grow">
                      {item.label}
                      {item.hint && <div className="muted small">{item.hint}</div>}
                    </span>
                  </a>
                ) : (
                  <button key={item.label} className="link-row" role="menuitem" disabled={item.disabled} title={item.title} onClick={() => run(item)}>
                    <span className="grow">
                      {item.label}
                      {item.hint && <div className="muted small">{item.hint}</div>}
                    </span>
                  </button>
                ),
              )}
              {items.length > 0 && hasAccount && <div className="menu-sep" />}
              {hasAccount && (
                <button className="link-row" role="menuitem" onClick={addDevice}>
                  <span className="grow">
                    Add device
                    <div className="muted small">One-time sign-in code for another device</div>
                  </span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {code && (
        <div className="modal-back" onClick={() => setCode(null)}>
          <div className="card login" onClick={(e) => e.stopPropagation()} style={{ textAlign: 'center' }}>
            <h3>One-time access code</h3>
            <p className="muted small">Enter it on the other device. It works once and replaces any unused code.</p>
            <div style={{ fontFamily: 'var(--mono)', fontSize: 24, letterSpacing: 2, margin: '14px 0' }}>{code}</div>
            <button className="btn" onClick={() => navigator.clipboard?.writeText(code)}>
              Copy
            </button>{' '}
            <button className="btn primary" onClick={() => setCode(null)}>
              Done
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
