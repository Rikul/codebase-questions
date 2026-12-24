import { useEffect, useMemo, useRef, useState } from 'react';
import type { FileNode, StaticFindingList } from '@cq/shared';
import { api } from '../lib/api';
import { useRepo } from '../lib/repoContext';
import { CodeViewer } from './CodeViewer';
import { ExplainPanel, type ExplainSubject } from './ExplainPanel';

function TreeNode({
  node,
  depth,
  selected,
  onSelect,
  open,
  toggle,
}: {
  node: FileNode;
  depth: number;
  selected: string | null;
  onSelect: (p: string) => void;
  open: Set<string>;
  toggle: (p: string) => void;
}) {
  const name = node.path.split('/').pop() || '/';
  if (node.type === 'file') {
    return (
      <div
        className={`tree-row ${selected === node.path ? 'active' : ''}`}
        data-path={node.path}
        style={{ paddingLeft: 8 + depth * 14 }}
        onClick={() => onSelect(node.path)}
        title={node.summary ?? node.path}
      >
        <span className="caret" />
        {name}
      </div>
    );
  }
  const isOpen = open.has(node.path);
  return (
    <>
      {depth >= 0 && (
        <div
          className={`tree-row ${selected === node.path ? 'active' : ''}`}
          data-path={node.path}
          style={{ paddingLeft: 8 + depth * 14 }}
          onClick={() => toggle(node.path)}
        >
          <span className="caret">{isOpen ? '▾' : '▸'}</span>
          <b style={{ fontWeight: 550 }}>{name}</b>
        </div>
      )}
      {(isOpen || depth < 0) &&
        node.children?.map((c) => <TreeNode key={c.path} node={c} depth={depth + 1} selected={selected} onSelect={onSelect} open={open} toggle={toggle} />)}
    </>
  );
}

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

