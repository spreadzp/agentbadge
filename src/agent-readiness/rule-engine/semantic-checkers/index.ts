// EPIC-140 (SLICE-140-17): barrel — re-exports helpers, extractors, checkers, SEMANTIC_CHECKERS.
// Preserves the original './semantic-checkers' public API (import path unchanged).

// Shared helpers + types
export * from "./helpers";
// Pricing/rate-limit extractors
export * from "./pricing-extractors";

export { checkerOpenapiOperationDescriptions } from "./openapi-operation-descriptions";
export { checkerOpenapiParameterSemantics } from "./openapi-parameter-semantics";
export { checkerOpenapiExamples } from "./openapi-examples";
export { checkerOpenapiErrorSchemas } from "./openapi-error-schemas";
export { checkerPricingDiscoverability } from "./pricing-discoverability";
export { checkerRateLimitsMachineReadable } from "./rate-limits-machine-readable";
export { checkerPricingLimitsConsistency } from "./pricing-limits-consistency";
export { checkerAuthenticationClarity } from "./authentication-clarity";
export { checkerRetrySemanticsDeclared } from "./retry-semantics-declared";
export { checkerVersioningDeclared } from "./versioning-declared";
export { checkerSandboxDeclared } from "./sandbox-declared";
export { checkerAgentPolicyMachineReadable } from "./agent-policy-machine-readable";
export { checkerCapabilityListDeclared } from "./capability-list-declared";
export { checkerBusinessConstraintsDocumented } from "./business-constraints-documented";
export { checkerSupportPathDeclared } from "./support-path-declared";
export { checkerAiAgentDiscoveryMeta } from "./ai-agent-discovery-meta";
export { checkerHeartbeatMd } from "./heartbeat-md";
export { checkerSkillJsonLd } from "./skill-json-ld";
export { checkerErrorCatalog } from "./error-catalog";
export { checkerAgentFeeds } from "./agent-feeds";
export { checkerNextCallPattern } from "./next-call-pattern";
export { checkerX402PaytoProof } from "./x402-payto-proof";
export { checkerMppRecipientProof } from "./mpp-recipient-proof";
export { checkerOfferReceiptDeclared } from "./offer-receipt-declared";
export {
  checkerX402Live402,
  checkerX402ChallengeDecodable,
  checkerX402PaymentHeader,
} from "./x402-live-challenge";
export {
  checkerX402FieldPayto,
  checkerX402FieldAmount,
  checkerX402FieldFacilitator,
  checkerX402BazaarDiscoverable,
  checkerX402BazaarService,
} from "./x402-payment-fields";
// SLICE-259-40: credential_security / aauth / auth_probe / ai_sitemap rules
export {
  checkerCredentialOauth2Preferred,
  checkerCredentialHeaderTransport,
  checkerCredentialNoStaticKeys,
  checkerCredentialScopesDefined,
  checkerCredentialRevocation,
  checkerCredentialIntrospection,
  checkerCredentialPrivateKeyJwt,
  checkerCredentialTokenExchange,
  checkerCredentialDpop,
  checkerCredentialMtls,
  checkerAauthAgentGrant,
  checkerAauthScopeDescriptions,
  checkerAuthProbeTokenExpires,
  checkerOauthRefreshGrant,
  checkerAiSitemapCoverage,
  checkerOpenapiStandardValid,
} from "./credential-security";
// EPIC-146: GEO citability checkers (ported from core package)
export {
  checkerAnswerFirst,
  checkerEvidenceDensity,
  checkerEntityClarity,
  checkerServerRendered,
  checkerAntiCitation,
} from "./geo-citability";

