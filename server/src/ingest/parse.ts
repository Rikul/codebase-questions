/**
 * Lightweight, regex-based extraction of runtime signals: routes, env vars, security and
 * infrastructure patterns, HTTP calls and manifests. Definitions and imports found here are the
 * fallback for languages without a parser; `ingest/code/` replaces them where a real parser exists.
 */
export interface ImportRef {
  spec: string;
  line: number;
}
export interface SymbolRef {
  name: string;
  kind: string;
  line: number;
  exported: boolean;
  /** Last line of the definition body (inclusive). */
  endLine?: number;
  /** Enclosing class/module name for methods. */
  parent?: string;
  /** Trimmed definition line. */
  signature?: string;
}
export interface RouteRef {
  method: string;
  path: string;
  line: number;
}
export interface SignalRef {
  kind: string;
  detail: string;
  line: number;
}

export interface FileFacts {
  imports: ImportRef[];
  symbols: SymbolRef[];
  routes: RouteRef[];
  envVars: SignalRef[];
  /** Security-relevant patterns (sinks, crypto, secrets, auth). */
  security: SignalRef[];
  /** Infrastructure touch points: db, cache, queue, http clients, etc. */
  infra: SignalRef[];
  /** URL paths this file calls (string literals such as fetch('/api/users')), matched to routes later. */
  httpCalls: { path: string; line: number }[];
  isEntry: boolean;
  isTest: boolean;
}

export interface Dependency {
  name: string;
  version: string;
  ecosystem: string;
  manifest: string;
  dev: boolean;
}

const JS_LANGS = new Set(['typescript', 'tsx', 'javascript', 'jsx', 'vue', 'svelte', 'astro']);

let lastText = '';
let lastStarts: number[] = [];

