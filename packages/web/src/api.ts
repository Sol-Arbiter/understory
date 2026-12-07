export interface TreeNode {
  name: string;
  path: string;
  kind: "directory" | "concept" | "reserved";
  type?: string;
  title?: string;
  description?: string;
  children?: TreeNode[];
}

export interface Concept {
  path: string;
  frontmatter: Record<string, unknown> & { type: string };
  body: string;
  /** sha256 of the raw document — the content revision for conflict-checked writes. */
  revision: string;
}

export interface SearchHit {
  path: string;
  type: string;
  title?: string;
  description?: string;
  snippet?: string;
}

export interface LogEntry {
  date: string;
  action: "Creation" | "Update" | "Deletion";
  summary: string;
}

export interface ConformanceReport {
  conformant: boolean;
  conceptCount: number;
  directoryCount: number;
  issues: { path: string; severity: "error" | "warning"; message: string }[];
}

export interface GraphNode {
  path: string;
  title?: string;
  type?: string;
  description?: string;
  links: number;
}

export interface GraphData {
  nodes: GraphNode[];
  edges: { source: string; target: string }[];
}

export interface TraceStep {
  seq: number;
  tool: string;
  summary: string;
  paths: string[];
  write?: boolean;
}

export interface TraceSummary {
  id: string;
  kind: "query" | "mutation" | "chat";
  input: string;
  startedAt: string;
  durationMs: number;
  notation: string;
  stepCount: number;
  usage?: { inputTokens: number; outputTokens: number };
}

export interface QueryTrace extends TraceSummary {
  steps: TraceStep[];
  answer: string;
}

/** Which memory this session is talking to. `profile` is null when the server hosts a single memory. */
export interface ProfileInfo {
  mode: "single" | "profiles";
  profile: string | null;
}

export interface AppConfig {
  model: string;
  format: "openai" | "anthropic" | string;
  fallbackConfigured: boolean;
}

// ── Mutation history & recovery ────────────────────────────────────────

export interface MutationViolation {
  code: string;
  message: string;
  hint?: string;
}

export interface MutationRecord {
  id: string;
  /** ISO timestamp. */
  at: string;
  action: "Creation" | "Update" | "Deletion" | "Restore";
  result: "applied" | "rejected" | "rolled-back";
  path: string;
  actor: string;
  profile?: string | null;
  runId?: string;
  tool?: string;
  summary: string;
  /** Why a rejected mutation was refused. */
  violations?: MutationViolation[];
  /** Reason attached to an explicit destructive override. */
  override?: { reason: string };
  beforeHash?: string;
  afterHash?: string;
  bodyChars?: { before: number; after: number };
  rollbackOf?: string[];
}

export interface DiffLine {
  type: "context" | "added" | "removed";
  text: string;
}

export interface DiffHunk {
  aStart: number;
  bStart: number;
  aCount: number;
  bCount: number;
  lines: DiffLine[];
}

export interface HistoryDetail {
  record: MutationRecord;
  hasBefore: boolean;
  hasAfter: boolean;
  /** Null for rejected records (nothing changed) or when snapshots were pruned. */
  hunks: DiffHunk[] | null;
}

export interface VersionInfo {
  hash: string;
  at: string;
  label: string;
  recordId: string;
  current: boolean;
  restorable: boolean;
}

export interface HistoryPage {
  records: MutationRecord[];
  nextBeforeId: string | null;
}

const TOKEN_KEY = "understory-token";

export function getAuthToken(): string {
  return localStorage.getItem(TOKEN_KEY) ?? "";
}

export function setAuthToken(token: string): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

/** Headers for API calls — includes the bearer token when one is stored. */
export function authHeaders(): Record<string, string> {
  const token = getAuthToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** On a 401: whether the server wants a profile key or its single AUTH_TOKEN. */
    public readonly authMode?: ProfileInfo["mode"]
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * Resolve an API path against the page URL so calls work when the UI is served
 * behind a path-prefixing reverse proxy (e.g. https://host/understory/), where
 * a root-absolute "/api/..." would escape the prefix. Matches how the page's
 * relative asset URLs resolve.
 */
export function apiUrl(path: string): string {
  return new URL(path.replace(/^\//, ""), document.baseURI).toString();
}

/** Read a failed response once: message for the ApiError, parsed body as details. */
async function toError(res: Response): Promise<ApiError & { details?: unknown }> {
  const text = await res.text();
  let details: unknown;
  let authMode: ProfileInfo["mode"] | undefined;
  try {
    details = JSON.parse(text);
    const mode = (details as { mode?: unknown }).mode;
    if (mode === "single" || mode === "profiles") authMode = mode;
  } catch {
    // Not JSON: no structured details.
  }
  const err = new ApiError(res.status, `${res.status} ${text}`, authMode) as ApiError & {
    details?: unknown;
  };
  err.details = details;
  return err;
}

async function get<T>(url: string): Promise<T> {
  const res = await fetch(apiUrl(url), { headers: authHeaders() });
  if (!res.ok) throw await toError(res);
  return res.json();
}

async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(apiUrl(url), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await toError(res);
  return res.json();
}

export const api = {
  tree: () => get<TreeNode>("/api/tree"),
  concept: (path: string) => get<Concept>(`/api/concept?path=${encodeURIComponent(path)}`),
  search: (q: string) => get<SearchHit[]>(`/api/search?q=${encodeURIComponent(q)}`),
  log: () => get<LogEntry[]>("/api/log"),
  validate: () => get<ConformanceReport>("/api/validate"),
  graph: () => get<GraphData>("/api/graph"),
  traces: () => get<TraceSummary[]>("/api/traces"),
  trace: (id: string) => get<QueryTrace>(`/api/trace?id=${encodeURIComponent(id)}`),
  config: () => get<AppConfig>("/api/config"),
  profile: () => get<ProfileInfo>("/api/profile"),

  // Mutation history & recovery (docs/RECOVERY.md).
  history: (opts: { path?: string; result?: string; limit?: number; beforeId?: string } = {}) => {
    const q = new URLSearchParams();
    if (opts.path) q.set("path", opts.path);
    if (opts.result) q.set("result", opts.result);
    if (opts.limit) q.set("limit", String(opts.limit));
    if (opts.beforeId) q.set("beforeId", opts.beforeId);
    const qs = q.toString();
    return get<HistoryPage>(`/api/history${qs ? `?${qs}` : ""}`);
  },
  historyRecord: (id: string) => get<HistoryDetail>(`/api/history/${encodeURIComponent(id)}`),
  historyContent: (id: string, which: "before" | "after") =>
    get<{ hash: string; content: string }>(
      `/api/history/${encodeURIComponent(id)}/content?which=${which}`
    ),
  versions: (path: string) =>
    get<{ path: string; currentHash: string | null; versions: VersionInfo[] }>(
      `/api/history/versions?path=${encodeURIComponent(path)}`
    ),
  restore: (body: {
    path: string;
    snapshotHash: string;
    expectedCurrentHash?: string;
    reason: string;
  }) => post<{ path: string; revision: string }>("/api/restore", body),
  guards: () => get<{ config: Record<string, number | boolean> }>("/api/guards"),
};
