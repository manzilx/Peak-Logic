import "reflect-metadata";

import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";

import { validateEnv } from "./common/config/env";
import { WorkerModule } from "./worker.module";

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

  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: ["log", "error", "warn"]
  });

  app.enableShutdownHooks();

  logger.log("Worker booted");
}

bootstrap().catch((err) => {
  logger.error(
    `Worker failed to boot: ${err instanceof Error ? err.message : String(err)}`,
    err instanceof Error ? err.stack : undefined
  );
  process.exit(1);
});
