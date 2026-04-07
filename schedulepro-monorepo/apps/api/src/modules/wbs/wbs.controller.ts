import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query
} from "@nestjs/common";

import type { CreateWbsNode, UpdateWbsNode } from "@schedulepro/contracts";

import { WbsService } from "./wbs.service";

@Controller("wbs")
export class WbsController {
  constructor(private readonly wbsService: WbsService) {}

  @Get("tree")
  getTree(@Query("projectId") projectId: string) {
    return this.wbsService.getTree(projectId);
  }

  @Get()
  listNodes(@Query("projectId") projectId: string) {
    return this.wbsService.listNodes(projectId);
  }

  @Post()
  createNode(@Body() body: CreateWbsNode) {
    return this.wbsService.createNode(body);
  }

  @Patch(":id")
  updateNode(@Param("id") id: string, @Body() body: UpdateWbsNode) {
    return this.wbsService.updateNode(id, body);
  }

  @Delete(":id")
  deleteNode(@Param("id") id: string) {
    return this.wbsService.deleteNode(id);
  }
}
