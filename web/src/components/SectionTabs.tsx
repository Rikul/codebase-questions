import { TABS, type TabId } from '../lib/repoUrl';
import { usePopup } from '../lib/usePopup';
import { Chevron } from './SidePanel';

/** The project's sections: a row of tabs, or where they do not fit, a button that opens a menu of all of them. */
export function SectionTabs({ tab, onTab }: { tab: TabId; onTab: (tab: TabId) => void }) {
  const { open, setOpen, ref } = usePopup<HTMLElement>();
  return (
    <>
      <nav className="tabs" aria-label="Sections">
        {TABS.map((t) => (
          <button key={t.id} className={`tab ${tab === t.id ? 'active' : ''}`} onClick={() => onTab(t.id)}>
            {t.label}
          </button>
        ))}
      </nav>
      <nav className="section-menu" aria-label="Sections" ref={ref}>
        <button className="fold-btn" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <b className="grow">{TABS.find((t) => t.id === tab)?.label}</b>
          <span className="muted small">All sections</span>
          <Chevron />
        </button>
        {open && (
          <div className="section-grid">
            {TABS.map((t) => (
              <button
                key={t.id}
                aria-current={tab === t.id ? 'page' : undefined}
                onClick={() => {
                  setOpen(false);
                  onTab(t.id);
                }}
              >
                {t.label}
              </button>
            ))}
          </div>
        )}
      </nav>
    </>
  );
}
