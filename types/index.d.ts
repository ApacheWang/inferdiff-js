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
  /** Override auto-detection for the two OpenAI wire dialects. */
  dialect?: 'chat' | 'responses';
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

export type SseDialect = Protocol | 'chat' | 'responses' | 'openai-chat' | 'openai-responses';

export interface SseAssertionOptions {
  /** Defaults to auto-detection from the supplied SSE events. */
  dialect?: SseDialect;
  /** Enable when the capture came from a Chat Completions request with include_usage. */
  expectUsage?: boolean;
  /** Permit P1 warnings. Defaults to false. */
  allowWarnings?: boolean;
}

export interface EndpointAssertionOptions extends Omit<DoctorOptions, 'baseUrl' | 'checks'> {
  /** Minimum acceptable grade. Defaults to 'A'. P0 breaches always throw. */
  minGrade?: Grade;
  /** Permit P1 warnings if the grade meets minGrade. Defaults to false. */
  allowWarnings?: boolean;
}

export interface AssertionReport<Kind extends 'audit' | 'doctor' = 'audit' | 'doctor'> extends ReportFields {
  kind: Kind;
  target: Pick<ReportTarget, 'protocol'>;
  observations: Pick<Observations, 'ttftMs'>;
}

export class InferdiffAssertionError extends Error {
  constructor();
  /** Redacted report, or null when the audit or probes could not run. */
  readonly report: AssertionReport | null;
  /** Failed or warning checks from the report. */
  readonly findings: readonly CheckResult[];
}

export type BadgeStatus = 'PASS' | 'WARN' | 'P0 BREACH' | 'FAIL' | 'ERROR';
export type BadgeSummary = Report
  | Partial<CheckSummary>
  | { summary: Partial<CheckSummary>; grade?: Grade }
  | { grade: Grade }
  | { status: BadgeStatus }
  | { verdict: CompareVerdict };

export interface BadgeOptions {
  /** Short public label. Defaults to 'inferdiff'. */
  label?: string;
}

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
  /** Serve Prometheus metrics at /_inferdiff/metrics. Defaults to true. */
  metrics?: boolean;
  /** Require this Bearer token for metrics scrapes. */
  metricsToken?: string;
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

/** Assert the contracts of a captured SSE transcript without making network calls. */
export function assertSseHonest(rawSse: string, options?: SseAssertionOptions): AssertionReport<'audit'>;

/** Probe a live endpoint and assert its streaming contracts and minimum grade. */
export function assertEndpointHonest(baseUrl: string, options?: EndpointAssertionOptions): Promise<AssertionReport<'doctor'>>;

/** Render an offline, self-contained SVG status badge. */
export function renderBadgeSvg(summary: BadgeSummary, options?: BadgeOptions): string;

/** Render a report as Markdown. */
export function toMarkdown(report: Report): string;

/** Render a report as JUnit XML for a CI test reporter. */
export function toJUnitXml(report: Report): string;
