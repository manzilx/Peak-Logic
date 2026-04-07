import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from "@nestjs/common";

import type { CreateBaseline, UpdateBaseline } from "@schedulepro/contracts";

import { BaselinesService } from "./baselines.service";

@Controller("baselines")
export class BaselinesController {
  constructor(private readonly baselinesService: BaselinesService) {}

  @Get()
  listBaselines(@Query("projectId") projectId: string) {
    return this.baselinesService.listBaselines(projectId);
  }

  @Post()
  createBaseline(@Body() body: CreateBaseline) {
    return this.baselinesService.createBaseline(body);
  }

  @Patch(":id")
  updateBaseline(@Param("id") id: string, @Body() body: UpdateBaseline) {
    return this.baselinesService.updateBaseline(id, body);
  }

  @Post(":id/set-active")
  setActiveBaseline(
    @Param("id") id: string,
    @Body("projectId") projectId: string
  ) {
    return this.baselinesService.setActiveBaseline(id, projectId);
  }

  @Delete(":id")
  deleteBaseline(@Param("id") id: string) {
    return this.baselinesService.deleteBaseline(id);
  }

  @Get(":id/compare")
  compareBaseline(@Param("id") id: string) {
    return this.baselinesService.compareBaseline(id);
  }

  @Get("compare")
  compareTwo(
    @Query("baselineA") baselineAId: string,
    @Query("baselineB") baselineBId: string
  ) {
    return this.baselinesService.compareTwo(baselineAId, baselineBId);
  }
}
