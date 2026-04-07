export type DependencyType = "FS" | "SS" | "FF" | "SF";

export interface ActivityDependency {
  predecessorId: string;
  successorId: string;
  type: DependencyType;
  lagDays: number;
}
