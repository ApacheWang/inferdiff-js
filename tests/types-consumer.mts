import {
  doctorEndpoint, startProxyServer, toJUnitXml,
  type CheckId, type CheckName, type Profile, type ProxyOptions,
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

export async function proxyUrl(upstream: string, fallbackUrl: string, fallbackApiKey?: string): Promise<URL> {
  const options = {
    upstream, fallbackUrl, fallbackApiKey, timeoutMs: 120_000,
    host: '127.0.0.1', port: 0, logJsonl: 'events.jsonl', ui: false,
  } satisfies ProxyOptions;
  const proxy = await startProxyServer(options);
  const { host, port, url } = proxy;
  const statusUrl = new URL('/_inferdiff/status', url);
  statusUrl.hostname = host;
  statusUrl.port = port.toString();
  await proxy.close();
  return statusUrl;
}
