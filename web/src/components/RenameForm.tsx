import { useState } from 'react';
import type { RepoSummary } from '@cq/shared';
import { MAX_REPO_NAME } from '@cq/shared';
import { api } from '../lib/api';

/** Edits a repository's display name in place. Enter saves, Escape cancels; `onDone` runs after either. */
export function RenameForm({ repo, onDone }: { repo: RepoSummary; onDone: (renamed: boolean) => void }) {
  const [name, setName] = useState(repo.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    if (name.trim() === repo.name) return onDone(false);
    setBusy(true);
    setError(null);
    try {
      await api(`/repos/${repo.id}`, { method: 'PATCH', body: JSON.stringify({ name }) });
      onDone(true);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <form
      className="rename-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      onKeyDown={(e) => {
        // Escape that closes an input method's suggestions is not a cancel.
        if (e.key === 'Escape' && !e.nativeEvent.isComposing && !busy) onDone(false);
      }}
    >
      <input
        className="input"
        value={name}
        maxLength={MAX_REPO_NAME}
        onChange={(e) => setName(e.target.value)}
        onFocus={(e) => e.target.select()}
        aria-label="Project name"
        autoFocus
      />
      <button className="btn sm primary" disabled={busy || !name.trim()}>
        Save
      </button>
      <button type="button" className="btn sm ghost" disabled={busy} onClick={() => onDone(false)}>
        Cancel
      </button>
      {error && (
        <span className="small" role="alert" style={{ color: 'var(--danger)' }}>
          {error}
        </span>
      )}
    </form>
  );
}
