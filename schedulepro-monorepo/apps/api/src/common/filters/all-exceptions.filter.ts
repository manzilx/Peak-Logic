import { Catch, HttpException, HttpStatus, Logger } from "@nestjs/common";
import type { ArgumentsHost, ExceptionFilter } from "@nestjs/common";

/**
 * Shape of a Zod validation error, duck-typed.
 *
 * We deliberately avoid `instanceof ZodError` / importing `zod` here: zod is a
 * dependency of @schedulepro/contracts, not of this app, and an `instanceof`
 * check also breaks if two copies of zod are ever resolved.
 */
interface ZodLikeError {
  name: string;
  issues: Array<{ message?: string; path?: Array<string | number> }>;
}

function isZodError(error: unknown): error is ZodLikeError {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "ZodError" &&
    Array.isArray((error as { issues?: unknown }).issues)
  );
}

/** "fileContent: File exceeds the 20 MB import limit" */
function formatZodIssues(error: ZodLikeError): string {
  const parts = error.issues.map((issue) => {
    const path = (issue.path ?? []).join(".");
    const message = issue.message ?? "Invalid value";
    return path ? `${path}: ${message}` : message;
  });
  return parts.length > 0 ? parts.join("; ") : "Validation failed";
}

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

    // Zod validation failures are client errors. Nest has no built-in mapping
    // for them, so without this every `Schema.parse()` failure surfaces as a
    // 500 whose message is a raw JSON issue array.
    const zodError = isZodError(exception) ? exception : null;

    const status = zodError
      ? HttpStatus.BAD_REQUEST
      : exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    const message = zodError
      ? formatZodIssues(zodError)
      : exception instanceof HttpException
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
