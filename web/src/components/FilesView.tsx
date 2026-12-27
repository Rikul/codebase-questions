import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigationType } from 'react-router-dom';
import type { FileNode, StaticFindingList } from '@cq/shared';
import { api } from '../lib/api';
import { RepoContext, useRepo } from '../lib/repoContext';
import type { RepoUrl } from '../lib/repoUrl';
import { CodeViewer } from './CodeViewer';
import { ExplainPanel, type CodeFlag, type ExplainSubject } from './ExplainPanel';
import { FileExplorer, PathBar } from './FileExplorer';

function findNode(node: FileNode, p: string): FileNode | null {
  if (node.path === p || (!p && node.type === 'dir')) return node;
  for (const c of node.children ?? []) {
    if (c.path === p || p.startsWith(c.path + '/')) {
      const hit = findNode(c, p);
      if (hit) return hit;
    }
  }
  return null;
}

/** A file (or directory) to show, optionally explaining a symbol or highlighting a line range. A new object re-applies it. */
export interface FileTarget {
  path: string;
  symbol?: { name?: string; line?: number };
  startLine?: number;
  endLine?: number;
  /** Line to scroll to, without highlighting it (a jump target, or where Back returns to). */
  at?: number;
}

/** On narrow screens the details panel covers the code (same width as in styles.css). */
const isNarrow = () => window.matchMedia('(max-width: 860px)').matches;

