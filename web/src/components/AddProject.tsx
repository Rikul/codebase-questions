import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { MAX_REPO_NAME } from '@cq/shared';
import { post } from '../lib/api';
import { fileSize } from '../lib/format';
import { folderFiles, uploadSource } from '../lib/upload';

type Source = 'git' | 'zip' | 'folder';
/** A chosen ZIP or folder, held until Analyze is pressed. */
type Pick = { label: string; detail: string; defaultName: string; bytes: number; addTo: (fd: FormData) => void };
type Busy = 'reading' | 'starting' | 'importing' | { uploaded: number };

const SOURCES: { id: Source; label: string }[] = [
  { id: 'git', label: 'Git URL' },
  { id: 'zip', label: 'ZIP file' },
  { id: 'folder', label: 'Folder' },
];
const HINTS: Record<Source, string> = {
  git: 'For a specific branch, add #branch to the end.',
  zip: "A GitHub 'Download ZIP' works. Include the .git folder for history.",
  folder: 'Leaves out node_modules, build output and .gitignored files. Include the .git folder for history.',
};

const pickZip = (f: File): Pick => ({
  label: f.name,
  detail: fileSize(f.size),
  defaultName: f.name.replace(/\.zip$/i, ''),
  bytes: f.size,
  addTo: (fd) => fd.append('file', f),
});

async function pickFolder(list: FileList): Promise<Pick> {
  const { files, paths } = await folderFiles(list);
  if (!files.length) throw new Error('That folder has no source files to analyze.');
  const top = paths[0].split('/')[0];
  const bytes = files.reduce((n, f) => n + f.size, 0);
  return {
    label: `${top}/`,
    detail: `${files.length} file${files.length === 1 ? '' : 's'}, ${fileSize(bytes)}`,
    defaultName: top,
    bytes,
    addTo: (fd) => {
      fd.append('paths', JSON.stringify(paths));
      for (const f of files) fd.append('files', f, f.name);
    },
  };
}

