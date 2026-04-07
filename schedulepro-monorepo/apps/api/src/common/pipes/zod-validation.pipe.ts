import { BadRequestException } from "@nestjs/common";
import type { PipeTransform, ArgumentMetadata } from "@nestjs/common";
import type { ZodSchema, ZodError } from "zod";

/**
 * NestJS pipe that validates input against a Zod schema.
 *
 * Usage:
 *   @Body(new ZodValidationPipe(CreateActivitySchema)) body: CreateActivity
 */
export class ZodValidationPipe implements PipeTransform {
  constructor(private readonly schema: ZodSchema) {}

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  transform(value: unknown, _metadata: ArgumentMetadata) {
    const result = this.schema.safeParse(value);
    if (!result.success) {
      const formatted = this.formatErrors(result.error);
      throw new BadRequestException({
        message: "Validation failed",
        errors: formatted
      });
    }
    return result.data;
  }

  private formatErrors(error: ZodError): Array<{ field: string; message: string }> {
    return error.issues.map((issue) => ({
      field: issue.path.join("."),
      message: issue.message
    }));
  }
}
