import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { unwrapMarkdown } from '@cq/shared';
import { linkCitations, pathResolver, pathsIn } from '../lib/citations';
import { useRepo } from '../lib/repoContext';
import { CodeRef, NamedRef } from './CodeRef';

const PATH_LIKE = /^((?:[\w@.~-]+\/)*[\w@.-]+\.[A-Za-z0-9]{1,8})(?::(\d+)(?:-(\d+))?)?$/;

/** `name`, `Class.member`, `name()` or `name(a, b)`. */
const NAME_LIKE = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)(?:\([^()]*\))?$/;

const lineOf = (v?: string) => (v ? Number(v) : undefined);

export function Markdown({ children }: { children: string }) {
  const { paths } = useRepo();
  const md = String(unwrapMarkdown(children));
  const resolve = pathResolver(paths, md);
  // Citations are rewritten within their line, so these are the lines the rendered text comes from.
  const lines = md.split('\n');
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => (url.startsWith('cite:') ? url : defaultUrlTransform(url))}
        components={{
          a({ href, children: kids }) {
            if (href?.startsWith('cite:')) {
              const [, enc, s, e, label] = href.split(':');
              // What was cited, as written: the path can be a partial one, and there can be more line ranges.
              const [, written, lines] = /^(.*?)(?::([\d\s,-]+))?$/.exec(decodeURIComponent(label))!;
              return (
                <CodeRef
                  path={decodeURIComponent(enc)}
                  startLine={lineOf(s)}
                  endLine={lineOf(e)}
                  shownPath={written}
                  lines={lines?.includes(',') ? lines : undefined}
                />
              );
            }
            return (
              <a href={href} target="_blank" rel="noreferrer noopener">
                {kids}
              </a>
            );
          },
          // Never load images: this is model output, and a remote image's URL could carry repository data out.
          img({ alt }) {
            return <span className="muted">[image{alt ? `: ${alt}` : ''}]</span>;
          },
          code({ className, children: kids, node }) {
            const text = String(kids ?? '');
            if (!className && !text.includes('\n')) {
              const m = text.match(PATH_LIKE);
              // With the file list, link what resolves to a file (`App.tsx:12` included); before it
              // loads, only what looks like a path.
              const target = m && (resolve ? resolve(m[1]) : text.includes('/') || m[2] ? m[1] : null);
              if (m && target) {
                const [, , s, e] = m;
                return <CodeRef path={target} startLine={lineOf(s)} endLine={lineOf(e ?? s)} shownPath={m[1]} />;
              }
              const name = NAME_LIKE.exec(text)?.[1];
              if (name && name.length > 1)
                return <NamedRef text={text} name={name} paths={resolve ? pathsIn(lines[(node?.position?.start.line ?? 0) - 1] ?? '', resolve) : []} />;
            }
            return <code className={className}>{kids}</code>;
          },
        }}
      >
        {linkCitations(md, resolve)}
      </ReactMarkdown>
    </div>
  );
}
