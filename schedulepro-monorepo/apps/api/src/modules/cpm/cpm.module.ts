import { Module } from "@nestjs/common";

import { CpmController } from "./cpm.controller";
import { CpmService } from "./cpm.service";

@Module({
  controllers: [CpmController],
  providers: [CpmService],
  exports: [CpmService],
})
export class CpmModule {}
