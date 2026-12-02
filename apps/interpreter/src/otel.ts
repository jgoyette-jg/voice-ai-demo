import { telemetry } from '@livekit/agents';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { metrics } from '@opentelemetry/api';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { BatchSpanProcessor, NodeTracerProvider, type Span, type SpanProcessor } from '@opentelemetry/sdk-trace-node';
import type { StageTimes } from './cascade.ts';

type GuardOutcome = { direction: string; voiced: boolean; retried: boolean };

/** Attributes of the call this process is serving, stamped on every span started from then on. */
const callAttributes: Record<string, string> = {};
class CallAttributes implements SpanProcessor {
  onStart(span: Span): void {
    span.setAttributes(callAttributes);
  }
  onEnd(): void {}
  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

/** StageTimes fields that are not durations. */
const NOT_MS = new Set(['direction', 'requests', 'drafted']);

type Telemetry = { recordStages: (t: StageTimes) => void; recordGuard: (g: GuardOutcome) => void; shutdown: () => Promise<void> };
let current: Telemetry | undefined;

/**
 * Sets up traces and metrics once per process. Call it from the agent's `prewarm`: the SDK opens the
 * job's root span (`job_entrypoint`) before the entry function runs, and a provider set up later
 * leaves every agent span pointing at a parent that was never exported.
 */
export function initTelemetry(service: string): Telemetry {
  if (current) return current;
  current = setUp(service);
  return current;
}

/**
 * Traces and metrics to an OpenTelemetry Collector (docs/decisions.md, decision 4). Off unless
 * OTEL_EXPORTER_OTLP_ENDPOINT is set. Content is stripped from spans (`allowPii: false`): by default
 * the SDK exports the full prompt and the translation, which here would be health details.
 * `attributes` (the call's id and room) go on every span started after this call.
 */
export function startTelemetry(service: string, attributes: Record<string, string>): Telemetry {
  setCallAttributes(attributes);
  const t = initTelemetry(service);
  // Processes are reused for later calls: once this call's spans are flushed, stop labelling new spans
  // with its id. Work between calls (a greeting prerendered for a newly published pack) was being filed
  // under whichever call the process served last.
  return { ...t, shutdown: async () => { await t.shutdown(); setCallAttributes({}); } };
}

function setCallAttributes(attributes: Record<string, string>): void {
  for (const k of Object.keys(callAttributes)) delete callAttributes[k];
  Object.assign(callAttributes, attributes);
}

function setUp(service: string): Telemetry {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) return { recordStages: () => {}, recordGuard: () => {}, shutdown: async () => {} };

  // One process per call: each needs its own instance id, or Prometheus sees one series whose
  // cumulative counts jump between processes.
  const resource = resourceFromAttributes({ 'service.name': service, 'service.instance.id': `${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}` });
  const fanout = new telemetry.FanoutSpanProcessor();
  const traces = new NodeTracerProvider({
    resource,
    spanProcessors: [new CallAttributes(), new BatchSpanProcessor(new OTLPTraceExporter({ url: `${endpoint}/v1/traces` })), fanout],
  });
  traces.register();
  telemetry.setTracerProvider(traces, { registerSpanProcessor: (p) => fanout.add(p), allowPii: false });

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
        if (!NOT_MS.has(name) && typeof ms === 'number' && Number.isFinite(ms)) stage.record(ms, { stage: name, direction: t.direction });
      }
    },
    // Flush, never shut down: the SDK's own job_shutdown and job_entrypoint spans end after the job's
    // shutdown callbacks, and the SDK flushes this provider itself once they have.
    shutdown: async () => {
      await Promise.allSettled([traces.forceFlush(), meters.forceFlush()]);
    },
  };
}
