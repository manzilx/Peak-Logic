import { SetMetadata } from "@nestjs/common";
import type { Session } from "@schedulepro/contracts";

export const ROLES_KEY = "roles";

/**
 * Decorator that specifies the minimum roles required for a route.
 *
 * Usage:
 *   @Roles("admin", "owner")
 *   @Get() handler() { ... }
 */
export const Roles = (...roles: Session["role"][]) =>
  SetMetadata(ROLES_KEY, roles);
