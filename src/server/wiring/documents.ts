/** SLICE-240-4: document evidence upload wiring. */
import type { Hono } from "hono";

import { getConfig } from "../../config/env";
import { getCache } from "../lib/cache";
import { getDatabase } from "../lib/database";
import { BASE_URL } from "../lib/page-meta";
import { CacheRateLimitStore } from "../middleware/rate-limit-redis-store";
import { createDocumentRoutes } from "../routes/documents/documents-api";

export function wireDocuments(app: Hono): void {
  const database = getDatabase();
  app.route(
    "/",
    createDocumentRoutes({
      artifacts: database.artifacts,
      artifactBaseUrl: `${BASE_URL.replace(/\/$/, "")}/api/v1/artifacts`,
      rateLimitStore: getConfig().cache?.enabled
        ? new CacheRateLimitStore(getCache())
        : undefined,
    }),
  );
}
