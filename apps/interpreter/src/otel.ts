import { telemetry } from '@livekit/agents';
import { metrics } from '@opentelemetry/api';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { BatchSpanProcessor, NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import type { StageTimes } from './cascade.ts';

type GuardOutcome = { direction: string; voiced: boolean; retried: boolean };

/**
 * Traces and metrics to an OpenTelemetry Collector (docs/decisions.md, decision 4). Off unless
 * OTEL_EXPORTER_OTLP_ENDPOINT is set. Content is stripped from spans (`allowPii: false`): by default
 * the SDK exports the full prompt and the translation, which here would be health details.
 */
export function startTelemetry(service: string, attributes: Record<string, string>) {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) return { recordStages: (_t: StageTimes) => {}, recordGuard: (_g: GuardOutcome) => {}, shutdown: async () => {} };

  const resource = resourceFromAttributes({ 'service.name': service, ...attributes });
  const fanout = new telemetry.FanoutSpanProcessor();
  const traces = new NodeTracerProvider({
    resource,
    spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter({ url: `${endpoint}/v1/traces` })), fanout],
  });
  traces.register();
  telemetry.setTracerProvider(traces, { metadata: attributes, registerSpanProcessor: (p) => fanout.add(p), allowPii: false });

  const meters = new MeterProvider({
    resource,
    readers: [new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter({ url: `${endpoint}/v1/metrics` }), exportIntervalMillis: 5000 })],
  });
  metrics.setGlobalMeterProvider(meters);
  const stage = meters.getMeter('desk.interpreter').createHistogram('interpreter.stage.duration', {
    unit: 'ms',
    description: 'Per sentence: time spent in each stage, and end of speech to the listener hearing the translation (stage=total)',
    advice: { explicitBucketBoundaries: [50, 100, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000] },
  });

  const guard = meters.getMeter('desk.interpreter').createCounter('interpreter.guard.decisions', {
    description: 'Sentences with critical details: voiced, voiced after a retry, or not voiced',
  });

  return {
    recordGuard(g: GuardOutcome) {
      guard.add(1, { direction: g.direction, outcome: g.voiced ? (g.retried ? 'voiced_after_retry' : 'voiced') : 'blocked' });
    },
    recordStages(t: StageTimes) {
      for (const [name, ms] of Object.entries(t)) {
        if (name !== 'direction' && typeof ms === 'number' && Number.isFinite(ms)) stage.record(ms, { stage: name, direction: t.direction });
      }
    },
    shutdown: async () => {
      await Promise.allSettled([traces.shutdown(), meters.shutdown()]);
    },
  };
}
