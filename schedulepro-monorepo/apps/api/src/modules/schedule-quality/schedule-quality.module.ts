import { Module } from "@nestjs/common";

import { ScheduleQualityController } from "./schedule-quality.controller";
import { ScheduleQualityService } from "./schedule-quality.service";

@Module({
  controllers: [ScheduleQualityController],
  providers: [ScheduleQualityService],
  exports: [ScheduleQualityService],
})
export class ScheduleQualityModule {}
