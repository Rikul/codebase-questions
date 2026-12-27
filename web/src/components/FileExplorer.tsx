import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { FileNode } from '@cq/shared';
import { fileSize } from '../lib/format';

const MAX_RESULTS = 100;

const baseName = (p: string) => p.split('/').pop() ?? p;
const terms = (q: string) => q.toLowerCase().split(/\s+/).filter(Boolean);

function listFiles(node: FileNode): FileNode[] {
  return node.type === 'file' ? [node] : (node.children ?? []).flatMap(listFiles);
}

/** Files whose path contains every word of the query; matches in the file name come first, then shorter paths. */
function searchFiles(files: FileNode[], query: string): FileNode[] {
  const words = terms(query);
  const inName = (f: FileNode) => words.every((w) => baseName(f.path).toLowerCase().includes(w));
  return files
    .filter((f) => words.every((w) => f.path.toLowerCase().includes(w)))
    .map((f) => ({ f, rank: inName(f) ? 0 : 1 }))
    .sort((a, b) => a.rank - b.rank || a.f.path.length - b.f.path.length)
    .map((x) => x.f);
}

/** The path with the words of the query marked. */
function Marked({ text, query }: { text: string; query: string }) {
  const words = terms(query).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!words.length) return <>{text}</>;
  return <>{text.split(new RegExp(`(${words.join('|')})`, 'gi')).map((s, i) => (i % 2 ? <mark key={i}>{s}</mark> : <Fragment key={i}>{s}</Fragment>))}</>;
}

function NodeIcon({ type }: { type: FileNode['type'] }) {
  return type === 'dir' ? (
    <svg className="node-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M1.5 3.5a1 1 0 0 1 1-1h3.6l1.5 1.7h5.9a1 1 0 0 1 1 1v7.3a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z" />
    </svg>
  ) : (
    <svg className="node-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
      <path d="M3.5 1.7h5.7l3.3 3.3v9.3h-9zM9 1.9v3.3h3.3" />
    </svg>
  );
}

function FileRow({ node, to, query = '' }: { node: FileNode; to: string; query?: string }) {
  const count = node.type === 'dir' ? listFiles(node).length : 0;
  return (
    <Link className="file-row" to={to}>
      <span className={`file-name ${node.type}`}>
        <NodeIcon type={node.type} />
        <span>{query ? <Marked text={node.path} query={query} /> : baseName(node.path)}</span>
      </span>
      <span className="file-summary" title={node.summary ?? undefined}>
        {node.summary}
      </span>
      <span className="file-size">{node.type === 'dir' ? `${count} file${count === 1 ? '' : 's'}` : fileSize(node.size)}</span>
    </Link>
  );
}

/** Lists the other files in the open file's folder, or finds any file in the repository. */
function FileSwitcher({ tree, siblings, path, hrefFor, onLeave }: { tree: FileNode; siblings: FileNode[]; path: string } & LinkProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const ref = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const files = useMemo(() => listFiles(tree), [tree]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);
  const q = query.trim();
  const shown = q ? searchFiles(files, q).slice(0, MAX_RESULTS) : siblings;
  return (
    <span
      className="switcher"
      ref={ref}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !open) return;
        setOpen(false);
        button.current?.focus();
      }}
    >
      <button
        ref={button}
        className="crumb-here"
        aria-expanded={open}
        title="Switch to another file"
        onClick={() => {
          setQuery('');
          setOpen((o) => !o);
        }}
      >
        {baseName(path)}
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <path d="M2.5 4.5 6 8l3.5-3.5" />
        </svg>
      </button>
      {open && (
        <div className="switcher-pop">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (q) ref.current?.querySelector<HTMLAnchorElement>('.switcher-list a')?.click();
            }}
          >
            <input
              className="input"
              type="search"
              autoFocus
              placeholder="Find a file in the repo"
              aria-label="Find a file in the repo"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </form>
          <div className="switcher-list">
            {shown.map((f) => (
              <Link
                key={f.path}
                to={hrefFor(f.path)}
                aria-current={f.path === path ? 'page' : undefined}
                onClick={() => {
                  setOpen(false);
                  onLeave?.();
                }}
              >
                <NodeIcon type="file" />
                <span>{q ? <Marked text={f.path} query={q} /> : baseName(f.path)}</span>
              </Link>
            ))}
            {!shown.length && <div className="small muted">No file path matches.</div>}
          </div>
        </div>
      )}
    </span>
  );
}

interface LinkProps {
  /** URL of a file or folder in the Files tab ('' is the repository root). */
  hrefFor: (path: string) => string;
  /** Called just before a link is followed. */
  onLeave?: () => void;
}

/** The bar above the explorer and the open file: the path, each folder a link, and actions on the right. */
export function PathBar({
  repoName,
  path,
  file,
  children,
  ...links
}: {
  repoName: string;
  path: string;
  /** Set when `path` is a file: what its name's menu lists. */
  file?: { tree: FileNode; siblings: FileNode[] };
  children?: React.ReactNode;
} & LinkProps) {
  const parts = path ? path.split('/') : [];
  return (
    <div className="path-bar">
      <nav className="crumbs" aria-label="File path">
        {[repoName, ...parts].map((name, i) => {
          const to = parts.slice(0, i).join('/');
          const last = i === parts.length;
          return (
            <Fragment key={to}>
              {i > 0 && <span className="muted">/</span>}
              {!last ? (
                <Link to={links.hrefFor(to)} onClick={links.onLeave}>
                  {name}
                </Link>
              ) : file ? (
                <FileSwitcher key={path} {...file} path={path} {...links} />
              ) : (
                <span className="crumb-here">{name}</span>
              )}
            </Fragment>
          );
        })}
      </nav>
      {children}
    </div>
  );
}

/** One folder's contents, or the files in the whole repository that match the search box. */
export function FileExplorer({ repoName, tree, dir, hrefFor }: { repoName: string; tree: FileNode; dir: FileNode } & LinkProps) {
  const [query, setQuery] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const files = useMemo(() => listFiles(tree), [tree]);
  const q = query.trim();
  const found = useMemo(() => (q ? searchFiles(files, q) : []), [files, q]);
  const shown = q ? found.slice(0, MAX_RESULTS) : (dir.children ?? []);
  return (
    <div className="files">
      <PathBar repoName={repoName} path={dir.path} hrefFor={hrefFor}>
        <form
          className="file-search"
          onSubmit={(e) => {
            e.preventDefault();
            if (q) list.current?.querySelector<HTMLAnchorElement>('a')?.click();
          }}
        >
          <input
            className="input"
            type="search"
            placeholder="Find a file in the repo"
            aria-label="Find a file in the repo"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </form>
      </PathBar>
      <div className={`file-list ${q ? 'found' : ''}`} ref={list}>
        {shown.map((n) => (
          <FileRow key={n.path} node={n} to={hrefFor(n.path)} query={q} />
        ))}
        {!shown.length && <div className="empty">{q ? `No file path matches “${q}”.` : 'No files here.'}</div>}
        {found.length > shown.length && q && (
          <div className="empty">
            Showing {shown.length} of {found.length} matches. Type more of the path to narrow them.
          </div>
        )}
      </div>
    </div>
  );
}
