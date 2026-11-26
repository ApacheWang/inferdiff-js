import {
  assertEndpointHonest, assertSseHonest, doctorEndpoint, InferdiffAssertionError, renderBadgeSvg, startProxyServer, toJUnitXml,
  type AssertionReport, type BadgeSummary, type CheckId, type CheckName, type Profile, type ProxyOptions,
} from 'inferdiff-js';

const profile: Profile = 'relay';
const checks = ['C2', 'C8'] as const satisfies readonly CheckId[];

export const names = {
  C2: 'REASONING_STARVATION',
  C8: 'MODEL_SWAP_DRIFT',
} satisfies Record<(typeof checks)[number], CheckName>;

export async function relayReport(baseUrl: string): Promise<string> {
  return toJUnitXml(await doctorEndpoint({ baseUrl, profile, checks }));
}

export function captureBadge(capture: string): string {
  const report: AssertionReport<'audit'> = assertSseHonest(capture, { dialect: 'openai-chat', expectUsage: true });
  return renderBadgeSvg(report, { label: 'capture' });
}

export async function endpointBadge(baseUrl: string, apiKey?: string): Promise<string> {
  try {
    const report: AssertionReport<'doctor'> = await assertEndpointHonest(baseUrl, { apiKey, profile, minGrade: 'A+' });
    return renderBadgeSvg(report.summary);
  } catch (error) {
    if (!(error instanceof InferdiffAssertionError)) throw error;
    const summary: BadgeSummary = error.report?.summary ?? { status: 'ERROR' };
    const label = error.findings.map(finding => finding.id).join(' ');
    return renderBadgeSvg(summary, { label });
  }
}

export async function proxyUrl(upstream: string, fallbackUrl: string, fallbackApiKey?: string): Promise<URL> {
  const options = {
    upstream, fallbackUrl, fallbackApiKey, timeoutMs: 120_000,
    host: '127.0.0.1', port: 0, logJsonl: 'events.jsonl', ui: false, metrics: true, metricsToken: 'scrape-token',
  } satisfies ProxyOptions;
  const proxy = await startProxyServer(options);
  const { host, port, url } = proxy;
  const metricsUrl = new URL('/_inferdiff/metrics', url);
  metricsUrl.hostname = host;
  metricsUrl.port = port.toString();
  await proxy.close();
  return metricsUrl;
}
