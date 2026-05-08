import { Module } from "@nestjs/common";

import { ScheduleQualityModule } from "../schedule-quality/schedule-quality.module";

import { BuildFromTemplateController } from "./build-from-template.controller";
import { BuildFromTemplateService } from "./build-from-template.service";
import { BuildEngineClient } from "./scheduler-engine.client";

@Module({
  imports: [ScheduleQualityModule],
  controllers: [BuildFromTemplateController],
  providers: [BuildFromTemplateService, BuildEngineClient],
})
export class BuildFromTemplateModule {}
