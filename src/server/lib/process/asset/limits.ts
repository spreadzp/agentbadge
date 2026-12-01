/**
 * Shared asset lineage traversal bound (D-239-Q4). One constant is used by
 * cycle checks and query traversal so read/write protection cannot diverge.
 */
export const ASSET_LINEAGE_DEPTH_LIMIT = 64;
