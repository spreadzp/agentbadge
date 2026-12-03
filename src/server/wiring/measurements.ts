/**
 * SLICE-240-1: measurement ingest wiring.
 *
 * Always mounts the public surface; the version-controlled device registry
 * is empty until real device keys are provisioned by reviewed commit, so
 * production fail-closes with DEVICE_NOT_REGISTERED rather than trusting
 * env/operator input. Persistence follows the standard database singleton:
 * PostgreSQL when enabled, the always-non-null memory fallback otherwise.
 */
import type { Hono } from "hono";

import { DEVICE_REGISTRY } from "../../config/device-trust";
import { getConfig } from "../../config/env";
import { getCache } from "../lib/cache";
import { getDatabase } from "../lib/database";
import { CacheRateLimitStore } from "../middleware/rate-limit-redis-store";
import { createMeasurementRoutes } from "../routes/measurements/measurements-api";

export function wireMeasurements(app: Hono): void {
  const database = getDatabase();
  app.route(
    "/",
    createMeasurementRoutes({
      artifacts: database.artifacts,
      rateLimitStore: getConfig().cache?.enabled
        ? new CacheRateLimitStore(getCache())
        : undefined,
      ingest: {
        artifacts: database.artifacts,
        measurementIngests: database.measurementIngests,
        assets: database.assets,
        registry: DEVICE_REGISTRY,
      },
    }),
  );
}
