/**
 * OpenTelemetry bootstrap entrypoint.
 *
 * Import this BEFORE NestFactory.create() in main.ts to enable tracing.
 * The actual OTEL SDK packages are optional — this module detects whether
 * they are installed and no-ops gracefully when missing.
 *
 * Required packages (install when ready):
 *   @opentelemetry/sdk-node
 *   @opentelemetry/auto-instrumentations-node
 *   @opentelemetry/exporter-trace-otlp-http
 *   @opentelemetry/exporter-metrics-otlp-http
 *   @opentelemetry/resources
 *   @opentelemetry/semantic-conventions
 *
 * Environment variables:
 *   OTEL_ENABLED=true          – turn on instrumentation
 *   OTEL_EXPORTER_OTLP_ENDPOINT – collector endpoint (default: http://localhost:4318)
 *   OTEL_SERVICE_NAME           – service name (default: schedulepro-api)
 */

const OTEL_ENABLED = process.env.OTEL_ENABLED === "true";

export function initTelemetry(): void {
  if (!OTEL_ENABLED) {
    console.log("[otel] OpenTelemetry disabled (set OTEL_ENABLED=true to enable)");
    return;
  }

  try {
    // Dynamic import so the app doesn't crash if OTEL packages aren't installed
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { NodeSDK } = require("@opentelemetry/sdk-node");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getNodeAutoInstrumentations } = require("@opentelemetry/auto-instrumentations-node");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { OTLPTraceExporter } = require("@opentelemetry/exporter-trace-otlp-http");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { OTLPMetricExporter } = require("@opentelemetry/exporter-metrics-otlp-http");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { PeriodicExportingMetricReader } = require("@opentelemetry/sdk-metrics");

    const endpoint =
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://localhost:4318";
    const serviceName =
      process.env.OTEL_SERVICE_NAME ?? "schedulepro-api";

    const sdk = new NodeSDK({
      serviceName,
      traceExporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
      metricReader: new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: `${endpoint}/v1/metrics` }),
        exportIntervalMillis: 15_000
      }),
      instrumentations: [getNodeAutoInstrumentations()]
    });

    sdk.start();

    console.log(
      `[otel] OpenTelemetry started → ${endpoint} (service=${serviceName})`
    );

    process.on("SIGTERM", () => {
      sdk.shutdown().catch(console.error);
    });
  } catch (err) {
    console.warn(
      "[otel] Failed to initialise OpenTelemetry. Install @opentelemetry/sdk-node to enable.",
      err instanceof Error ? err.message : err
    );
  }
}
