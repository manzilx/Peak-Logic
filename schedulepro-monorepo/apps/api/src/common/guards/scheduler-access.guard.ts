import { Injectable, type CanActivate, type ExecutionContext } from "@nestjs/common";
import { timingSafeEqual } from "node:crypto";

@Injectable()
export class SchedulerAccessGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (process.env.SCHEDULER_LOCAL_ACCESS === "true") return true;

    const request = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
    }>();
    const supplied = request.headers["x-scheduler-access"];
    if (typeof supplied !== "string") return false;
    const expected = Buffer.from(process.env.SCHEDULER_WEB_PROXY_TOKEN ?? "");
    const actual = Buffer.from(supplied);
    return expected.length >= 32 &&
      expected.length === actual.length &&
      timingSafeEqual(expected, actual);
  }
}
