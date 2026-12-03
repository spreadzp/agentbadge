import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import {
  type AfterSettleHook,
  type FacilitatorClient,
  type RoutesConfig,
  type SettleFailureContext,
  type VerifyFailureContext,
} from "@x402/core/server";
import { ExactHederaScheme as ExactHederaServerScheme } from "@x402/hedera/exact/server";
import type { MiddlewareHandler } from "hono";
import {
  normalizeHederaX402Config,
  type HederaX402Config,
  type NormalizedHederaX402Config,
} from "./config.js";
import { assertFacilitatorSupportsHedera, blocky402Facilitator } from "./facilitator.js";

export type HederaX402LifecycleHooks = {
  onPaymentSettled?: AfterSettleHook;
  onPaymentFailed?: (
    context: SettleFailureContext | VerifyFailureContext,
  ) => Promise<void> | void;
};

export type CreateHederaX402Options = {
  hooks?: HederaX402LifecycleHooks;
  facilitatorClient?: FacilitatorClient;
  validateSupported?: boolean;
};

export type HederaX402 = {
  config: NormalizedHederaX402Config;
  facilitator: FacilitatorClient;
  resourceServer: x402ResourceServer;
  middleware: (routes: RoutesConfig) => MiddlewareHandler;
};

export async function createHederaX402(
  configInput: HederaX402Config,
  options: CreateHederaX402Options = {},
): Promise<HederaX402> {
  const config = normalizeHederaX402Config(configInput);
  const facilitator = options.facilitatorClient ??
    blocky402Facilitator(config.facilitatorUrl, { timeoutMs: config.facilitatorTimeoutMs });

  if (options.validateSupported !== false) {
    await assertFacilitatorSupportsHedera(facilitator, config.network);
  }

  const resourceServer = new x402ResourceServer(facilitator).register(
    config.network,
    new ExactHederaServerScheme(),
  );

  if (options.hooks?.onPaymentSettled) {
    resourceServer.onAfterSettle(options.hooks.onPaymentSettled);
  }
  if (options.hooks?.onPaymentFailed) {
    const onPaymentFailed = options.hooks.onPaymentFailed;
    resourceServer.onSettleFailure(async (context) => {
      await onPaymentFailed(context);
    });
    resourceServer.onVerifyFailure(async (context) => {
      await onPaymentFailed(context);
    });
  }

  return {
    config,
    facilitator,
    resourceServer,
    middleware: (routes) => paymentMiddleware(routes, resourceServer),
  };
}

export async function hederaPaymentMiddleware(
  routes: RoutesConfig,
  config: HederaX402Config,
  options: CreateHederaX402Options = {},
): Promise<MiddlewareHandler> {
  const x402 = await createHederaX402(config, options);
  return x402.middleware(routes);
}