/** Paths of a path's ancestor directories, plus the path itself when includeSelf. */
function ancestors(p: string, includeSelf = false): string[] {
  const parts = p.split('/');
  const n = includeSelf ? parts.length : parts.length - 1;
  return parts.slice(0, n).map((_, i) => parts.slice(0, i + 1).join('/'));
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

export function FilesView({ target }: { target: FileTarget | null }) {
  const { repo, openCode, openFile, markFilePosition } = useRepo();
  const [tree, setTree] = useState<FileNode | null>(null);
  const [path, setPath] = useState<string | null>(null);
  /** Directory being shown (links can point at folders); exclusive with `path`. */
  const [dir, setDir] = useState<string | null>(null);
  const [range, setRange] = useState<{ path: string; start: number; end: number } | null>(null);
  const [scrollAt, setScrollAt] = useState<{ path: string; line: number } | null>(null);
  const [file, setFile] = useState<any>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [idents, setIdents] = useState<Set<string>>(new Set());
  const [subject, setSubject] = useState<ExplainSubject | null>(null);
  const [showExplain, setShowExplain] = useState(true);
  const [blameOn, setBlameOn] = useState(false);
  const [blameData, setBlameData] = useState<any[] | null>(null);
  const [blameNote, setBlameNote] = useState<string | null>(null);
  const { openCommit, openReview, openStatic } = useRepo();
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
    api<FileNode>(`/repos/${repo.id}/files`).then((t) => {
      setTree(t);
      setOpen((o) =>
        o.size
          ? o
          : new Set(
              t.children
                ?.filter((c) => c.type === 'dir')
                .slice(0, 1)
                .map((c) => c.path),
            ),
      );
    });
  }, [repo.id]);
  // Apply a link target once the tree is loaded, so we can tell files from directories.
  useEffect(() => {
    if (!target || !tree) return;
    const p = target.path.replace(/^\.?\//, '').replace(/\/+$/, '');
    if (findNode(tree, p)?.type === 'dir') {
      setDir(p);
      setPath(null);
      setSubject(null);
      setRange(null);
      setOpen((o) => new Set([...o, ...ancestors(p, true)]));
      return;
    }
    setDir(null);
    setPath(p);
    // The URL says what the sidebar explains, so Back restores it: a symbol, or else the file. A link to
    // lines in the file already explained (a citation) keeps the current explanation.
    setSubject((s) => (target.symbol ? { path: p, symbol: target.symbol } : target.startLine && s?.path === p ? s : { path: p }));
    setShowExplain(true);
    setRange(target.startLine ? { path: p, start: target.startLine, end: target.endLine ?? target.startLine } : null);
    setScrollAt(target.at ? { path: p, line: target.at } : null);
  }, [target, tree]);
  // Bring the linked file or folder into view in the tree.
  useEffect(() => {
    const sel = path ?? dir;
    if (sel == null) return;
    const t = window.setTimeout(() => document.querySelector(`.tree [data-path="${CSS.escape(sel)}"]`)?.scrollIntoView({ block: 'nearest' }), 0);
    return () => window.clearTimeout(t);
  }, [path, dir, tree]);
  useEffect(() => {
    if (!path) return;
    setFile(null);
    setOpen((o) => new Set([...o, ...ancestors(path)]));
    let active = true;
    api<any>(`/repos/${repo.id}/files?path=${encodeURIComponent(path)}`).then(
      (f) => active && setFile(f),
      () => active && setFile({ error: true }),
    );
    api<string[]>(`/repos/${repo.id}/identifiers?path=${encodeURIComponent(path)}`).then(
      (l) => active && setIdents(new Set(l)),
      () => active && setIdents(new Set()),
    );
    return () => {
      active = false;
    };
  }, [repo.id, path]);

  // Opening a file goes through the URL so it gets a browser history entry.
  const selectFile = (p: string) => openFile(p);
  // Explaining a symbol or a file goes through the URL (a history entry, so Back returns to the previous
  // one) and scrolls to it. A selection is explained in place.
  const onSubject = (s: ExplainSubject) => {
    if (!s.snippet) return openFile(s.path, s.symbol, s.symbol?.line);
    setSubject(s);
    setShowExplain(true);
  };
  // Clicking a name jumps to its definition, in this file or the one it is imported from. Unresolved
  // names (package members, ambiguous names) are explained where they are.
  const pathRef = useRef(path);
  pathRef.current = path;
  const onIdentifier = async (name: string, line: number) => {
    const here = path;
    if (!here) return;
    const def = await api<{ path: string; line: number; name: string } | { package: string } | null>(
      `/repos/${repo.id}/definition?path=${encodeURIComponent(here)}&line=${line}&name=${encodeURIComponent(name)}`,
    ).catch(() => null);
    if (pathRef.current !== here) return; // the user moved on meanwhile
    markFilePosition(line);
    if (def && 'path' in def) openFile(def.path, { name: def.name, line: def.line }, def.line);
    else openFile(here, { name, line }, line);
  };
  const toggle = (p: string) =>
    setOpen((o) => {
      const n = new Set(o);
      n.has(p) ? n.delete(p) : n.add(p);
      return n;
    });
  const signals = useMemo(() => ((file?.meta?.security ?? []) as { kind: string; line: number }[]).filter((s) => s.kind !== 'auth'), [file]);
  const dirNode = dir != null && tree ? findNode(tree, dir) : null;
  const hl = range && range.path === path ? range : null;
  const at = scrollAt && scrollAt.path === path ? scrollAt.line : null;
  const activeLine = subject?.path === path ? (subject?.symbol?.line ?? subject?.snippet?.startLine ?? null) : null;

  return (
    <div className="files">
      <div className="tree">
        {tree ? <TreeNode node={tree} depth={-1} selected={path ?? dir} onSelect={selectFile} open={open} toggle={toggle} /> : <span className="spinner" />}
      </div>
      <div className="file-view">
        {dirNode && (
          <div className="file-meta">
            <h3 style={{ fontFamily: 'var(--mono)', fontSize: 15, wordBreak: 'break-all' }}>{dirNode.path || repo.name}/</h3>
            <div className="small muted">
              {dirNode.children?.length ?? 0} item{dirNode.children?.length === 1 ? '' : 's'}. Pick a file to explain it.
            </div>
            <div style={{ marginTop: 10 }}>
              {(dirNode.children ?? []).map((c) => (
                <button key={c.path} className="link-row" onClick={() => (c.type === 'dir' ? openCode(c.path) : selectFile(c.path))}>
                  <span className="mono small">
                    {c.path.split('/').pop()}
                    {c.type === 'dir' ? '/' : ''}
                  </span>
                  {c.summary && <span className="muted small"> — {c.summary}</span>}
                </button>
              ))}
            </div>
          </div>
        )}
        {!path && !dirNode && <div className="empty">Pick a file. You'll get an explanation of what it is, where it fits, when it runs, and who calls it.</div>}
        {path && !file && (
          <div className="empty">
            <span className="spinner" />
          </div>
        )}
        {file?.error && <div className="error-box">Could not load {path}</div>}
        {file && !file.error && (
          <>
            <div className="file-meta">
              <div className="row">
                <h3 className="grow" style={{ fontFamily: 'var(--mono)', fontSize: 15, wordBreak: 'break-all' }}>
                  {file.path}
                </h3>
                <button className={`btn sm ${blameOn ? 'primary' : ''}`} onClick={() => setBlameOn((b) => !b)} title="Show who last changed each line">
                  {blameOn ? '✓ Blame' : 'Blame'}
                </button>
                <button className="btn sm" onClick={() => openReview(file.path)} title="Review this file for bugs, security and design issues">
                  ✓ Review
                </button>
                {!showExplain && (
                  <button
                    className="btn sm"
                    onClick={() => {
                      setShowExplain(true);
                      setSubject({ path: file.path });
                    }}
                  >
                    ✦ Explain
                  </button>
                )}
              </div>
              {file.meta?.history && (
                <div className="small muted hist-line">
                  {file.meta.history.uncertain ? 'Created on or before ' : 'Created '}
                  <button className="plain-btn link" onClick={() => openCommit(file.meta.history.createdSha, file.meta.history.createdPath ?? file.path)}>
                    {String(file.meta.history.createdAt).slice(0, 10)}
                  </button>{' '}
                  by {file.meta.history.createdBy}
                  {' · '}last changed{' '}
                  <button className="plain-btn link" onClick={() => openCommit(file.meta.history.lastSha, file.path)}>
                    {String(file.meta.history.lastAt).slice(0, 10)}
                  </button>{' '}
                  by {file.meta.history.lastBy}
                  {' · '}
                  {file.meta.history.commits} commit{file.meta.history.commits === 1 ? '' : 's'}
                </div>
              )}
              {blameNote && <div className="small muted">{blameNote}</div>}
              <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                {file.meta?.isEntry && <span className="chip">entry point</span>}
                {file.meta?.isTest && <span className="chip">test</span>}
                {(file.meta?.routes ?? []).slice(0, 8).map((r: any, i: number) => (
                  <button key={i} className="cite" onClick={() => openCode(file.path, r.line, r.line)}>
                    {r.method} {r.path}
                  </button>
                ))}
                {signals.slice(0, 8).map((s, i) => (
                  <button
                    key={`s${i}`}
                    className="chip"
                    style={{ cursor: 'pointer', color: 'var(--danger)' }}
                    onClick={() => openCode(file.path, s.line, s.line)}
                  >
                    ⚠ {s.kind}:{s.line}
                  </button>
                ))}
                {toolHits.slice(0, 8).map((h, i) => (
                  <button
                    key={`t${i}`}
                    className={`chip tool-chip`}
                    style={{ cursor: 'pointer' }}
                    title={`${h.tool} ${h.ruleId} (${h.severity}): ${h.message}`}
                    onClick={() => (h.startLine ? openCode(file.path, h.startLine, h.endLine ?? h.startLine) : openStatic(file.path))}
                  >
                    ⚑ {h.tool}
                    {h.startLine ? `:${h.startLine}` : ''}
                  </button>
                ))}
                {(toolHits.length > 0 || signals.length > 0) && (
                  <button className="plain-btn link small" onClick={() => openStatic(file.path)}>
                    Static analysis →
                  </button>
                )}
                <span className="muted small">
                  Click an underlined name to explain it, or select code and choose <b>Explain selection</b>.
                </span>
              </div>
            </div>
            <CodeViewer
              code={file.content}
              lang={file.lang}
              full
              title={`${file.content.split('\n').length} lines · ${file.lang ?? 'text'}`}
              identifiers={idents}
              activeLine={activeLine}
              highlightStart={hl?.start ?? null}
              highlightEnd={hl?.end ?? null}
              blame={blameOn ? blameData : null}
              onBlameClick={(sha) => openCommit(sha, file.path)}
              scrollLine={at}
              onIdentifierClick={onIdentifier}
              onExplainSelection={(sel) => onSubject({ path: file.path, snippet: sel })}
            />
          </>
        )}
      </div>
      {subject && showExplain && <ExplainPanel key={JSON.stringify(subject)} subject={subject} onSubject={onSubject} onClose={() => setShowExplain(false)} />}
    </div>
  );
}