/** The explorer, or (when the URL names a file) its source with the details panel beside it. */
export function FilesView({ url }: { url: RepoUrl }) {
  const { fileTarget: target, showFile, markFilePosition, fileHref } = url;
  const ctx = useRepo();
  const { repo, openCommit, openReview, openStatic } = ctx;
  const [tree, setTree] = useState<FileNode | null>(null);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [jumps, setJumps] = useState(0);
  const [file, setFile] = useState<any>(null);
  const [idents, setIdents] = useState<Set<string>>(new Set());
  const [subject, setSubject] = useState<ExplainSubject | null>(null);
  const [showDetails, setShowDetails] = useState(() => !isNarrow());
  const [blameOn, setBlameOn] = useState(false);
  const [blameData, setBlameData] = useState<any[] | null>(null);
  const [blameNote, setBlameNote] = useState<string | null>(null);
  const view = useRef<HTMLDivElement>(null);
  // A ref: switching the panel's tab also changes it, and must not reset what the panel explains.
  const wentBack = useRef(false);
  wentBack.current = useNavigationType() === 'POP';

  const targetPath = target ? target.path.replace(/^\.?\//, '').replace(/\/+$/, '') : '';
  const node = useMemo(() => (tree ? findNode(tree, targetPath) : null), [tree, targetPath]);
  const dir = node?.type === 'dir' ? node : null;
  /** The open file; null while the explorer is shown, or until the tree tells files from folders. */
  const path = tree && !dir ? targetPath : null;

  // Findings from external static analysis tools (the built-in patterns show as ⚠ chips from the file's meta).
  const [toolHits, setToolHits] = useState<
    { tool: string; ruleId: string; severity: string; startLine?: number | null; endLine?: number | null; message: string }[]
  >([]);
  useEffect(() => {
    setToolHits([]);
    if (!path) return;
    let active = true;
    api<StaticFindingList>(`/repos/${repo.id}/static-findings?toolsOnly=true&limit=50&path=${encodeURIComponent(path)}`).then(
      (r) => active && setToolHits(r.findings),
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [repo.id, repo.status, path]);
  useEffect(() => {
    setBlameData(null);
    setBlameNote(null);
    if (!blameOn || !path) return;
    let active = true; // ignore responses for a file the user has already left
    api<any>(`/repos/${repo.id}/blame?path=${encodeURIComponent(path)}`).then(
      (r) => {
        if (active) r.available ? setBlameData(r.ranges) : setBlameNote(r.reason);
      },
      (e) => active && setBlameNote(e.message),
    );
    return () => {
      active = false;
    };
  }, [blameOn, path, repo.id]);

  useEffect(() => {
    let active = true;
    api<FileNode>(`/repos/${repo.id}/files`).then(
      (t) => active && setTree(t),
      (e) => active && setTreeError((e as Error).message),
    );
    return () => {
      active = false;
    };
  }, [repo.id]);
  // The URL says what the panel explains, so Back restores it: a symbol, or else the file. A link to lines
  // in the file of an explained selection (which is not in the URL) keeps that explanation.
  useEffect(() => {
    if (!path || !target) return setSubject(null);
    setSubject((s) =>
      target.symbol ? { path, symbol: target.symbol } : target.startLine && !wentBack.current && s?.snippet && s.path === path ? s : { path },
    );
    if (target.symbol) setShowDetails(true);
    else if (target.startLine && isNarrow()) setShowDetails(false);
  }, [target, path]);
  useEffect(() => {
    setFile(null);
    setIdents(new Set());
    if (!path) return;
    let active = true;
    api<any>(`/repos/${repo.id}/files?path=${encodeURIComponent(path)}`).then(
      (f) => active && setFile(f),
      () => active && setFile({ error: true }),
    );
    api<string[]>(`/repos/${repo.id}/identifiers?path=${encodeURIComponent(path)}`).then(
      (l) => active && setIdents(new Set(l)),
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [repo.id, path]);

  /** Record the line in the middle of the screen on this history entry, so Back returns to it. */
  const markPosition = () => {
    const box = view.current?.querySelector('.code-scroll')?.getBoundingClientRect();
    if (!box) return;
    const middle = box.top + box.height / 2;
    const rows = view.current!.querySelectorAll<HTMLElement>('tr[data-ln]');
    // Rows are in order, so the one in the middle can be found without measuring every row.
    let [lo, hi] = [0, rows.length - 1];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rows[mid].getBoundingClientRect().bottom < middle) lo = mid + 1;
      else hi = mid;
    }
    if (rows[lo]) markFilePosition(Number(rows[lo].dataset.ln));
  };
  // Opening anything goes through the URL, so it gets a history entry.
  const go = (t: FileTarget) => {
    const same =
      target &&
      t.path === target.path &&
      t.startLine === target.startLine &&
      (t.endLine ?? t.startLine) === target.endLine &&
      (t.symbol ? t.symbol.name === target.symbol?.name && t.symbol.line === target.symbol?.line : !target.symbol || Boolean(t.startLine));
    // Already here: another entry would make Back do nothing.
    if (same) {
      showFile(t, { replace: true });
      setJumps((n) => n + 1);
      // An explained selection is not in the URL, so the URL not changing does not mean the panel shows this.
      if (t.symbol || !t.startLine) setSubject({ path: path!, symbol: t.symbol });
      return;
    }
    markPosition();
    showFile(t);
  };
  // What a pending definition lookup goes by when it is answered: the latest render's go() and target (null
  // once the view is gone), and whether something else was clicked since.
  const latest = useRef<{ go: typeof go; target: typeof target } | null>(null);
  useEffect(() => {
    latest.current = { go, target };
    return () => {
      latest.current = null;
    };
  });
  const lookups = useRef(0);
  // A selection is explained in place.
  const explainSelection = (snippet: ExplainSubject['snippet']) => {
    lookups.current++;
    setSubject({ path: path!, snippet });
    setShowDetails(true);
  };
  // Clicking a name jumps to its definition, in this file or the one it is imported from. Unresolved
  // names (package members, ambiguous names) are explained where they are.
  const onIdentifier = async (name: string, line: number) => {
    const here = path;
    if (!here) return;
    const lookup = ++lookups.current;
    const def = await api<{ path: string; line: number; name: string } | { package: string } | null>(
      `/repos/${repo.id}/definition?path=${encodeURIComponent(here)}&line=${line}&name=${encodeURIComponent(name)}`,
    ).catch(() => null);
    const now = latest.current;
    if (!now || now.target !== target || lookups.current !== lookup) return; // the user moved on meanwhile
    const to = def && 'path' in def ? { path: def.path, name: def.name, line: def.line } : { path: here, name, line };
    now.go({ path: to.path, symbol: { name: to.name, line: to.line }, at: to.line });
    // The name clicked can be the symbol already explained, with the panel hidden.
    setShowDetails(true);
  };

  const flags = useMemo<CodeFlag[]>(
    () => [
      ...((file?.meta?.security ?? []) as { kind: string; line: number; detail?: string }[])
        .filter((s) => s.kind !== 'auth')
        .map((s) => ({ label: `Flagged pattern: ${s.kind}`, kind: s.kind, line: s.line, detail: s.detail })),
      ...toolHits.map((h) => ({
        label: h.message,
        line: h.startLine ?? undefined,
        endLine: h.endLine ?? undefined,
        detail: `${h.tool} · ${h.severity} · ${h.ruleId}`,
      })),
    ],
    [file, toolHits],
  );
  // Citations in the panel open through go() too, so Back returns to where they were clicked.
  const panelCtx = { ...ctx, openCode: (p: string) => go({ path: p }), openTarget: go };

  if (treeError) return <div className="error-box grow">Could not load the files: {treeError}</div>;
  if (!tree)
    return (
      <div className="empty grow">
        <span className="spinner" />
      </div>
    );
  if (dir) return <FileExplorer key={dir.path} repoName={repo.name} tree={tree} dir={dir} hrefFor={fileHref} />;
  if (!path) return null;

  const parent = findNode(tree, path.split('/').slice(0, -1).join('/'));
  const siblings = (parent?.children ?? []).filter((c) => c.type === 'file');
  const hist = file?.meta?.history;
  const highlighted = target?.startLine ?? null;
  const activeLine = subject?.path === path ? (subject.symbol?.line ?? subject.snippet?.startLine ?? null) : null;
  return (
    <div className="files">
      <PathBar repoName={repo.name} path={path} file={{ tree, siblings }} hrefFor={fileHref} onLeave={markPosition}>
        <button
          className={`btn sm ${blameOn ? 'on' : ''}`}
          aria-pressed={blameOn}
          onClick={() => setBlameOn((b) => !b)}
          title="Show who last changed each line"
        >
          Blame
        </button>
        <button className="btn sm" onClick={() => openReview(path)} title="Review this file for bugs, security and design issues">
          Review
        </button>
        <button className={`btn sm ${showDetails ? 'on' : ''}`} aria-pressed={showDetails} onClick={() => setShowDetails((s) => !s)}>
          Details
        </button>
      </PathBar>
      <div className="file-work">
        <div className="file-view" ref={view}>
          {!file && (
            <div className="empty">
              <span className="spinner" />
            </div>
          )}
          {file?.error && <div className="error-box">Could not load {path}</div>}
          {blameOn && blameNote && <div className="small muted file-note">{blameNote}</div>}
          {file && !file.error && (
            <CodeViewer
              code={file.content}
              lang={file.lang}
              full
              title={
                <>
                  {file.content.split('\n').length} lines · {file.lang ?? 'text'}
                  {file.meta?.isEntry && ' · entry point'}
                  {file.meta?.isTest && ' · test'}
                  {hist && (
                    <>
                      {' · changed '}
                      <button className="plain-btn link" onClick={() => openCommit(hist.lastSha, file.path)}>
                        {String(hist.lastAt).slice(0, 10)}
                      </button>{' '}
                      by {hist.lastBy}
                    </>
                  )}
                </>
              }
              identifiers={idents}
              activeLine={activeLine === highlighted ? null : activeLine}
              highlightStart={highlighted}
              highlightEnd={target?.endLine ?? null}
              blame={blameOn ? blameData : null}
              onBlameClick={(sha) => openCommit(sha, file.path)}
              scrollLine={target?.at ?? null}
              scrollAgain={jumps}
              onIdentifierClick={onIdentifier}
              onExplainSelection={explainSelection}
            />
          )}
        </div>
        {subject && showDetails && (
          <RepoContext.Provider value={panelCtx}>
            <ExplainPanel
              key={JSON.stringify(subject)}
              subject={subject}
              flags={flags}
              tab={url.detail}
              onTab={url.setDetail}
              onOpen={go}
              onStatic={() => openStatic(path)}
              onClose={() => setShowDetails(false)}
            />
          </RepoContext.Provider>
        )}
      </div>
    </div>
  );
}
