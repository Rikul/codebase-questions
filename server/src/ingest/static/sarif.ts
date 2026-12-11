import path from 'node:path';
import type { ReviewSeverity, StaticFinding } from '@cq/shared';
import { REVIEW_KINDS } from '@cq/shared';

type Kind = StaticFinding['kind'];

export interface SarifOptions {
  /** Tool name stored on each finding (overrides the SARIF driver name). */
  tool: string;
  /** The checkout the tool scanned; findings outside it are dropped. */
  root: string;
  maxFindings: number;
  /** Per-tool adjustments (e.g. secrets are always high and never keep the matched text). */
  map?: (f: StaticFinding, result: any, rule: any) => StaticFinding | null;
}

/** Turn a SARIF artifact URI into a checkout-relative path, or null when it points outside the checkout. */
export function sarifPath(uri: string, root: string): string | null {
  if (!uri) return null;
  let p = uri;
  if (/^file:/i.test(p)) {
    p = p.replace(/^file:(\/\/)?/i, '');
    if (!p.startsWith('/')) p = `/${p}`;
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(p)) return null; // another scheme (http:, ...)
  try {
    p = decodeURIComponent(p);
  } catch {
    /* keep as is */
  }
  const abs = path.resolve(root, p);
  const rel = path.relative(path.resolve(root), abs).split(path.sep).join('/');
  // A parent-directory segment, not just a leading '..': '..env' is an ordinary file in the repo.
  if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel) || rel.split('/').includes('.git')) return null;
  return rel;
}

/** CVSS-style score (SARIF `security-severity`) to a severity. */
function scoreSeverity(score: number): ReviewSeverity {
  if (score >= 9) return 'critical';
  if (score >= 7) return 'high';
  if (score >= 4) return 'medium';
  if (score > 0) return 'low';
  return 'info';
}

const LEVEL: Record<string, ReviewSeverity> = { error: 'high', warning: 'medium', note: 'low', none: 'info' };

/** Map rule tags (semgrep categories, CWE tags, ...) to a review kind. */
function tagKind(tags: string[]): Kind {
  const t = tags.map((x) => String(x).toLowerCase());
  if (t.some((x) => x === 'security' || x.startsWith('cwe') || x.includes('owasp') || x === 'vulnerability')) return 'security';
  if (t.includes('correctness')) return 'bug';
  if (t.includes('performance')) return 'performance';
  if (t.some((x) => x === 'maintainability' || x === 'best-practice' || x === 'code-quality')) return 'maintainability';
  for (const k of REVIEW_KINDS) if (t.includes(k)) return k;
  return 'security';
}

const text = (v: any): string => (typeof v === 'string' ? v : typeof v?.text === 'string' ? v.text : typeof v?.markdown === 'string' ? v.markdown : '');
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Parse a SARIF 2.1 log into findings. Code snippets are never kept (a secret scanner's snippet is
 * the secret), only the rule, location and message.
 */
export function parseSarif(raw: string | object, opts: SarifOptions): { findings: StaticFinding[]; version: string | null; truncated: boolean } {
  const log = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const out: StaticFinding[] = [];
  let version: string | null = null;
  let truncated = false;
  const seen = new Set<string>();
  for (const run of Array.isArray((log as any)?.runs) ? (log as any).runs : []) {
    const driver = run?.tool?.driver ?? {};
    version ??= driver.semanticVersion ?? driver.version ?? null;
    const rules: any[] = Array.isArray(driver.rules) ? driver.rules : [];
    const ruleById = new Map<string, any>(rules.filter((r) => r?.id).map((r) => [String(r.id), r]));
    for (const result of Array.isArray(run?.results) ? run.results : []) {
      const rule =
        (typeof result?.ruleIndex === 'number' ? rules[result.ruleIndex] : undefined) ?? ruleById.get(String(result?.ruleId ?? result?.rule?.id ?? '')) ?? {};
      const ruleId = String(result?.ruleId ?? result?.rule?.id ?? rule.id ?? 'unknown');
      const loc = (Array.isArray(result?.locations) ? result.locations : [])[0]?.physicalLocation ?? {};
      const p = sarifPath(String(loc.artifactLocation?.uri ?? ''), opts.root);
      if (!p) continue;
      const region = loc.region ?? {};
      const startLine = Number.isInteger(region.startLine) && region.startLine > 0 ? region.startLine : null;
      const endLine = startLine && Number.isInteger(region.endLine) && region.endLine >= startLine ? region.endLine : startLine;
      const props = { ...(rule.properties ?? {}), ...(result.properties ?? {}) };
      const score = Number(props['security-severity']);
      const level = String(result.level ?? rule.defaultConfiguration?.level ?? 'warning');
      const severity = Number.isFinite(score) && props['security-severity'] !== undefined ? scoreSeverity(score) : (LEVEL[level] ?? 'medium');
      const tags: string[] = Array.isArray(props.tags) ? props.tags : [];
      const message = clip((text(result.message) || text(rule.shortDescription) || text(rule.fullDescription) || ruleId).trim(), 600);
      const extra: Record<string, unknown> = {};
      if (typeof rule.helpUri === 'string' && /^https:\/\//.test(rule.helpUri)) extra.helpUri = rule.helpUri;
      const title = text(rule.shortDescription).trim();
      if (title && title !== message) extra.rule = clip(title, 200);
      const cwe = tags
        .filter((t) => /^CWE-\d+/i.test(String(t)))
        .map((t) =>
          String(t)
            .match(/^CWE-\d+/i)![0]
            .toUpperCase(),
        );
      if (cwe.length) extra.cwe = [...new Set(cwe)];
      let f: StaticFinding | null = {
        tool: opts.tool,
        ruleId: clip(ruleId, 200),
        severity,
        kind: tagKind(tags),
        path: p,
        startLine,
        endLine,
        message,
        ...(Object.keys(extra).length ? { extra } : {}),
      };
      if (opts.map) f = opts.map(f, result, rule);
      if (!f) continue;
      const key = `${f.ruleId}\0${f.path}\0${f.startLine}\0${f.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (out.length >= opts.maxFindings) {
        truncated = true;
        break;
      }
      out.push(f);
    }
  }
  return { findings: out, version: version ? String(version) : null, truncated };
}
