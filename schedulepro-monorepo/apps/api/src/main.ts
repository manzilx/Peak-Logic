import "reflect-metadata";

// Initialise OpenTelemetry before anything else (no-ops if OTEL_ENABLED != true)
import { initTelemetry } from "./common/telemetry/otel";
initTelemetry();

import { NestFactory } from "@nestjs/core";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Logger } from "@nestjs/common";

import { validateEnv } from "./common/config/env";
import { AppModule } from "./app.module";
import { RequestLoggerInterceptor } from "./common/interceptors/request-logger.interceptor";
import { AllExceptionsFilter } from "./common/filters/all-exceptions.filter";

const logger = new Logger("Bootstrap");

process.on("unhandledRejection", (reason) => {
  logger.error(
    `Unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`,
    reason instanceof Error ? reason.stack : undefined
  );
});

process.on("uncaughtException", (err) => {
  logger.error(`Uncaught exception: ${err.message}`, err.stack);
  process.exit(1);
});

async function bootstrap() {
  validateEnv(undefined, logger);

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({ bodyLimit: 50 * 1024 * 1024 }), // 50MB for file uploads
    { logger: ["log", "error", "warn"] }
  );

  // Explicitly allow the verbs the SDK uses. Without this the
  // NestJS+Fastify default CORS can drop DELETE/PATCH preflight headers,
  // which the browser then rejects with "Method X is not allowed by
  // Access-Control-Allow-Methods".
  app.enableCors({
    origin: true,
    credentials: true,
    methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Requested-With",
      // Dev auth tuple consumed by AuthGuard — replaced by JWT in prod.
      "X-User-Id",
      "X-Org-Id",
      "X-Role",
    ],
  });

  // Global observability hooks
  app.useGlobalInterceptors(new RequestLoggerInterceptor());
  app.useGlobalFilters(new AllExceptionsFilter());

  app.enableShutdownHooks();

  const port = Number(process.env.API_PORT ?? process.env.PORT ?? 4000);
  await app.listen(port, "0.0.0.0");

  logger.log(`API server listening on :${port}`);
}

bootstrap().catch((err) => {
  logger.error(
    `API failed to boot: ${err instanceof Error ? err.message : String(err)}`,
    err instanceof Error ? err.stack : undefined
  );
  process.exit(1);
});
