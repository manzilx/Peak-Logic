// Module augmentation for tldraw custom shapes.
// Extends TLGlobalShapePropsMap so tldraw's TLShape union includes our custom
// shape types ("activity", "wbs-group", "dependency-arrow"), letting us type
// ShapeUtil<ActivityShape> without falling back to `any`.

import "@tldraw/tlschema";
import type { ActivityShapeProps } from "./activity-shape-util";
import type { WbsGroupShapeProps } from "./wbs-group-shape-util";
import type { DependencyArrowShapeProps } from "./dependency-arrow-util";

declare module "@tldraw/tlschema" {
  interface TLGlobalShapePropsMap {
    activity: ActivityShapeProps;
    "wbs-group": WbsGroupShapeProps;
    "dependency-arrow": DependencyArrowShapeProps;
  }
}
