export function projectHealthLabel(criticalCount: number, delayedCount: number): string {
  if (delayedCount > 0) {
    return "at-risk";
  }

  if (criticalCount > 10) {
    return "watch";
  }

  return "healthy";
}
