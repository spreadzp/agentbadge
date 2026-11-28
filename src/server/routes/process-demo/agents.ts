/**
 * EPIC-260 / SLICE-260-1 — process-demo agent routes:
 *   POST /admin/process-demo/agents            register demo profile
 *   GET  /admin/process-demo/agents            list demo agents
 *   GET  /admin/process-demo/agents/:agentId   one demo agent
 */
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";

import { principalId } from "../../middleware/operatorAuth";
import { errorResponse } from "../../lib/error-response";
import { readBody, rejectOperatorField } from "../finops/helpers";
import { jsonBody } from "../commerce/schemas";
import { agentIdentitySchema } from "../../lib/process-demo/contracts";
import { registerDemoAgent } from "../../lib/process-demo/service";
import { BASE, rowSchema, TAG, type RouteCtx } from "./ctx";

export function registerAgentRoutes(r: Hono, ctx: RouteCtx): void {
  r.post(
    `${BASE}/agents`,
    describeRoute({
      ...TAG,
      summary: "Register a process-demo agent profile",
      description:
        "Binds a demo participant (provider/runtime/githubIdentity/" +
        "payoutWallet) to an ACTIVE platform AgentRegistration " +
        "(eip155 agentId) — integrity check only, never a claim " +
        "(D-260-9). Duplicate agentId → 409.",
      requestBody: jsonBody(agentIdentitySchema),
      responses: {
        200: {
          description: "Demo agent created",
          content: { "application/json": { schema: rowSchema() } },
        },
        400: { description: "Bad body / operator field sent" },
        401: { description: "Unauthorized" },
        403: { description: "Agent not registered+active on platform" },
        409: { description: "Duplicate demo profile" },
      },
    }),
    async (c) => {
      const actor = principalId(c);
      if (actor instanceof Response) return actor;
      const raw = await readBody(c);
      const opf = rejectOperatorField(raw);
      if (opf) return ctx.badBody(c, "self-declared operator field rejected");
      const b = agentIdentitySchema.safeParse(raw);
      if (!b.success) {
        return ctx.badBody(
          c,
          `invalid agent: ${b.error.issues[0]?.message ?? "schema mismatch"}`,
        );
      }
      try {
        const agent = await registerDemoAgent(
          b.data,
          ctx.domain(),
          actor,
        );
        return c.json({ ok: true, agent });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );

  r.get(
    `${BASE}/agents`,
    describeRoute({
      ...TAG,
      summary: "List process-demo agents",
      responses: {
        200: {
          description: "Demo agents",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
      },
    }),
    async (c) => {
      const agents = await ctx.getDb().processDemo.agents.list({
        status: c.req.query("status") ?? undefined,
        provider: c.req.query("provider") ?? undefined,
      });
      return c.json({ ok: true, agents });
    },
  );

  r.get(
    `${BASE}/agents/:agentId`,
    describeRoute({
      ...TAG,
      summary: "One process-demo agent by eip155 agentId",
      responses: {
        200: {
          description: "Demo agent",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
        404: { description: "No demo profile" },
      },
    }),
    async (c) => {
      const agent = await ctx.getDb().processDemo.agents.getByAgentId(
        c.req.param("agentId"),
      );
      if (!agent) {
        return errorResponse(
          c,
          404,
          "RESOURCE_NOT_FOUND",
          "agent not found",
        );
      }
      return c.json({ ok: true, agent });
    },
  );
}
