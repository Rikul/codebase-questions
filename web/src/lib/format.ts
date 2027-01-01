import type { Category } from '@cq/shared';
import { isUploadUrl, UPLOAD_URL_PREFIX } from '@cq/shared';

export const CATEGORY_META: Record<Category, { label: string; short: string; icon: string }> = {
  architecture: { label: 'Architecture & system design', short: 'Architecture', icon: '◇' },
  onboarding: { label: 'Code onboarding', short: 'Onboarding', icon: '➜' },
  security: { label: 'Security', short: 'Security', icon: '⛨' },
  api: { label: 'API & library integration', short: 'API & Libraries', icon: '⚙' },
  repository: { label: 'Repository & history', short: 'Repository', icon: '⎇' },
};

export function timeAgo(iso: string): string {
  const t = new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z').getTime();
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** How long something took: "<1s", "42s", "3m 05s". */
export function duration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 1) return '<1s';
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** Human-readable source of a repository: its URL, or "Uploaded <name>" for ZIP/folder uploads. */
export const sourceLabel = (url: string) => (isUploadUrl(url) ? `Uploaded ${url.slice(UPLOAD_URL_PREFIX.length)}` : url);

export function fileSize(bytes: number | undefined): string {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return kb < 1024 ? `${kb.toFixed(kb < 10 ? 1 : 0)} KB` : `${(kb / 1024).toFixed(1)} MB`;
}
