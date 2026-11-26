export type Protocol = 'openai' | 'anthropic' | 'gemini';
export type Profile = 'quick' | 'relay' | 'full';
export type CheckId = 'C1' | 'C2' | 'C4' | 'C5' | 'C6' | 'C7' | 'C8' | 'C9' | 'C10';
export type CheckName =
  | 'TOOL_CALL_BUDGET_CLIP'
  | 'REASONING_STARVATION'
  | 'STREAM_INCLUDE_USAGE_CONTRACT'
  | 'INITIAL_ROLE_AND_TOOL_INDEX'
  | 'UTF8_MULTIBYTE_INTEGRITY'
  | 'FAKE_STREAMING_BUFFER'
  | 'MODEL_SWAP_DRIFT'
  | 'ANTHROPIC_STREAM_CONTRACT'
  | 'GEMINI_STREAM_CONTRACT';
export type Severity = 'P0' | 'P1';
export type CheckStatus = 'PASS' | 'FAIL' | 'WARN' | 'SKIP';
export type Grade = 'A+' | 'A' | 'F' | 'N/A';

export interface CompareOptions {
  /** Defaults to 'quick'. 'relay' and 'full' include C2 and C8 for OpenAI. */
  profile?: Profile;
  /** Wire protocol. Defaults to 'openai'. */
  protocol?: Protocol;
  /** Deadline for each HTTP request and its stream body. Defaults to 30,000 ms. */
  timeoutMs?: number;
  /** Override the default checks for the selected protocol and profile. */
  checks?: readonly CheckId[];
}

export interface DoctorOptions extends CompareOptions {
  baseUrl: string;
  /** Model to request. When omitted, inferdiff-js uses a protocol-specific default. */
  model?: string;
  /** Raw provider credential. Read it from your server-side environment. */
  apiKey?: string;
}

export interface AuditOptions {
  /** Defaults to auto-detection from the supplied SSE events. */
  protocol?: Protocol;
  profile?: Profile;
  checks?: readonly CheckId[];
  /** Enable when the capture came from a request intended to exhaust its output budget. */
  expectTruncation?: boolean;
  /** Enable when the capture came from a Chat Completions request with include_usage. */
  expectUsage?: boolean;
  /** Optional exact credential value to redact from observations. */
  apiKey?: string;
}

export type ReportMetric =
  | boolean
  | number
  | string
  | null
  | readonly ReportMetric[]
  | { readonly [key: string]: ReportMetric };

export interface CheckResult {
  id: CheckId;
  name: CheckName;
  severity: Severity;
  status: CheckStatus;
  message: string;
  metrics?: Readonly<Record<string, ReportMetric>>;
}

export interface CheckSummary {
  pass: number;
  fail: number;
  warn: number;
  skip: number;
}

export interface Observations {
  model?: string;
  fingerprint?: string;
  /** Time to first generated delta in milliseconds, when timing is available. */
  ttftMs?: number;
}

export interface ReportTarget {
  baseUrl?: string;
  model?: string;
  protocol: Protocol;
}

export interface ReportFields {
  target: ReportTarget;
  profile: Profile;
  checks: CheckResult[];
  grade: Grade;
  summary: CheckSummary;
  observations: Observations;
}

export interface DoctorReport extends ReportFields {
  kind: 'doctor';
  target: ReportTarget & { baseUrl: string; model: string };
}

export interface AuditReport extends ReportFields {
  kind: 'audit';
}

export interface CheckDiff {
  id: CheckId;
  a: CheckStatus | null;
  b: CheckStatus | null;
  changed: boolean;
}

export interface EndpointDiff {
  checks: CheckDiff[];
  /** Whether reported models differ. Null means no usable comparison. */
  modelMismatch: boolean | null;
  /** Whether reported fingerprints differ. Null means no usable comparison. */
  fingerprintMismatch: boolean | null;
  /** Endpoint B's TTFT divided by A's TTFT, when both are available. */
  ttftRatio: number | null;
}

export type CompareVerdict = 'MATCH' | 'DRIFT' | 'BREACH' | 'INCONCLUSIVE';

export interface CompareReport {
  kind: 'compare';
  a: DoctorReport;
  b: DoctorReport;
  diff: EndpointDiff;
  verdict: CompareVerdict;
}

export type Report = DoctorReport | AuditReport | CompareReport;

export interface ProxyOptions {
  /** Absolute HTTP or HTTPS upstream URL. Incoming paths are appended to its path prefix. */
  upstream: string;
  /** Optional HTTP or HTTPS upstream for one retry before the response reaches the client. */
  fallbackUrl?: string;
  /** Raw credential to use for fallback authentication. Requires fallbackUrl. */
  fallbackApiKey?: string;
  /** Timeout for each upstream attempt before response headers when failover is enabled. Defaults to 120,000 ms. */
  timeoutMs?: number;
  /** Local interface to bind. Defaults to 127.0.0.1. */
  host?: string;
  /** Local port. Defaults to 8787. Use 0 to bind an available port. */
  port?: number;
  /** Optional file to append redacted JSONL request summaries to. */
  logJsonl?: string;
  /** Serve the browser dashboard and its event endpoints. Defaults to true. */
  ui?: boolean;
}

export interface ProxyServer {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  /** Stop accepting connections and flush the request summary log. */
  close(): Promise<void>;
}

/** Start a live HTTP proxy with passive SSE checks and wait until it is listening. */
export function startProxyServer(options: ProxyOptions): Promise<ProxyServer>;

/** Make live streaming requests and evaluate the selected contracts. */
export function doctorEndpoint(options: DoctorOptions): Promise<DoctorReport>;

/** Run both targets, applying shared options unless a target overrides them. */
export function compareEndpoints(
  targetA: DoctorOptions,
  targetB: DoctorOptions,
  options?: CompareOptions,
): Promise<CompareReport>;

/** Evaluate a captured SSE transcript without any network calls. */
export function auditSseText(rawSse: string, options?: AuditOptions): AuditReport;

/** Render a report as Markdown. */
export function toMarkdown(report: Report): string;

/** Render a report as JUnit XML for a CI test reporter. */
export function toJUnitXml(report: Report): string;
