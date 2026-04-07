import {
  Injectable,
  UnauthorizedException
} from "@nestjs/common";
import type { CanActivate, ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";

import { SessionSchema } from "@schedulepro/contracts";

import { IS_PUBLIC_KEY } from "../decorators/public.decorator";

/**
 * Global authentication guard.
 *
 * In development mode (AUTH_MODE=dev or unset), it reads session info
 * from request headers:
 *   X-User-Id: <userId>
 *   X-Org-Id: <organizationId>
 *   X-Role: owner | admin | editor | viewer
 *
 * In production, replace the `extractSession` logic with JWT verification
 * (e.g., using @nestjs/passport + passport-jwt).
 *
 * Routes decorated with @Public() bypass this guard entirely.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    // Check if route is marked public
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass()
    ]);

    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const session = this.extractSession(request);

    if (!session) {
      throw new UnauthorizedException(
        "Missing or invalid authentication headers. " +
          "Provide X-User-Id, X-Org-Id, and X-Role headers."
      );
    }

    // Attach session to request for downstream use
    request.session = session;
    return true;
  }

  private extractSession(request: {
    headers: Record<string, string | string[] | undefined>;
  }) {
    const userId = this.getHeader(request, "x-user-id");
    const organizationId = this.getHeader(request, "x-org-id");
    const role = this.getHeader(request, "x-role");

    if (!userId || !organizationId || !role) {
      return null;
    }

    const result = SessionSchema.safeParse({ userId, organizationId, role });
    return result.success ? result.data : null;
  }

  private getHeader(
    request: { headers: Record<string, string | string[] | undefined> },
    name: string
  ): string | undefined {
    const value = request.headers[name];
    return Array.isArray(value) ? value[0] : value;
  }
}
