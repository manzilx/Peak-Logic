import { Module } from "@nestjs/common";

import { DelayEventsController } from "./delay-events.controller";
import { DelayEventsService } from "./delay-events.service";

@Module({
  controllers: [DelayEventsController],
  providers: [DelayEventsService]
})
export class DelayEventsModule {}
