import { useEffect, useState } from 'react';
import type { SymbolListResponse } from '@cq/shared';
import { api } from '../lib/api';
import { useRepo } from '../lib/repoContext';
import { CODE_VIEWS, type RepoUrl } from '../lib/repoUrl';
import { FilesView } from './FilesView';
import { SearchView } from './SearchView';
import { SymbolsView } from './SymbolsView';

/** The Code tab: the file explorer, the symbol list and search, as pages under one tab. */
export function CodeView({ url }: { url: RepoUrl }) {
  const { codeView, openCodeView } = url;
  const { repo } = useRepo();
  const [symbols, setSymbols] = useState<number | null>(null);
  useEffect(() => {
    let active = true;
    api<SymbolListResponse>(`/repos/${repo.id}/symbols?limit=1`).then(
      (r) => active && setSymbols(r.repoTotal),
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [repo.id, repo.status]);

  return (
    <div className="code-tab">
      <nav className="seg-tabs code-nav" aria-label="Code">
        {CODE_VIEWS.map((v) => (
          <button
            key={v.id}
            className={codeView === v.id ? 'active' : ''}
            aria-current={codeView === v.id ? 'page' : undefined}
            onClick={() => openCodeView(v.id)}
          >
            {v.label}
            {v.id === 'symbols' && symbols !== null && <span className="muted count">{symbols.toLocaleString()}</span>}
          </button>
        ))}
      </nav>
      <div className="code-page">
        {codeView === 'symbols' ? <SymbolsView url={url} /> : codeView === 'search' ? <SearchView url={url} /> : <FilesView url={url} />}
      </div>
    </div>
  );
}