/** The home page form: choose a source, optionally name the project, then Analyze. */
export function AddProject({ maxUploadMb }: { maxUploadMb: number | null }) {
  const nav = useNavigate();
  const [source, setSource] = useState<Source>('git');
  const [url, setUrl] = useState('');
  // Each kind of upload keeps its own choice, so switching back and forth loses nothing.
  const [picks, setPicks] = useState<{ zip?: Pick; folder?: Pick }>({});
  const [name, setName] = useState('');
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const zipRef = useRef<HTMLInputElement>(null);
  const dirRef = useRef<HTMLInputElement>(null);
  const importRef = useRef<HTMLInputElement>(null);
  // React has no typed prop for folder pickers.
  useEffect(() => {
    dirRef.current?.setAttribute('webkitdirectory', '');
  }, []);

  const pick = source === 'git' ? undefined : picks[source];
  const tooBig =
    pick && maxUploadMb !== null && pick.bytes > maxUploadMb * 1024 * 1024
      ? `That is ${(pick.bytes / 1024 / 1024).toFixed(0)} MB, over the upload limit of ${maxUploadMb} MB (MAX_UPLOAD_MB).`
      : null;
  const ready = source === 'git' ? Boolean(url.trim()) : Boolean(pick) && !tooBig;
  const uploaded = busy && typeof busy === 'object' ? busy.uploaded : null;

  /** Run one step with the form locked, showing its error if it fails. */
  const run = async (state: Busy, step: () => Promise<void>) => {
    setBusy(state);
    setError(null);
    try {
      await step();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const analyze = () =>
    run(pick ? { uploaded: 0 } : 'starting', async () => {
      let created: { repoId: string };
      if (pick) {
        const fd = new FormData();
        if (name.trim()) fd.append('name', name);
        pick.addTo(fd);
        created = await uploadSource(fd, (f) => setBusy({ uploaded: f }));
      } else {
        created = await post<{ repoId: string }>('/repos', { url, name });
      }
      nav(`/repo/${created.repoId}`);
    });

  const importJson = (f: File) =>
    run('importing', async () => {
      const fd = new FormData();
      fd.append('file', f);
      const res = await fetch('/api/repos/import', { method: 'POST', body: fd });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body) throw new Error(body?.error ?? 'Import failed');
      nav(`/repo/${body.repoId}`);
    });

  return (
    <>
      <form
        className="card add-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready && !busy) void analyze();
        }}
      >
        <div className="add-top">
          <div className="add-sources" role="group" aria-label="Project source">
            {SOURCES.map((s) => (
              <button
                key={s.id}
                type="button"
                className={source === s.id ? 'active' : ''}
                aria-pressed={source === s.id}
                disabled={busy !== null}
                onClick={() => {
                  setSource(s.id);
                  setError(null);
                }}
              >
                {s.label}
              </button>
            ))}
          </div>
          <span className="grow" />
          <button
            type="button"
            className="btn sm ghost"
            disabled={busy !== null}
            onClick={() => importRef.current?.click()}
            title="Import a project exported as JSON"
          >
            Import JSON
          </button>
        </div>
        <div className="add-fields">
          {source === 'git' ? (
            <label className="add-source">
              <span>Repository URL</span>
              <input
                className="input"
                placeholder="https://github.com/owner/repo or owner/repo"
                value={url}
                disabled={busy !== null}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
          ) : (
            <div className="add-source">
              <span id="add-pick-label">{source === 'zip' ? 'ZIP file' : 'Project folder'}</span>
              <button
                type="button"
                id="add-pick"
                className="input add-pick"
                aria-labelledby="add-pick-label add-pick"
                disabled={busy !== null}
                onClick={() => (source === 'zip' ? zipRef : dirRef).current?.click()}
              >
                {pick ? (
                  <>
                    <span className="add-pick-name">{pick.label}</span>
                    <span className="muted small">{pick.detail}</span>
                    <span className="grow" />
                    <span className="add-pick-action">Change</span>
                  </>
                ) : (
                  <span className="add-pick-action">
                    {busy === 'reading' ? 'Reading folder…' : source === 'zip' ? 'Choose a .zip file…' : 'Choose a folder…'}
                  </span>
                )}
              </button>
            </div>
          )}
          <label className="add-name">
            <span>
              Name <span className="muted">(optional)</span>
            </span>
            <input
              className="input"
              placeholder={source === 'git' ? 'owner/repo' : (pick?.defaultName ?? (source === 'zip' ? 'File name' : 'Folder name'))}
              value={name}
              maxLength={MAX_REPO_NAME}
              disabled={busy !== null}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <button className="btn primary" disabled={!ready || busy !== null}>
            {busy === 'starting' || uploaded !== null ? <span className="spinner" /> : null}
            Analyze
          </button>
        </div>
        {uploaded !== null ? (
          <div className="add-hint row">
            <span>{uploaded < 1 ? `Uploading ${Math.round(uploaded * 100)}%` : 'Extracting files…'}</span>
            <div className="progress grow">
              <div style={{ width: `${Math.round(uploaded * 100)}%` }} />
            </div>
          </div>
        ) : (
          <div className="add-hint">
            {busy === 'importing' ? 'Importing…' : HINTS[source]}
            {source !== 'git' && maxUploadMb !== null && ` Up to ${maxUploadMb} MB.`}
          </div>
        )}
        <input
          ref={zipRef}
          type="file"
          accept=".zip,application/zip,application/x-zip-compressed"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (!f) return;
            setError(null);
            setPicks((p) => ({ ...p, zip: pickZip(f) }));
          }}
        />
        <input
          ref={dirRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const input = e.target;
            const list = input.files;
            if (!list?.length) return;
            void run('reading', async () => {
              try {
                const folder = await pickFolder(list);
                setPicks((p) => ({ ...p, folder }));
              } finally {
                // Clearing the input empties `list`, so only once it has been read.
                input.value = '';
              }
            });
          }}
        />
        <input
          ref={importRef}
          type="file"
          accept=".json,application/json"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) void importJson(f);
          }}
        />
      </form>
      {(error ?? tooBig) && (
        <div className="error-box" role="alert" style={{ marginTop: 10 }}>
          {error ?? tooBig}
        </div>
      )}
    </>
  );
}
