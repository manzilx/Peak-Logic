import "reflect-metadata";

// Initialise OpenTelemetry before anything else (no-ops if OTEL_ENABLED != true)
import { initTelemetry } from "./common/telemetry/otel";
initTelemetry();

// Run Prisma migrations on startup (production)
import { execSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const __dirname = dirname(fileURLToPath(import.meta.url));
const schemaPath = resolve(__dirname, "../../../packages/db/prisma/schema.prisma");
try {
  console.log("Running Prisma migrations...");
  execSync(`npx prisma migrate deploy --schema=${schemaPath}`, { stdio: "inherit" });
  console.log("Prisma migrations complete.");
} catch {
  console.warn("Prisma migrate deploy failed or skipped");
}

import { NestFactory } from "@nestjs/core";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Logger } from "@nestjs/common";

import { AppModule } from "./app.module";
import { RequestLoggerInterceptor } from "./common/interceptors/request-logger.interceptor";
import { AllExceptionsFilter } from "./common/filters/all-exceptions.filter";

async function bootstrap() {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({ bodyLimit: 50 * 1024 * 1024 }), // 50MB for file uploads
    { logger: ["log", "error", "warn"] }
  );

  app.enableCors();

  // Global observability hooks
  app.useGlobalInterceptors(new RequestLoggerInterceptor());
  app.useGlobalFilters(new AllExceptionsFilter());

  const port = Number(process.env.API_PORT ?? process.env.PORT ?? 4000);
  await app.listen(port, "0.0.0.0");

  new Logger("Bootstrap").log(`API server listening on :${port}`);
}

void bootstrap();