function lineOf(text: string, index: number): number {
  if (text !== lastText) {
    lastText = text;
    lastStarts = [0];
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lastStarts.push(i + 1);
  }
  let lo = 0;
  let hi = lastStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lastStarts[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** Languages whose comments start with `#` (and, for these, never `//`). */
const HASH_ONLY = new Set(['python', 'ruby', 'shell', 'bash', 'yaml', 'perl', 'r', 'elixir', 'toml', 'dockerfile', 'makefile']);

/**
 * Comment spans ([start, end) offsets) in source text, skipping over string literals so that `//`
 * in a URL or `#` in a string is not a comment. Covers `//`, `/* *\/` and `#` comments.
 */
export function commentSpans(text: string, lang: string | null): [number, number][] {
  const hash = HASH_ONLY.has(lang ?? '') || lang === 'php';
  const slash = !HASH_ONLY.has(lang ?? '');
  const spans: [number, number][] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"' || c === "'" || c === '`') {
      i = skipStringLiteral(text, i);
    } else if ((slash && c === '/' && text[i + 1] === '/') || (hash && c === '#')) {
      const end = text.indexOf('\n', i);
      spans.push([i, end < 0 ? n : end]);
      i = end < 0 ? n : end;
    } else if (slash && c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      spans.push([i, end < 0 ? n : end + 2]);
      i = end < 0 ? n : end + 2;
    } else i++;
  }
  return spans;
}

/** The offset just past the string literal that opens at `i`. */
function skipStringLiteral(text: string, i: number): number {
  const n = text.length;
  const c = text[i];
  // Python/Ruby triple-quoted strings end at the matching triple quote.
  const triple = c !== '`' && text.startsWith(c.repeat(3), i);
  const close = triple ? c.repeat(3) : c;
  i += close.length;
  while (i < n && !text.startsWith(close, i)) {
    if (text[i] === '\\') i++;
    else if (text[i] === '\n' && !triple && c !== '`') break; // unterminated: stop at the line end
    i++;
  }
  return i + close.length;
}

function inSpans(spans: [number, number][], index: number): boolean {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (index < spans[mid][0]) hi = mid - 1;
    else if (index >= spans[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

function allMatches(text: string, re: RegExp, fn: (m: RegExpExecArray, line: number) => void) {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  let m: RegExpExecArray | null;
  while ((m = g.exec(text))) {
    fn(m, lineOf(text, m.index));
    if (m.index === g.lastIndex) g.lastIndex++;
  }
}

const IMPORT_PATTERNS: Record<string, RegExp[]> = {
  js: [
    /^[ \t]*import\s+(?:type\s+)?(?:[\w*{}\s,$]+\s+from\s+)?['"]([^'"]+)['"]/m,
    /^[ \t]*export\s+(?:type\s+)?[\w*{}\s,$]+\s+from\s+['"]([^'"]+)['"]/m,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/,
  ],
  python: [/^[ \t]*from\s+([.\w]+)\s+import\b/m, /^[ \t]*import\s+([\w.]+(?:\s*,\s*[\w.]+)*)/m],
  go: [/^[ \t]*import\s+"([^"]+)"/m, /^[ \t]+(?:\w+\s+)?"([^"]+)"\s*$/m],
  rust: [/^[ \t]*(?:pub\s+)?use\s+([\w:]+)/m, /^[ \t]*(?:pub\s+)?mod\s+(\w+)\s*;/m, /^[ \t]*extern\s+crate\s+(\w+)/m],
  java: [/^[ \t]*import\s+(?:static\s+)?([\w.]+)(?:\.\*)?\s*;/m],
  kotlin: [/^[ \t]*import\s+([\w.]+)/m],
  csharp: [/^[ \t]*using\s+([\w.]+)\s*;/m],
  ruby: [/^[ \t]*require(?:_relative)?\s+['"]([^'"]+)['"]/m],
  php: [/^[ \t]*use\s+([\w\\]+)/m, /\b(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"]+)['"]/],
  c: [/^[ \t]*#\s*include\s+"([^"]+)"/m],
};

function langFamily(lang: string | null): string | null {
  if (!lang) return null;
  if (JS_LANGS.has(lang)) return 'js';
  if (lang === 'cpp' || lang === 'objective-c') return 'c';
  return IMPORT_PATTERNS[lang] ? lang : null;
}

const SYMBOL_PATTERNS: Record<string, { re: RegExp; kind: string }[]> = {
  js: [
    { re: /^[ \t]*(export\s+(?:default\s+)?)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/m, kind: 'function' },
    { re: /^[ \t]*(export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/m, kind: 'class' },
    { re: /^[ \t]*(export\s+)?(?:interface|type)\s+([A-Za-z_$][\w$]*)/m, kind: 'type' },
    { re: /^[ \t]*(export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>/m, kind: 'function' },
    { re: /^[ \t]*(export\s+)?enum\s+([A-Za-z_$][\w$]*)/m, kind: 'enum' },
    { re: /^(export\s+(?:default\s+)?)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=/m, kind: 'constant' },
    { re: /^(export\s+(?:default\s+)?)?(?:let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=/m, kind: 'variable' },
    {
      re: /^[ \t]+()(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>\n]*>)?\([^)\n]*\)\s*(?::\s*[^{\n]+)?\{\s*$/m,
      kind: 'method',
    },
  ],
  python: [
    { re: /^()(?:async\s+)?def\s+([A-Za-z_]\w*)/m, kind: 'function' },
    { re: /^[ \t]+()(?:async\s+)?def\s+([A-Za-z_]\w*)/m, kind: 'method' },
    { re: /^()([A-Z][A-Z0-9_]{2,})\s*(?::[^=\n]+)?=/m, kind: 'constant' },
    { re: /^()([a-z_][a-z0-9_]*)\s*(?::[^=\n]+)?=(?!=)/m, kind: 'variable' },
    { re: /^()class\s+([A-Za-z_]\w*)/m, kind: 'class' },
  ],
  go: [
    { re: /^()func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/m, kind: 'function' },
    { re: /^()type\s+([A-Za-z_]\w*)\s+(?:struct|interface)/m, kind: 'type' },
  ],
  rust: [
    { re: /^[ \t]*(pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/m, kind: 'function' },
    { re: /^[ \t]*(pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/m, kind: 'type' },
  ],
  java: [
    { re: /^[ \t]*(public\s+)?(?:abstract\s+|final\s+)*(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/m, kind: 'class' },
    { re: /^[ \t]+(public\s+)?(?:static\s+|final\s+|synchronized\s+)*[\w<>[\],\s]+\s+([a-z]\w*)\s*\([^)]*\)\s*(?:throws [\w.,\s]+)?\{/m, kind: 'method' },
  ],
  kotlin: [
    { re: /^[ \t]*()(?:data\s+|sealed\s+|open\s+)?class\s+([A-Za-z_]\w*)/m, kind: 'class' },
    { re: /^[ \t]*()(?:suspend\s+)?fun\s+(?:<[^>]+>\s*)?([A-Za-z_]\w*)/m, kind: 'function' },
  ],
  csharp: [{ re: /^[ \t]*(public\s+)?(?:static\s+|sealed\s+|abstract\s+|partial\s+)*(?:class|interface|record|struct)\s+([A-Za-z_]\w*)/m, kind: 'class' }],
  ruby: [
    { re: /^[ \t]*()class\s+([A-Z]\w*(?:::\w+)*)/m, kind: 'class' },
    { re: /^[ \t]*()module\s+([A-Z]\w*)/m, kind: 'module' },
    { re: /^[ \t]*()def\s+(?:self\.)?([a-z_]\w*[?!]?)/m, kind: 'method' },
  ],
  php: [
    { re: /^[ \t]*()(?:final\s+|abstract\s+)?class\s+([A-Za-z_]\w*)/m, kind: 'class' },
    { re: /^[ \t]*(public\s+)?(?:static\s+)?function\s+([A-Za-z_]\w*)/m, kind: 'function' },
  ],
};

/** A call whose first argument is a URL path literal: fetch('/api/x'), api(`/repos/${id}`), requests.get(f"{BASE}/x"). */
const HTTP_CALL = /([\w$.]+)\s*(?:<[^<>()]*>)?\(\s*f?(['"`])((?:\$?\{[^}]*\})?\/[^'"`\s]*)\2/g;
/** Callees that take paths but are not API calls (navigation, files, string helpers, imports). */
const NOT_HTTP_CALLEE =
  /(?:^|\.)(?:require|import|navigate|push|replace|redirect|Link|href|route|join|resolve|relative|startsWith|endsWith|includes|test|match|split|readFile\w*|sendFile|static|existsSync|open|glob|use)$/i;
const ASSET_PATH = /\.(?:png|jpe?g|gif|svg|ico|webp|css|scss|js|mjs|map|html?|woff2?|ttf|txt|md|json)(?:$|\?)/i;

const ROUTE_PATTERNS: RegExp[] = [
  // express / koa / fastify / hono style: app.get('/x', ...), router.post("/y")
  /(?:\b[\w$]*(?:app|router|server|api|routes?|fastify)|\b(?:r|e|g|mux))\.(get|post|put|patch|delete|options|head|all|use)\(\s*['"`]([^'"`]+)['"`]/i,
  // Flask / FastAPI: @app.get("/x"), @router.post("/x"), @app.route("/x", methods=[...])
  /@\w+\.(get|post|put|patch|delete|route|api_route|websocket)\(\s*['"]([^'"]+)['"]/i,
  // Spring: @GetMapping("/x")
  /@(Get|Post|Put|Patch|Delete|Request)Mapping\(\s*(?:value\s*=\s*|path\s*=\s*)?\{?\s*"([^"]+)"/,
  // Go net/http, gin, echo, chi: HandleFunc("/x", ...), r.GET("/x")
  /\b(?:HandleFunc|Handle)\(\s*"([^"]+)"/,
  /\.\s*(GET|POST|PUT|PATCH|DELETE)\(\s*"([^"]+)"/,
  // Django urls: path('x/', view)
  /\b(?:re_)?path\(\s*r?['"]([^'"]*)['"]\s*,/,
  // Rails: get '/x', to: ...
  /^[ \t]*(get|post|put|patch|delete|resources|resource)\s+[:'"]([\w/:.-]+)/m,
  // Next.js / Remix handlers: export async function GET(
  /^[ \t]*export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\s*\(()/m,
];

const ENV_PATTERNS: RegExp[] = [
  /process\.env\.([A-Z][A-Z0-9_]+)/,
  /process\.env\[\s*['"]([A-Z][A-Z0-9_]+)['"]\s*\]/,
  /import\.meta\.env\.([A-Z][A-Z0-9_]+)/,
  /os\.(?:environ\.get|getenv|environ\[)\(?\s*['"]([A-Z][A-Z0-9_]+)['"]/,
  /os\.Getenv\(\s*"([A-Z][A-Z0-9_]+)"/,
  /env::var\(\s*"([A-Z][A-Z0-9_]+)"/,
  /System\.getenv\(\s*"([A-Z][A-Z0-9_]+)"/,
  /ENV\[\s*['"]([A-Z][A-Z0-9_]+)['"]\s*\]/,
];

const SECURITY_PATTERNS: { kind: string; re: RegExp }[] = [
  { kind: 'code-exec', re: /\beval\s*\(|\bnew\s+Function\s*\(|\bvm\.runIn\w+Context\b|\bexec\s*\(\s*compile\b/ },
  {
    kind: 'command-exec',
    re: /\bchild_process\b|\b(?:execSync|spawnSync|execFile)\s*\(|\bsubprocess\.(?:run|call|Popen|check_output)\b|\bos\.system\s*\(|\bexec\.Command\s*\(|Runtime\.getRuntime\(\)\.exec|\bshell_exec\s*\(|`[^`]*\$\{[^}]+\}[^`]*`\s*\)\s*;?\s*\/\/\s*shell/,
  },
  { kind: 'shell-true', re: /shell\s*=\s*True|shell:\s*true/ },
  {
    kind: 'sql-concat',
    re: /"[^"]*\b(?:SELECT\b[^"]*\bFROM|INSERT\s+INTO|UPDATE\b[^"]*\bSET|DELETE\s+FROM)\b[^"]*"\s*\+|'[^']*\b(?:SELECT\b[^']*\bFROM|INSERT\s+INTO|UPDATE\b[^']*\bSET|DELETE\s+FROM)\b[^']*'\s*\+|f["'](?:SELECT|INSERT|UPDATE|DELETE)\b[^"']*\{|\.(?:query|execute|raw|exec)\(\s*`[^`]*\$\{|(?:SELECT|INSERT|UPDATE|DELETE)\b[^"'%]*["']\s*%\s*\(?\w/i,
  },
  { kind: 'xss-sink', re: /dangerouslySetInnerHTML|\.innerHTML\s*=|\bv-html\b|\|\s*safe\b|mark_safe\(|\bhtml_safe\b|document\.write\(/ },
  { kind: 'deserialization', re: /\bpickle\.loads?\(|\byaml\.load\((?![^)]*SafeLoader)|\bunserialize\(|ObjectInputStream|\bMarshal\.load\b|node-serialize/ },
  { kind: 'weak-crypto', re: /\b(?:md5|sha1)\b\s*\(|createHash\(\s*['"](?:md5|sha1)['"]|\bDES\b|\bRC4\b|Math\.random\(\)/i },
  {
    kind: 'hardcoded-secret',
    re: /(?:api[_-]?key|secret|password|passwd|token|private[_-]?key)\s*[:=]\s*['"][A-Za-z0-9_\-+/=]{12,}['"]|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{36}|sk-[A-Za-z0-9]{32,}/i,
  },
  { kind: 'tls-disabled', re: /rejectUnauthorized\s*:\s*false|verify\s*=\s*False|InsecureSkipVerify\s*:\s*true|NODE_TLS_REJECT_UNAUTHORIZED/ },
  { kind: 'cors-wildcard', re: /Access-Control-Allow-Origin['"]?\s*[,:]\s*['"]\*|origin\s*:\s*['"]\*['"]|allow_origins\s*=\s*\[\s*['"]\*['"]|cors\(\s*\)/ },
  {
    kind: 'auth',
    re: /\b(?:jwt|jsonwebtoken|passport|bcrypt|argon2|oauth|session|csrf|authenticate|authorize|login|isAuthenticated|requireAuth|@login_required|@PreAuthorize|\[Authorize\])/i,
  },
  { kind: 'path-traversal', re: /(?:readFile|createReadStream|sendFile|open)\s*\([^)]*(?:req\.|request\.|params|query)/ },
  { kind: 'ssrf', re: /(?:fetch|axios(?:\.\w+)?|requests\.(?:get|post)|http\.Get|urlopen)\s*\(\s*(?:req\.|request\.|params|query|url\b)/ },
  { kind: 'redirect', re: /res\.redirect\(\s*req\.|redirect\(\s*request\.(?:args|GET)/ },
];

const INFRA_PATTERNS: { kind: string; re: RegExp }[] = [
  { kind: 'db:postgres', re: /\bpg\b['"]|from ['"]pg['"]|psycopg|postgres(?:ql)?:\/\/|lib\/pq|jackc\/pgx|sqlx::Pg/ },
  { kind: 'db:mysql', re: /\bmysql2?\b['"]|pymysql|go-sql-driver\/mysql|mysql:\/\// },
  { kind: 'db:sqlite', re: /better-sqlite3|sqlite3|go-sqlite3|rusqlite/ },
  { kind: 'db:mongo', re: /mongoose|mongodb(?:\+srv)?:\/\/|pymongo|MongoClient/ },
  {
    kind: 'db:orm',
    re: /@prisma\/client|PrismaClient|typeorm|sequelize|drizzle-orm|knex|sqlalchemy|django\.db|gorm\.io|diesel::|ActiveRecord|@Entity\b|EntityFramework|DbContext/,
  },
  { kind: 'cache:redis', re: /\bioredis\b|['"]redis['"]|redis:\/\/|go-redis|import redis|Jedis|Lettuce/ },
  { kind: 'queue', re: /amqplib|rabbitmq|kafkajs|confluent_kafka|sarama|bullmq|\bbull\b['"]|celery|sqs|SQSClient|pubsub|nats\b|kombu|sidekiq|resque/i },
  { kind: 'http-client', re: /\baxios\b|\bfetch\(|node-fetch|got\(|\brequests\.|httpx|http\.Client|reqwest|OkHttp|RestTemplate|WebClient|HttpClient/ },
  { kind: 'grpc', re: /grpc|\.proto['"]/ },
  { kind: 'graphql', re: /apollo|graphql|gql`/ },
  { kind: 'storage', re: /S3Client|aws-sdk|boto3|@google-cloud\/storage|azure-storage|minio/ },
  { kind: 'websocket', re: /socket\.io|\bws\b['"]|WebSocket|websockets/ },
  { kind: 'llm', re: /@anthropic-ai\/sdk|anthropic|openai|langchain/ },
];

export function isTestPath(p: string): boolean {
  return /(^|\/)(__tests__|tests?|spec|e2e|fixtures?)(\/|$)|\.(test|spec)\.\w+$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/.test(p);
}

export function isEntryPath(p: string, content: string): boolean {
  const base = p.split('/').pop()!.toLowerCase();
  if (/^(main|index|app|server|cli|manage|wsgi|asgi|program|__main__)\.(ts|tsx|js|mjs|py|go|rs|java|kt|cs|rb)$/.test(base)) {
    const depth = p.split('/').length;
    if (depth <= 3) return true;
  }
  return /if\s+__name__\s*==\s*['"]__main__['"]|^func main\(\)|^\s*fn main\(\)|public static void main\(|\.listen\(\s*\w*\s*(?:,|\))/m.test(content);
}

const MAX_PARSE_CHARS = 300_000;
const MAX_SIGNAL_LINE = 2000;
/**
 * Languages with no runtime signals (routes, env vars, security patterns). Deliberately not the same list as
 * `NON_CODE_LANGS` in graph.ts: config files such as yaml or toml are still scanned here.
 */
const NO_SIGNAL_LANGS = new Set(['markdown', 'mdx', 'text', 'rst', 'html', 'css', 'scss', 'less', 'json', 'jsonc', 'xml']);
/** Words that look like definitions to the symbol patterns but are keywords. */
const NOT_SYMBOL_NAMES = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'constructor', 'function', 'else', 'do', 'try']);

export function parseFile(p: string, lang: string | null, content: string): FileFacts {
  const fam = langFamily(lang);
  const facts: FileFacts = { imports: [], symbols: [], routes: [], envVars: [], security: [], infra: [], httpCalls: [], isEntry: false, isTest: isTestPath(p) };
  const text = content.length > MAX_PARSE_CHARS ? content.slice(0, MAX_PARSE_CHARS) : content;

  if (fam) {
    facts.imports = findImports(text, fam);
    const symFam = SYMBOL_PATTERNS[fam] ? fam : lang && SYMBOL_PATTERNS[lang] ? lang : null;
    if (symFam) facts.symbols = findSymbols(text, fam, symFam);
  }

  // Docs and data files: keep imports/symbols only (none), skip runtime signals. Static analysis
  // rule files describe the code they look for (`pattern: eval($X)`), so they would match their own rules.
  if (!isCodeLang(lang) || isAnalysisRuleFile(lang, text)) return facts;

  // Examples in comments are not routes or API calls.
  const comments = commentSpans(text, lang);
  facts.routes = findRoutes(p, text, comments);
  if ((fam === 'js' || fam === 'python') && !facts.isTest) facts.httpCalls = findHttpCalls(text, comments, facts.routes);
  linkRouteSymbols(p, lang, text, facts);
  for (const re of ENV_PATTERNS) allMatches(text, re, (m, line) => facts.envVars.push({ kind: 'env', detail: m[1], line }));

  const { security, infra } = findLineSignals(text);
  // Keep the signal lists bounded.
  facts.security = security.slice(0, 40);
  facts.infra = dedupeBy(infra, (s) => s.kind).slice(0, 20);
  facts.envVars = dedupeBy(facts.envVars, (s) => s.detail);
  facts.isEntry = isEntryPath(p, text);
  return facts;
}

/**
 * A semgrep/opengrep rule file: YAML with a top-level `rules:` list whose entries have an `id`,
 * `languages` and a pattern key. Recognized by content, wherever it is in the repo.
 */
export function isAnalysisRuleFile(lang: string | null, text: string): boolean {
  return (
    lang === 'yaml' &&
    /^rules:\s*$/m.test(text) &&
    /^\s*-?\s*id:/m.test(text) &&
    /^\s*languages:/m.test(text) &&
    /^\s*-?\s*(?:pattern|patterns|pattern-either|pattern-regex|pattern-sources|pattern-sinks):/m.test(text)
  );
}

function isCodeLang(lang: string | null): boolean {
  return lang !== null && !NO_SIGNAL_LANGS.has(lang);
}

function findImports(text: string, fam: string): ImportRef[] {
  let imports: ImportRef[] = [];
  for (const re of IMPORT_PATTERNS[fam]) {
    allMatches(text, re, (m, line) => {
      const spec = m[1];
      if (fam === 'python' && !spec.startsWith('.') && spec.includes(',')) {
        for (const s of spec.split(',')) imports.push({ spec: s.trim(), line });
      } else imports.push({ spec, line });
    });
  }
  if (fam === 'go') {
    // Only keep import-looking strings from import blocks.
    const block = text.match(/import\s*\(([\s\S]*?)\)/);
    imports = imports.filter((i) => !block || block[1].includes(`"${i.spec}"`) || /^[ \t]*import\s+"/m.test(text));
  }
  return imports;
}

function findSymbols(text: string, fam: string, symFam: string): SymbolRef[] {
  const symbols: SymbolRef[] = [];
  for (const { re, kind } of SYMBOL_PATTERNS[symFam]) {
    allMatches(text, re, (m, line) => {
      const name = m[2];
      if (!name || NOT_SYMBOL_NAMES.has(name)) return;
      let exported = Boolean(m[1]);
      if (fam === 'go') exported = /^[A-Z]/.test(name);
      if (fam === 'python') exported = !name.startsWith('_');
      symbols.push({ name, kind, line, exported });
    });
  }
  return computeRanges(text.split('\n'), symbols, fam);
}

function findRoutes(p: string, text: string, comments: [number, number][]): RouteRef[] {
  const routes: RouteRef[] = [];
  for (const re of ROUTE_PATTERNS) {
    allMatches(text, re, (m, line) => {
      if (inSpans(comments, m.index)) return;
      const [method, route] = m[2] !== undefined ? [m[1], m[2]] : ['ANY', m[1]];
      if (method.toLowerCase() === 'use' && !String(route).startsWith('/')) return;
      if (!route && !/^(GET|POST|PUT|PATCH|DELETE)$/.test(method)) return;
      routes.push({ method: method.toUpperCase(), path: route || `/${p.replace(/\/route\.\w+$/, '')}`, line });
    });
  }
  return routes;
}

function findHttpCalls(text: string, comments: [number, number][], routes: RouteRef[]): { path: string; line: number }[] {
  const calls: { path: string; line: number }[] = [];
  const routeLines = new Set(routes.map((r) => r.line));
  allMatches(text, HTTP_CALL, (m, line) => {
    if (routeLines.has(line) || NOT_HTTP_CALLEE.test(m[1]) || ASSET_PATH.test(m[3])) return;
    if (inSpans(comments, m.index)) return;
    calls.push({ path: m[3].replace(/^(?:\$?\{[^}]*\})/, ''), line });
  });
  return calls;
}

/** Security and infrastructure patterns, matched one line at a time. */
function findLineSignals(text: string): { security: SignalRef[]; infra: SignalRef[] } {
  const security: SignalRef[] = [];
  const infra: SignalRef[] = [];
  text.split('\n').forEach((l, i) => {
    if (l.length > MAX_SIGNAL_LINE) return;
    for (const { kind, re } of SECURITY_PATTERNS) {
      if (re.test(l)) security.push({ kind, detail: l.trim().slice(0, 200), line: i + 1 });
    }
    for (const { kind, re } of INFRA_PATTERNS) {
      if (re.test(l)) infra.push({ kind, detail: l.trim().slice(0, 160), line: i + 1 });
    }
  });
  return { security, infra };
}

/**
 * Tie routes to code. Inline route handlers (`router.get('/x', (req, res) => {...})`) become
 * pseudo-symbols of kind 'route', so call sites inside them have a meaningful caller and flows can
 * start from them; a decorated route function (Flask, FastAPI) gets the route in its signature.
 * Runs again after a parser replaces the regex symbols.
 */
export function linkRouteSymbols(p: string, lang: string | null, content: string, facts: FileFacts) {
  const fam = langFamily(lang);
  if (!facts.routes.length) return;
  const text = content.length > 300_000 ? content.slice(0, 300_000) : content;
  if (fam && BRACE_FAMS.has(fam)) {
    const lines = text.split('\n');
    for (const r of facts.routes) {
      const l = lines[r.line - 1] ?? '';
      if (facts.symbols.some((s) => s.line === r.line)) continue;
      // The registration call, which may span lines: `r.post('/x', mw, (req, res) => { ... })`.
      const end = parenEnd(lines, r.line - 1) ?? braceEnd(lines, r.line - 1);
      const body = lines.slice(r.line - 1, (end ?? r.line - 1) + 1).join('\n');
      if (!/=>|function\b/.test(body)) continue; // a named handler: its own symbol, linked through references
      facts.symbols.push({
        name: `${r.method} ${r.path}`,
        kind: 'route',
        line: r.line,
        endLine: (end ?? r.line - 1) + 1,
        exported: false,
        signature: l.trim().slice(0, 200),
      });
    }
    facts.symbols.sort((a, b) => a.line - b.line);
  } else if (fam === 'python') {
    // Decorated route functions: attach the route to the following def.
    for (const r of facts.routes) {
      const def = facts.symbols.find((s) => s.line > r.line && s.line <= r.line + 3 && (s.kind === 'function' || s.kind === 'method'));
      if (def && !def.signature?.includes(' → ')) def.signature = `${r.method} ${r.path} → ${def.signature}`;
    }
  }
}

function dedupeBy<T>(arr: T[], key: (t: T) => string): T[] {
  const seen = new Set<string>();
  return arr.filter((x) => {
    const k = key(x);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ---------- Manifests ----------

type PushDep = (name: string, version: string, ecosystem: string, dev?: boolean) => unknown;

const parsePackageJson = (content: string, push: PushDep) => {
  const j = JSON.parse(content);
  for (const [n, v] of Object.entries(j.dependencies ?? {})) push(n, String(v), 'npm');
  for (const [n, v] of Object.entries(j.peerDependencies ?? {})) push(n, String(v), 'npm');
  for (const [n, v] of Object.entries(j.devDependencies ?? {})) push(n, String(v), 'npm', true);
};

const parseRequirements = (content: string, push: PushDep, base: string) => {
  for (const l of content.split('\n')) {
    const m = l.trim().match(/^([A-Za-z0-9_.\-[\]]+)\s*([=<>!~]=?.*)?$/);
    if (m && !l.trim().startsWith('#') && !l.trim().startsWith('-')) push(m[1], (m[2] ?? '').trim(), 'pypi', /dev|test/.test(base));
  }
};

const parsePyproject = (content: string, push: PushDep) => {
  const block = content.match(/dependencies\s*=\s*\[([\s\S]*?)\]/);
  if (block) for (const m of block[1].matchAll(/['"]([A-Za-z0-9_.-]+)\s*([^'"]*)['"]/g)) push(m[1], m[2].trim(), 'pypi');
  const poetry = content.match(/\[tool\.poetry\.dependencies\]([\s\S]*?)(?:\n\[|$)/);
  if (poetry) for (const m of poetry[1].matchAll(/^([A-Za-z0-9_.-]+)\s*=\s*['"{]?([^'"\n}]*)/gm)) if (m[1] !== 'python') push(m[1], m[2], 'pypi');
};

const parseGoMod = (content: string, push: PushDep) => {
  for (const m of content.matchAll(/^[ \t]*(?:require\s+)?([\w.-]+\.[\w.\-/]+)\s+(v[\w.\-+]+)/gm)) push(m[1], m[2], 'go');
};

const parseCargo = (content: string, push: PushDep) => {
  for (const section of content.split(/^\[/m)) {
    const header = section.split('\n')[0];
    if (!/dependencies\]/.test(header)) continue;
    for (const m of section.matchAll(/^([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|\{[^}]*version\s*=\s*"([^"]*)")?/gm))
      push(m[1], m[2] ?? m[3] ?? '', 'cargo', header.includes('dev'));
  }
};

const parsePom = (content: string, push: PushDep) => {
  for (const m of content.matchAll(
    /<dependency>[\s\S]*?<groupId>([^<]+)<\/groupId>[\s\S]*?<artifactId>([^<]+)<\/artifactId>(?:[\s\S]*?<version>([^<]+)<\/version>)?[\s\S]*?<\/dependency>/g,
  ))
    push(`${m[1]}:${m[2]}`, m[3] ?? '', 'maven');
};

const parseGradle = (content: string, push: PushDep) => {
  for (const m of content.matchAll(/(implementation|api|compile|testImplementation)\s*\(?\s*['"]([^:'"]+:[^:'"]+):?([^'"]*)['"]/g))
    push(m[2], m[3], 'maven', m[1].startsWith('test'));
};

const parseGemfile = (content: string, push: PushDep) => {
  for (const m of content.matchAll(/^[ \t]*gem\s+['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]+)['"])?/gm)) push(m[1], m[2] ?? '', 'rubygems');
};

const parseComposer = (content: string, push: PushDep) => {
  const j = JSON.parse(content);
  for (const [n, v] of Object.entries(j.require ?? {})) push(n, String(v), 'packagist');
};

const parseCsproj = (content: string, push: PushDep) => {
  for (const m of content.matchAll(/<PackageReference\s+Include="([^"]+)"\s+Version="([^"]+)"/g)) push(m[1], m[2], 'nuget');
};

/** Manifest parsers, by file name. At most one applies to a file. */
const MANIFEST_PARSERS: { matches: (base: string) => boolean; parse: (content: string, push: PushDep, base: string) => void }[] = [
  { matches: (b) => b === 'package.json', parse: parsePackageJson },
  { matches: (b) => /^requirements.*\.txt$/.test(b), parse: parseRequirements },
  { matches: (b) => b === 'pyproject.toml', parse: parsePyproject },
  { matches: (b) => b === 'go.mod', parse: parseGoMod },
  { matches: (b) => b === 'Cargo.toml', parse: parseCargo },
  { matches: (b) => b === 'pom.xml', parse: parsePom },
  { matches: (b) => b === 'build.gradle' || b === 'build.gradle.kts', parse: parseGradle },
  { matches: (b) => b === 'Gemfile', parse: parseGemfile },
  { matches: (b) => b === 'composer.json', parse: parseComposer },
  { matches: (b) => b.endsWith('.csproj'), parse: parseCsproj },
];

export function parseManifest(p: string, content: string): Dependency[] {
  const base = p.split('/').pop()!;
  const deps: Dependency[] = [];
  const push: PushDep = (name, version, ecosystem, dev = false) => name && deps.push({ name, version: version || '*', ecosystem, manifest: p, dev });
  const parser = MANIFEST_PARSERS.find((m) => m.matches(base));
  try {
    parser?.parse(content, push, base);
  } catch {
    /* malformed manifest: ignore */
  }
  return deps;
}

export const MANIFEST_NAMES =
  /(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|go\.mod|Cargo\.toml|pom\.xml|build\.gradle(\.kts)?|Gemfile|composer\.json|[^/]+\.csproj)$/;

// ---------- Symbol ranges ----------

const BRACE_FAMS = new Set(['js', 'go', 'rust', 'java', 'kotlin', 'csharp', 'php', 'c', 'scala', 'swift']);
const CONTAINER_KINDS = new Set(['class', 'type', 'module', 'enum']);

function indentOf(l: string): number {
  const m = l.match(/^[ \t]*/)![0];
  return m.replace(/\t/g, '    ').length;
}

/** Where a line scan is: inside a block comment and/or a string. */
interface LexState {
  inBlock: boolean;
  quote: string | null;
}

/**
 * Walk one line, skipping comments and string literals roughly, and call `onCode` for each other
 * character. Stops early, returning true, when `onCode` does.
 */
function lexLine(l: string, st: LexState, onCode: (c: string) => boolean): boolean {
  for (let j = 0; j < l.length; j++) {
    const c = l[j];
    if (st.inBlock) {
      if (c === '*' && l[j + 1] === '/') {
        st.inBlock = false;
        j++;
      }
      continue;
    }
    if (st.quote) {
      if (c === '\\') j++;
      else if (c === st.quote) st.quote = null;
      continue;
    }
    if (c === '/' && l[j + 1] === '/') break;
    if (c === '/' && l[j + 1] === '*') {
      st.inBlock = true;
      j++;
    } else if (c === '"' || c === "'" || c === '`') st.quote = c;
    else if (onCode(c)) return true;
  }
  return false;
}

/** Find the line where the brace block opened at/after `start` closes. Strings and comments are skipped roughly. */
export function braceEnd(lines: string[], start: number): number | null {
  let depth = 0;
  let opened = false;
  const st: LexState = { inBlock: false, quote: null };
  const onCode = (c: string) => {
    if (c === '{') {
      depth++;
      opened = true;
    } else if (c === '}') {
      depth--;
      if (opened && depth <= 0) return true;
    }
    return false;
  };
  for (let i = start; i < Math.min(lines.length, start + 5000); i++) {
    st.quote = null; // a string does not continue onto the next line
    if (lexLine(lines[i], st, onCode)) return i;
    // Statement without a block (e.g. `const x = 1;` or an expression arrow fn).
    const l = lines[i];
    if (!opened && /[;,)]\s*$/.test(l.trim()) && !/[({[]\s*$/.test(l)) return i;
    if (!opened && i - start > 6) return start;
  }
  return null;
}

/** The 0-based line where the call opened on line `start` (0-based) closes, or null. Strings and comments are skipped roughly. */
export function parenEnd(lines: string[], start: number): number | null {
  let depth = 0;
  let opened = false;
  const st: LexState = { inBlock: false, quote: null };
  const onCode = (c: string) => {
    if (c === '(') {
      depth++;
      opened = true;
    } else if (c === ')') {
      depth--;
      if (opened && depth <= 0) return true;
    }
    return false;
  };
  for (let i = start; i < Math.min(lines.length, start + 2000); i++) {
    if (lexLine(lines[i], st, onCode)) return i;
    if (st.quote !== '`') st.quote = null; // only template literals span lines
  }
  return null;
}

/** Last line (0-based) of a Python definition: before the next line indented no deeper, closing brackets aside. */
function pythonEnd(lines: string[], i: number, kind: string): number {
  if (kind === 'constant') return i;
  const ind = indentOf(lines[i] ?? '');
  let end = i;
  for (let j = i + 1; j < lines.length; j++) {
    const l = lines[j];
    if (!l.trim()) continue;
    if (indentOf(l) <= ind && !/^[ \t]*[)\]}]/.test(l)) break;
    end = j;
  }
  return end;
}

/** Last line (0-based) of a Ruby definition: the `end` at the same indent, or null. */
function rubyEnd(lines: string[], i: number): number | null {
  const ind = indentOf(lines[i] ?? '');
  for (let j = i + 1; j < lines.length; j++) {
    if (/^[ \t]*end\b/.test(lines[j]) && indentOf(lines[j]) === ind) return j;
  }
  return null;
}

function rangeEnd(lines: string[], i: number, kind: string, fam: string): number | null {
  if (BRACE_FAMS.has(fam)) return braceEnd(lines, i);
  if (fam === 'python') return pythonEnd(lines, i, kind);
  if (fam === 'ruby') return rubyEnd(lines, i);
  return null;
}

/** Sort by line and drop repeats of the same name on the same line. */
function sortedUnique(symbols: SymbolRef[]): SymbolRef[] {
  const seen = new Set<string>();
  return symbols
    .sort((a, b) => a.line - b.line)
    .filter((s) => {
      const k = `${s.name}:${s.line}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

/** The innermost container whose range strictly contains the symbol. */
function innermostContainer(syms: SymbolRef[], s: SymbolRef): SymbolRef | undefined {
  let best: SymbolRef | undefined;
  for (const c of syms) {
    if (c === s || !CONTAINER_KINDS.has(c.kind) || !c.endLine) continue;
    if (c.line < s.line && c.endLine >= (s.endLine ?? s.line) && (!best || c.line > best.line)) best = c;
  }
  return best;
}

/** A JS "method" that is deeply indented, has no container and is not declared as a function: control flow inside a function. */
function isControlFlowLookalike(s: SymbolRef, lines: string[], fam: string): boolean {
  const text = lines[s.line - 1] ?? '';
  return fam === 'js' && s.kind === 'function' && !s.parent && /^\s{4,}/.test(text) && !/^[ \t]*(export|async|function)/.test(text);
}

export function computeRanges(lines: string[], symbols: SymbolRef[], fam: string): SymbolRef[] {
  const syms = sortedUnique(symbols);
  for (const s of syms) {
    const i = s.line - 1;
    s.signature = (lines[i] ?? '').trim().slice(0, 200);
    s.endLine = (rangeEnd(lines, i, s.kind, fam) ?? i) + 1;
  }
  for (const s of syms) {
    const best = innermostContainer(syms, s);
    if (best) s.parent = best.name;
    // A "method" match outside any container is really a nested function or a false positive.
    if (s.kind === 'method' && !best && fam === 'js') s.kind = 'function';
  }
  return syms.filter((s) => !isControlFlowLookalike(s, lines, fam));
}

/** Innermost symbol containing a line. */
export function enclosingSymbol(symbols: SymbolRef[], line: number): SymbolRef | undefined {
  let best: SymbolRef | undefined;
  for (const s of symbols) {
    if (s.line <= line && (s.endLine ?? s.line) >= line && (!best || s.line >= best.line)) best = s;
  }
  return best;
}
