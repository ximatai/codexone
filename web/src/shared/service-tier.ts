export function isFastTier(tier: string | null | undefined): boolean {
  return tier === "priority" || tier === "fast";
}

export function serviceTierLabel(tier: string): string {
  return isFastTier(tier) ? "Fast" : tier;
}
