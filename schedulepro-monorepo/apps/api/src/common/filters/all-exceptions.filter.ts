import { Catch, HttpException, HttpStatus, Logger } from "@nestjs/common";
import type { ArgumentsHost, ExceptionFilter } from "@nestjs/common";

/**
 * Global exception filter that normalises error responses
 * and logs the full error for observability.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger("ExceptionFilter");

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse();
    const req = ctx.getRequest();

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    const message =
      exception instanceof HttpException
        ? exception.message
        : exception instanceof Error
          ? exception.message
          : "Internal server error";

    const method: string = req.method ?? "UNKNOWN";
    const url: string = req.url ?? req.raw?.url ?? "/";

    if (status >= 500) {
      this.logger.error(
        `${method} ${url} ${status} - ${message}`,
        exception instanceof Error ? exception.stack : undefined
      );
    } else {
      this.logger.warn(`${method} ${url} ${status} - ${message}`);
    }

    const body = {
      statusCode: status,
      message,
      timestamp: new Date().toISOString(),
      path: url
    };

    res.status(status).send(body);
  }
}
