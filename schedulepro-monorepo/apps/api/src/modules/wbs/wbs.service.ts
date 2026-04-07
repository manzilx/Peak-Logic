import { Injectable, NotFoundException } from "@nestjs/common";

import {
  type CreateWbsNode,
  CreateWbsNodeSchema,
  type UpdateWbsNode,
  WbsNodeSchema
} from "@schedulepro/contracts";
import { prisma } from "@schedulepro/db";

@Injectable()
export class WbsService {
  async getTree(projectId: string) {
    const nodes = await prisma.wBSNode.findMany({
      where: { projectId },
      orderBy: { sortOrder: "asc" },
      include: { _count: { select: { activities: true } } }
    });

    interface TreeNode {
      id: string;
      projectId: string;
      parentId: string | null;
      code: string;
      name: string;
      sortOrder: number;
      activityCount: number;
      children: TreeNode[];
    }

    const nodeMap = new Map<string, TreeNode>();

    for (const node of nodes) {
      nodeMap.set(node.id, {
        id: node.id,
        projectId: node.projectId,
        parentId: node.parentId,
        code: node.code,
        name: node.name,
        sortOrder: node.sortOrder,
        activityCount: node._count.activities,
        children: []
      });
    }

    const roots: TreeNode[] = [];

    for (const node of nodes) {
      const mapped = nodeMap.get(node.id)!;
      if (node.parentId && nodeMap.has(node.parentId)) {
        nodeMap.get(node.parentId)!.children.push(mapped);
      } else {
        roots.push(mapped);
      }
    }

    return roots;
  }

  async listNodes(projectId: string) {
    const nodes = await prisma.wBSNode.findMany({
      where: { projectId },
      orderBy: { sortOrder: "asc" },
      include: { _count: { select: { activities: true } } }
    });

    return WbsNodeSchema.array().parse(
      nodes.map((n) => ({
        id: n.id,
        projectId: n.projectId,
        parentId: n.parentId,
        code: n.code,
        name: n.name,
        sortOrder: n.sortOrder,
        activityCount: n._count.activities
      }))
    );
  }

  async createNode(body: CreateWbsNode) {
    const input = CreateWbsNodeSchema.parse(body);

    const node = await prisma.wBSNode.create({
      data: {
        projectId: input.projectId,
        parentId: input.parentId,
        code: input.code,
        name: input.name,
        sortOrder: input.sortOrder
      }
    });

    return WbsNodeSchema.parse({
      ...node,
      activityCount: 0
    });
  }

  async updateNode(id: string, body: UpdateWbsNode) {
    const existing = await prisma.wBSNode.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`WBS node ${id} not found`);

    const node = await prisma.wBSNode.update({
      where: { id },
      data: body
    });

    return WbsNodeSchema.parse({ ...node });
  }

  async deleteNode(id: string) {
    const existing = await prisma.wBSNode.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`WBS node ${id} not found`);
    await prisma.wBSNode.delete({ where: { id } });
  }
}
