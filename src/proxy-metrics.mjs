import { createHash, timingSafeEqual } from 'node:crypto';

const TTFT_BUCKETS = [50, 100, 250, 500, 1000, 2500, 5000, Infinity];
const DIALECTS = new Set(['openai-chat', 'openai-responses', 'anthropic', 'gemini']);
const DETECTOR_SEVERITY = new Map([['D1', 'P0'], ['D2', 'P1'], ['D3', 'P1'], ['D4', 'P1']]);

function digest(value) {
  return createHash('sha256').update(value).digest();
}

function streamLabels(dialect, failoverUsed) {
  // Interpolate only values from these fixed sets, never URLs or request/response metadata.
  return `dialect="${DIALECTS.has(dialect) ? dialect : 'unknown'}",upstream="${failoverUsed ? 'fallback' : 'primary'}"`;
}

function family(name, type, help) {
  return [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`];
}

export function createProxyMetrics(token) {
  const expected = token === undefined ? undefined : digest(token);
  const findings = new Map();
  const ttft = new Map();
  let activeStreams = 0;

  return {
    authorized(values) {
      if (expected === undefined) return true;
      if (values?.length !== 1) return false;
      const supplied = /^Bearer +(\S+)$/i.exec(values[0])?.[1];
      return supplied !== undefined && timingSafeEqual(expected, digest(supplied));
    },
    streamStarted() {
      activeStreams++;
    },
    observeTtft(milliseconds, dialect, failoverUsed) {
      const labels = streamLabels(dialect, failoverUsed);
      let histogram = ttft.get(labels);
      if (!histogram) {
        histogram = { count: 0, sum: 0, buckets: TTFT_BUCKETS.map(() => 0) };
        ttft.set(labels, histogram);
      }
      histogram.count++;
      histogram.sum += milliseconds;
      for (const [index, limit] of TTFT_BUCKETS.entries()) {
        if (milliseconds <= limit) histogram.buckets[index]++;
      }
    },
    recordFinished(summary) {
      if (!summary.streaming) return;
      activeStreams--;
      const labels = streamLabels(summary.dialect, summary.failover_used);
      for (const { id } of summary.findings) {
        const severity = DETECTOR_SEVERITY.get(id);
        if (severity === undefined) continue;
        const series = `${labels},detector="${id}",severity="${severity}"`;
        findings.set(series, (findings.get(series) ?? 0) + 1);
      }
    },
    render({ requests_total, failovers_total }) {
      const lines = [
        ...family('inferdiff_proxy_requests_total', 'counter', 'Proxied client requests received.'),
        `inferdiff_proxy_requests_total ${requests_total}`,
        ...family('inferdiff_proxy_failovers_total', 'counter', 'Fallback upstream attempts started.'),
        `inferdiff_proxy_failovers_total ${failovers_total}`,
        ...family('inferdiff_proxy_active_streams', 'gauge', 'SSE responses currently open.'),
        `inferdiff_proxy_active_streams ${activeStreams}`,
        ...family('inferdiff_proxy_findings_total', 'counter', 'Contract findings from finished or closed SSE responses.'),
      ];
      for (const [labels, count] of findings) lines.push(`inferdiff_proxy_findings_total{${labels}} ${count}`);
      lines.push(...family('inferdiff_proxy_ttft_ms', 'histogram', 'Time from proxy request to first generated delta in milliseconds.'));
      for (const [labels, { buckets, count, sum }] of ttft) {
        for (const [index, limit] of TTFT_BUCKETS.entries()) {
          const le = limit === Infinity ? '+Inf' : limit;
          lines.push(`inferdiff_proxy_ttft_ms_bucket{${labels},le="${le}"} ${buckets[index]}`);
        }
        lines.push(`inferdiff_proxy_ttft_ms_sum{${labels}} ${sum}`, `inferdiff_proxy_ttft_ms_count{${labels}} ${count}`);
      }
      return lines.join('\n') + '\n';
    },
  };
}