import type { SemanticChecker } from "./helpers";
import { checkerOpenapiOperationDescriptions } from "./openapi-operation-descriptions";
import { checkerOpenapiParameterSemantics } from "./openapi-parameter-semantics";
import { checkerOpenapiExamples } from "./openapi-examples";
import { checkerOpenapiErrorSchemas } from "./openapi-error-schemas";
import { checkerPricingDiscoverability } from "./pricing-discoverability";
import { checkerRateLimitsMachineReadable } from "./rate-limits-machine-readable";
import { checkerPricingLimitsConsistency } from "./pricing-limits-consistency";
import { checkerAuthenticationClarity } from "./authentication-clarity";
import { checkerRetrySemanticsDeclared } from "./retry-semantics-declared";
import { checkerVersioningDeclared } from "./versioning-declared";
import { checkerSandboxDeclared } from "./sandbox-declared";
import { checkerAgentPolicyMachineReadable } from "./agent-policy-machine-readable";
import { checkerCapabilityListDeclared } from "./capability-list-declared";
import { checkerBusinessConstraintsDocumented } from "./business-constraints-documented";
import { checkerSupportPathDeclared } from "./support-path-declared";
import { checkerAiAgentDiscoveryMeta } from "./ai-agent-discovery-meta";
import { checkerHeartbeatMd } from "./heartbeat-md";
import { checkerSkillJsonLd } from "./skill-json-ld";
import { checkerErrorCatalog } from "./error-catalog";
import { checkerAgentFeeds } from "./agent-feeds";
import { checkerNextCallPattern } from "./next-call-pattern";
import { checkerX402PaytoProof } from "./x402-payto-proof";
import { checkerMppRecipientProof } from "./mpp-recipient-proof";
import { checkerOfferReceiptDeclared } from "./offer-receipt-declared";
import {
  checkerX402Live402,
  checkerX402ChallengeDecodable,
  checkerX402PaymentHeader,
} from "./x402-live-challenge";
import {
  checkerX402FieldPayto,
  checkerX402FieldAmount,
  checkerX402FieldFacilitator,
  checkerX402BazaarDiscoverable,
  checkerX402BazaarService,
} from "./x402-payment-fields";
import {
  checkerCredentialOauth2Preferred,
  checkerCredentialHeaderTransport,
  checkerCredentialNoStaticKeys,
  checkerCredentialScopesDefined,
  checkerCredentialRevocation,
  checkerCredentialIntrospection,
  checkerCredentialPrivateKeyJwt,
  checkerCredentialTokenExchange,
  checkerCredentialDpop,
  checkerCredentialMtls,
  checkerAauthAgentGrant,
  checkerAauthScopeDescriptions,
  checkerAuthProbeTokenExpires,
  checkerOauthRefreshGrant,
  checkerAiSitemapCoverage,
  checkerOpenapiStandardValid,
} from "./credential-security";
import {
  checkerAnswerFirst,
  checkerEvidenceDensity,
  checkerEntityClarity,
  checkerServerRendered,
  checkerAntiCitation,
} from "./geo-citability";

export const SEMANTIC_CHECKERS: Record<string, SemanticChecker> = {
  openapi_operation_descriptions: checkerOpenapiOperationDescriptions,
  openapi_parameter_semantics: checkerOpenapiParameterSemantics,
  openapi_examples: checkerOpenapiExamples,
  openapi_error_schemas: checkerOpenapiErrorSchemas,
  pricing_discoverability: checkerPricingDiscoverability,
  rate_limits_machine_readable: checkerRateLimitsMachineReadable,
  pricing_limits_consistency: checkerPricingLimitsConsistency,
  authentication_clarity: checkerAuthenticationClarity,
  retry_semantics_declared: checkerRetrySemanticsDeclared,
  versioning_declared: checkerVersioningDeclared,
  sandbox_declared: checkerSandboxDeclared,
  agent_policy_machine_readable: checkerAgentPolicyMachineReadable,
  capability_list_declared: checkerCapabilityListDeclared,
  business_constraints_documented: checkerBusinessConstraintsDocumented,
  support_path_declared: checkerSupportPathDeclared,
  ai_agent_discovery_meta: checkerAiAgentDiscoveryMeta,
  heartbeat_md: checkerHeartbeatMd,
  skill_json_ld: checkerSkillJsonLd,
  error_catalog: checkerErrorCatalog,
  agent_feeds: checkerAgentFeeds,
  next_call_pattern: checkerNextCallPattern,
  x402_payto_proof: checkerX402PaytoProof,
  mpp_recipient_proof: checkerMppRecipientProof,
  offer_receipt_declared: checkerOfferReceiptDeclared,
  x402_live_402: checkerX402Live402,
  x402_challenge_decodable: checkerX402ChallengeDecodable,
  x402_payment_header: checkerX402PaymentHeader,
  x402_field_payto: checkerX402FieldPayto,
  x402_field_amount: checkerX402FieldAmount,
  x402_field_facilitator: checkerX402FieldFacilitator,
  x402_bazaar_discoverable: checkerX402BazaarDiscoverable,
  x402_bazaar_service: checkerX402BazaarService,
  // SLICE-259-40: bot_auth + sitemap families — replaces dead cross_evidence
  credential_oauth2_preferred: checkerCredentialOauth2Preferred,
  credential_header_transport: checkerCredentialHeaderTransport,
  credential_no_static_keys: checkerCredentialNoStaticKeys,
  credential_scopes_defined: checkerCredentialScopesDefined,
  credential_revocation: checkerCredentialRevocation,
  credential_introspection: checkerCredentialIntrospection,
  credential_private_key_jwt: checkerCredentialPrivateKeyJwt,
  credential_token_exchange: checkerCredentialTokenExchange,
  credential_dpop: checkerCredentialDpop,
  credential_mtls: checkerCredentialMtls,
  aauth_agent_grant: checkerAauthAgentGrant,
  aauth_scope_descriptions: checkerAauthScopeDescriptions,
  auth_probe_token_expires: checkerAuthProbeTokenExpires,
  oauth_refresh_grant: checkerOauthRefreshGrant,
  ai_sitemap_coverage: checkerAiSitemapCoverage,
  openapi_standard_valid: checkerOpenapiStandardValid,
  answer_first: checkerAnswerFirst,
  evidence_density: checkerEvidenceDensity,
  entity_clarity: checkerEntityClarity,
  server_rendered: checkerServerRendered,
  anti_citation: checkerAntiCitation,
};
