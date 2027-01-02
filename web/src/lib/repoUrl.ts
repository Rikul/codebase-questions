import { useCallback, useEffect, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { FileTarget } from '../components/FilesView';
import { CATEGORY_META } from './format';

// There is no Architecture tab: the diagram was not reliable enough to show. Onboarding is the first tab.
export const TABS = [
  { id: 'onboarding', label: `${CATEGORY_META.onboarding.icon} Onboarding` },
  { id: 'security', label: `${CATEGORY_META.security.icon} Security` },
  { id: 'api', label: `${CATEGORY_META.api.icon} API & Libraries` },
  { id: 'repository', label: `${CATEGORY_META.repository.icon} Repository` },
  { id: 'ask', label: '✦ Ask' },
  { id: 'review', label: '✓ Review' },
  { id: 'refactor', label: '♻ Refactoring' },
  // 'files' keeps old links working; the tab holds the file explorer, symbols and search.
  { id: 'files', label: '▤ Code' },
] as const;
export type TabId = (typeof TABS)[number]['id'];

/** The Security tab's page with every tool's findings; its other tool pages are named after the tool. */
export const ALL_TOOLS = 'all';

/** Sections of the Files tab's details panel. */
export const DETAILS = [
  { id: 'overview', label: 'Overview' },
  { id: 'contains', label: 'Contains' },
  { id: 'callers', label: 'Called by' },
  { id: 'callees', label: 'Calls' },
  { id: 'flow', label: 'Flow' },
  { id: 'gotchas', label: 'Gotchas' },
  { id: 'examples', label: 'Examples' },
  { id: 'history', label: 'History' },
] as const;
export type DetailId = (typeof DETAILS)[number]['id'];

const FILE_KEYS = ['path', 'lines', 'sym', 'symLine', 'at'] as const;

/** Pages of the Code tab. */
export const CODE_VIEWS = [
  { id: 'files', label: 'Files' },
  { id: 'symbols', label: 'Symbols' },
  { id: 'search', label: 'Search' },
] as const;
export type CodeViewId = (typeof CODE_VIEWS)[number]['id'];

/** URL keys of the Symbols and Search pages (their filters), so Back returns to the same list. */
export type BrowseKey =
  | 'sg'
  | 'sdir'
  | 'sq'
  | 'ssort'
  | 'sexp'
  | 'stests'
  | 'sunused'
  | 'ssel'
  | 'sname'
  | 'q'
  | 'mode'
  | 'case'
  | 'word'
  | 'regex'
  | 'qdir'
  | 'qtests'
  | 'qgen'
  | 'show';

/** Go to a tab, optionally narrowed to a path kept under `key`. */
function focusTab(p: URLSearchParams, tab: TabId, key: string, path?: string | null) {
  p.set('tab', tab);
  if (path) p.set(key, path);
  else p.delete(key);
  return p;
}

/**
 * Tabs and the open file live in the URL, and each change adds a history entry,
 * so the browser's Back button steps back through them.
 */
export function useRepoUrl() {
  const [params, setParams] = useSearchParams();
  // Unknown tabs (including 'architecture', from old links) open Onboarding.
  // Static analysis had its own tab; links to it open Security › Tools.
  const oldStatic = params.get('tab') === 'static';
  const tab: TabId = oldStatic ? 'security' : (TABS.find((t) => t.id === params.get('tab'))?.id ?? 'onboarding');
  /** The open tool page of the Security tab; null is its overview. */
  const securityTool = params.get('tool') || (oldStatic ? ALL_TOOLS : null);
  // Rewrite an old link in place, so later navigation keeps the tool page.
  useEffect(() => {
    if (!oldStatic) return;
    setParams(
      (p) => {
        p.set('tab', 'security');
        if (!p.get('tool')) p.set('tool', ALL_TOOLS);
        return p;
      },
      { replace: true },
    );
  }, [oldStatic, setParams]);

  const setTab = useCallback(
    (t: TabId) =>
      setParams((p) => {
        p.set('tab', t);
        return p;
      }),
    [setParams],
  );
  const showFile = useCallback(
    (t: FileTarget, opts?: { replace?: boolean }) =>
      setParams((p) => {
        // A link to lines of the open file (a citation) keeps the symbol being explained.
        const keepSymbol = !t.symbol && t.startLine && p.get('tab') === 'files' && p.get('path') === t.path;
        p.set('tab', 'files');
        p.delete('view');
        p.set('path', t.path);
        const put = (k: string, v: string | undefined) => (v ? p.set(k, v) : p.delete(k));
        put('lines', t.startLine ? (t.endLine && t.endLine !== t.startLine ? `${t.startLine}-${t.endLine}` : String(t.startLine)) : undefined);
        if (!keepSymbol) {
          put('sym', t.symbol?.name);
          put('symLine', t.symbol?.line ? String(t.symbol.line) : undefined);
        }
        put('at', t.at ? String(t.at) : undefined);
        return p;
      }, opts),
    [setParams],
  );
  const openReview = useCallback((path?: string) => setParams((p) => focusTab(p, 'review', 'rpath', path)), [setParams]);
  /** Open the Security tab on a tool's findings (or ALL_TOOLS), optionally narrowed to a path; null opens its overview. */
  const openSecurity = useCallback(
    (tool: string | null, path?: string | null) =>
      setParams((p) => {
        focusTab(p, 'security', 'spath', path);
        if (tool) p.set('tool', tool);
        else p.delete('tool');
        return p;
      }),
    [setParams],
  );
  // Replaces the current history entry (no new one): the next navigation pushes, and Back returns here.
  const markFilePosition = useCallback(
    (line: number) =>
      setParams(
        (p) => {
          p.set('at', String(line));
          return p;
        },
        { replace: true },
      ),
    [setParams],
  );

  // Also replaces the current entry, so Back returns to the section that was open there.
  const setDetail = useCallback(
    (d: DetailId) =>
      setParams(
        (p) => {
          p.set('info', d);
          return p;
        },
        { replace: true },
      ),
    [setParams],
  );
  const fileHref = useCallback(
    (path: string) => {
      const p = new URLSearchParams(params);
      FILE_KEYS.forEach((k) => p.delete(k));
      p.delete('view');
      p.set('tab', 'files');
      if (path) p.set('path', path);
      return `?${p}`;
    },
    [params],
  );

  const codeView: CodeViewId = CODE_VIEWS.find((v) => v.id === params.get('view'))?.id ?? 'files';
  /**
   * Open a page of the Code tab, changing some of its URL keys (null removes one). A new history
   * entry, unless `replace` (typing in a filter should not add one per key).
   */
  const openCodeView = useCallback(
    (view: CodeViewId, patch: Partial<Record<BrowseKey, string | null>> = {}, opts?: { replace?: boolean }) =>
      setParams((p) => {
        p.set('tab', 'files');
        if (view === 'files') p.delete('view');
        else p.set('view', view);
        for (const [k, v] of Object.entries(patch)) {
          if (v) p.set(k, v);
          else p.delete(k);
        }
        return p;
      }, opts),
    [setParams],
  );
  const browse = useCallback((k: BrowseKey) => params.get(k) ?? '', [params]);

  const [fPath, fLines, fSym, fSymLine, fAt] = FILE_KEYS.map((k) => params.get(k));
  const fileTarget = useMemo<FileTarget | null>(() => {
    if (!fPath) return null;
    const [start, end] = (fLines ?? '').split('-').map(Number);
    const symbol = fSym || fSymLine ? { name: fSym ?? undefined, line: fSymLine ? Number(fSymLine) : undefined } : undefined;
    return { path: fPath, symbol, startLine: start || undefined, endLine: end || start || undefined, at: Number(fAt) || undefined };
  }, [fPath, fLines, fSym, fSymLine, fAt]);

  return {
    tab,
    reviewPath: params.get('rpath'),
    securityTool,
    staticPath: params.get('spath'),
    fileTarget,
    codeView,
    openCodeView,
    browse,
    detail: DETAILS.find((d) => d.id === params.get('info'))?.id ?? 'overview',
    setDetail,
    fileHref,
    setTab,
    showFile,
    openReview,
    openSecurity,
    markFilePosition,
  };
}

export type RepoUrl = ReturnType<typeof useRepoUrl>;
