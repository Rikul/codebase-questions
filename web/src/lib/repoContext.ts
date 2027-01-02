import { createContext, useContext } from 'react';
import type { Category, RepoSummary } from '@cq/shared';
import type { FileTarget } from '../components/FilesView';

export interface AskIntent {
  question?: string;
  category?: Category;
  focus?: {
    path?: string;
    symbol?: { name?: string; line?: number };
    snippet?: { text: string; startLine?: number; endLine?: number };
    label: string;
  };
  autoSend?: boolean;
}

export interface RepoCtx {
  repo: RepoSummary;
  /** Paths of the analyzed files, once loaded. */
  paths: Set<string> | null;
  /** Open a file or folder in the Code tab. */
  openCode: (path: string) => void;
  askAbout: (intent: AskIntent) => void;
  /** Open the Files tab on a file, a definition or lines in it. Adds a history entry. Links to lines of code use <CodeRef>, which finds the definition. */
  openTarget: (t: FileTarget) => void;
  /** Open the Review tab on a file's review (starting it if needed), or on the full codebase review. */
  openReview: (path?: string) => void;
  /** Open Security › Tools (the static analysis findings), optionally filtered to a file or folder. */
  openStatic: (path?: string) => void;
  /** Open Code › Search with this text. */
  openSearch: (q: string) => void;
  /** Open the commit viewer (optionally focused on one file's diff). */
  openCommit: (sha: string, path?: string) => void;
}

export const RepoContext = createContext<RepoCtx | null>(null);

export function useRepo(): RepoCtx {
  const c = useContext(RepoContext);
  if (!c) throw new Error('useRepo outside RepoContext');
  return c;
}
