import { x402ResourceServer } from "@x402/hono";
import { type AfterSettleHook, type FacilitatorClient, type RoutesConfig, type SettleFailureContext, type VerifyFailureContext } from "@x402/core/server";
import type { MiddlewareHandler } from "hono";
import { type HederaX402Config, type NormalizedHederaX402Config } from "./config.js";
export type HederaX402LifecycleHooks = {
    onPaymentSettled?: AfterSettleHook;
    onPaymentFailed?: (context: SettleFailureContext | VerifyFailureContext) => Promise<void> | void;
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
export declare function createHederaX402(configInput: HederaX402Config, options?: CreateHederaX402Options): Promise<HederaX402>;
export declare function hederaPaymentMiddleware(routes: RoutesConfig, config: HederaX402Config, options?: CreateHederaX402Options): Promise<MiddlewareHandler>;
