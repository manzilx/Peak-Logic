import { Injectable, Logger } from "@nestjs/common";
import type {
  NestInterceptor,
  ExecutionContext,
  CallHandler
} from "@nestjs/common";
import type { Observable } from "rxjs";
import { tap } from "rxjs/operators";

/**
 * Logs every HTTP request with method, path, status, and duration.
 * In production, replace Logger with structured JSON (e.g., pino).
 */
@Injectable()
export class RequestLoggerInterceptor implements NestInterceptor {
  private readonly logger = new Logger("HTTP");

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest();
    const method: string = req.method ?? "UNKNOWN";
    const url: string = req.url ?? req.raw?.url ?? "/";
    const start = Date.now();

    return next.handle().pipe(
      tap({
        next: () => {
          const res = context.switchToHttp().getResponse();
          const status: number = res.statusCode ?? 200;
          const ms = Date.now() - start;
          this.logger.log(`${method} ${url} ${status} ${ms}ms`);
        },
        error: (error: Error) => {
          const ms = Date.now() - start;
          this.logger.error(`${method} ${url} ERR ${ms}ms - ${error.message}`);
        }
      })
    );
  }
}
