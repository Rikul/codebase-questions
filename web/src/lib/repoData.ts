import { useCallback, useEffect, useState } from 'react';
import type { RepoSummary } from '@cq/shared';
import { api } from './api';
import { useJobProgress } from './useJobProgress';

const RETRY_LOAD_MS = 5000;
const ENRICHING_POLL_MS = 3000;
/** An ApiError has the status; a dropped connection does not. */
type LoadError = { message: string; status?: number };

/** The repository, kept current while its background review runs. `fatalError` is set when there is nothing to show. */
export function useRepoStatus(id: string) {
  const [repo, setRepo] = useState<RepoSummary | null>(null);
  const [error, setError] = useState<LoadError | null>(null);

  const load = useCallback(
    () =>
      api<RepoSummary>(`/repos/${id}`).then(
        (r) => {
          setRepo(r);
          setError(null);
        },
        (e: LoadError) => setError(e),
      ),
    [id],
  );
  useEffect(() => {
    load();
  }, [load]);
  // A failed check may just be a dropped connection; only a repository that is gone stays an error.
  const gone = error?.status === 404;
  useEffect(() => {
    if (!error || gone) return;
    const timer = window.setInterval(load, RETRY_LOAD_MS);
    return () => window.clearInterval(timer);
  }, [error, gone, load]);

  useJobProgress(repo?.status === 'enriching' ? repo.currentJobId : null, load);
  useEffect(() => {
    if (repo?.status !== 'enriching') return;
    const timer = window.setInterval(load, ENRICHING_POLL_MS);
    return () => window.clearInterval(timer);
  }, [repo?.status, load]);

  // With the page already showing, it stays up while the check is retried.
  const fatalError = error && (gone || !repo) ? error.message : null;
  return { repo, fatalError, load };
}

/** Paths of the analyzed files, reloaded when the repository's status changes. */
export function useRepoPaths(repo: RepoSummary | null) {
  const [paths, setPaths] = useState<Set<string> | null>(null);
  const pathsKey = repo ? `${repo.id}:${repo.status}` : '';
  useEffect(() => {
    if (!pathsKey) return;
    let active = true;
    // Never judge citations against another repository's files (or a list that failed to load).
    setPaths(null);
    api<string[]>(`/repos/${pathsKey.split(':')[0]}/paths`)
      .then((p) => active && setPaths(new Set(p)))
      .catch(() => active && setPaths(null));
    return () => {
      active = false;
    };
  }, [pathsKey]);
  return paths;
}
