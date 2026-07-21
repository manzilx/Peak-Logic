import {
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  RequestMethod
} from "@nestjs/common";
import type { CanActivate, ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";

import type { Session } from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";

import { IS_PUBLIC_KEY } from "../decorators/public.decorator";
import { ORG_SCOPE_RULES, buildRouteKey, unscopedParams } from "./org-scope.registry";

/**
 * Guard that ensures the requested resource belongs to the user's organization.
 *
 * Runs two independent checks, both of which must pass:
 *
 *   1. Reads `projectId` from route params (:projectId), query params
 *      (?projectId=...), or request body ({ projectId: ... }). If present
 *      and it belongs to a different org, returns 403. If absent (or the
 *      project doesn't exist), this check is skipped.
 *   2. Looks up the route in the `org-scope.registry` (keyed by method +
 *      path) and, if a rule matches, resolves the resource named by its
 *      path param (e.g. :id) to its owning organizationId. Cross-org
 *      access returns 403; an unknown id passes through so the controller
 *      can raise its own 404. Routes with an unscoped path param but no
 *      registry entry fail closed (500) rather than silently allowing access.
 *
 * This guard must run AFTER AuthGuard so that request.session is available.
 */
@Injectable()
export class OrgScopeGuard implements CanActivate {
  private readonly logger = new Logger(OrgScopeGuard.name);

  constructor(private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass()
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest();
    const session = request.session as Session | undefined;

    // If no session, AuthGuard will handle the error
    if (!session) return true;

    const projectId = this.extractProjectId(request);
    if (projectId) {
      const project = await prisma.project.findUnique({
        where: { id: projectId },
        select: { organizationId: true }
      });

      if (project && project.organizationId !== session.organizationId) {
        this.logger.warn(
          `Org scope violation: user ${session.userId} (org ${session.organizationId}) ` +
            `tried to access project ${projectId} (org ${project.organizationId})`
        );
        throw new ForbiddenException(
          "You do not have access to this project"
        );
      }
      // If the project doesn't exist, let the controller handle 404.
    }
    // No projectId in params/query/body — fall through to the resource-id
    // check below rather than skipping the guard entirely (see registry).

    const routeKey = this.routeKey(context);
    const rule = routeKey ? ORG_SCOPE_RULES[routeKey] : undefined;
    if (rule) {
      const resourceId = request.params?.[rule.param];
      if (resourceId) {
        const organizationId = await rule.resolve(prisma, resourceId);
        if (organizationId !== null && organizationId !== session.organizationId) {
          this.logger.warn(
            `Org scope violation: user ${session.userId} (org ${session.organizationId}) ` +
              `tried ${routeKey} on ${resourceId} (org ${organizationId})`
          );
          throw new ForbiddenException("You do not have access to this resource");
        }
      }
    } else if (routeKey && unscopedParams(routeKey).length > 0) {
      this.logger.error(`Org-scope registry has no rule for ${routeKey} — failing closed`);
      throw new InternalServerErrorException("Route is not registered for organization scoping");
    }
    return true;
  }

  private routeKey(context: ExecutionContext): string | undefined {
    const methodEnum = Reflect.getMetadata("method", context.getHandler()) as
      | number
      | undefined;
    if (methodEnum === undefined) return undefined;
    const controllerPath =
      (Reflect.getMetadata("path", context.getClass()) as string | undefined) ?? "";
    const methodPath =
      (Reflect.getMetadata("path", context.getHandler()) as string | undefined) ?? "";
    return buildRouteKey(RequestMethod[methodEnum], controllerPath, methodPath);
  }

  private extractProjectId(request: {
    params?: Record<string, string>;
    query?: Record<string, string>;
    body?: Record<string, unknown>;
  }): string | undefined {
    return (
      request.params?.projectId ??
      request.query?.projectId ??
      (typeof request.body?.projectId === "string"
        ? request.body.projectId
        : undefined)
    );
  }
}
