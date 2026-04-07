import { createParamDecorator } from "@nestjs/common";
import type { ExecutionContext } from "@nestjs/common";
import type { Session } from "@schedulepro/contracts";

/**
 * Extracts the current session from the request.
 *
 * The session is attached by the AuthGuard. If AuthGuard is not applied
 * on the route, this will return undefined.
 *
 * Usage:
 *   @Get() handler(@CurrentSession() session: Session) { ... }
 */
export const CurrentSession = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): Session | undefined => {
    const request = ctx.switchToHttp().getRequest();
    return request.session as Session | undefined;
  }
);
