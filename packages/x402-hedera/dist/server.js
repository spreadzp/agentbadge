import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactHederaScheme as ExactHederaServerScheme } from "@x402/hedera/exact/server";
import { normalizeHederaX402Config, } from "./config.js";
import { assertFacilitatorSupportsHedera, blocky402Facilitator } from "./facilitator.js";
export async function createHederaX402(configInput, options = {}) {
    const config = normalizeHederaX402Config(configInput);
    const facilitator = options.facilitatorClient ??
        blocky402Facilitator(config.facilitatorUrl, { timeoutMs: config.facilitatorTimeoutMs });
    if (options.validateSupported !== false) {
        await assertFacilitatorSupportsHedera(facilitator, config.network);
    }
    const resourceServer = new x402ResourceServer(facilitator).register(config.network, new ExactHederaServerScheme());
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
export async function hederaPaymentMiddleware(routes, config, options = {}) {
    const x402 = await createHederaX402(config, options);
    return x402.middleware(routes);
}
