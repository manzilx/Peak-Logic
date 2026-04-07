import {
  ForbiddenException,
  Injectable,
  Logger
} from "@nestjs/common";
import type { CanActivate, ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";

import type { Session } from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";

import { IS_PUBLIC_KEY } from "../decorators/public.decorator";

/**
 * Guard that ensures the requested project belongs to the user's organization.
 *
 * Reads `projectId` from:
 *   1. Route params (:projectId)
 *   2. Query params (?projectId=...)
 *   3. Request body ({ projectId: ... })
 *
 * If no projectId is present, the guard passes (non-project routes).
 * If the project doesn't belong to the session's org, returns 403.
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
    if (!projectId) return true; // No project context — skip

    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { organizationId: true }
    });

    if (!project) {
      // Let the controller handle 404
      return true;
    }

    if (project.organizationId !== session.organizationId) {
      this.logger.warn(
        `Org scope violation: user ${session.userId} (org ${session.organizationId}) ` +
          `tried to access project ${projectId} (org ${project.organizationId})`
      );
      throw new ForbiddenException(
        "You do not have access to this project"
      );
    }

    return true;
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
