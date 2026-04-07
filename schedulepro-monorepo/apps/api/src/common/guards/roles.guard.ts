import { ForbiddenException, Injectable } from "@nestjs/common";
import type { CanActivate, ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";

import type { Session } from "@schedulepro/contracts";

import { ROLES_KEY } from "../decorators/roles.decorator";
import { IS_PUBLIC_KEY } from "../decorators/public.decorator";

/**
 * Role hierarchy: owner > admin > editor > viewer
 * A user with a higher role automatically satisfies lower role requirements.
 */
const ROLE_HIERARCHY: Record<Session["role"], number> = {
  viewer: 0,
  editor: 1,
  admin: 2,
  owner: 3
};

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    // Skip if public
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass()
    ]);
    if (isPublic) return true;

    // Get required roles from decorator
    const requiredRoles = this.reflector.getAllAndOverride<
      Session["role"][] | undefined
    >(ROLES_KEY, [context.getHandler(), context.getClass()]);

    // If no @Roles() decorator, allow all authenticated users
    if (!requiredRoles || requiredRoles.length === 0) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const session = request.session as Session | undefined;

    if (!session) {
      throw new ForbiddenException("No session found — AuthGuard must run first");
    }

    const userLevel = ROLE_HIERARCHY[session.role] ?? -1;
    const minRequired = Math.min(
      ...requiredRoles.map((r) => ROLE_HIERARCHY[r] ?? 999)
    );

    if (userLevel < minRequired) {
      throw new ForbiddenException(
        `Role '${session.role}' does not have sufficient permissions. ` +
          `Required: ${requiredRoles.join(" or ")}`
      );
    }

    return true;
  }
}
