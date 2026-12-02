// EPIC-262: type surface of the registry service — extracted from
// service.ts to keep both files under the max-lines lint limit.
// Implementation: ./service.ts

import type {
  IntelCustomer,
  IntelDomain,
  IntelOwnershipProof,
  IntelSite,
  IntelSiteKey,
  IntelTenant,
  OwnershipKind,
  OwnershipMethod,
  SiteEnvironment,
} from "./types";

export interface SiteKeyAuthContext {
  site_id: string;
  site_key_id: string;
}

export interface OwnershipProofInput {
  method: OwnershipMethod;
  verifiedAt?: Date;
  reverifyAfter?: Date;
  domainId?: string;
}

export interface IntelRegistryService {
  createTenant(input: { slug: string; name: string }): Promise<IntelTenant>;
  createCustomer(
    tenantId: string,
    input: { name: string },
  ): Promise<IntelCustomer>;
  createSite(
    customerId: string,
    input: { environment?: SiteEnvironment; domains?: string[] },
  ): Promise<IntelSite>;
  addDomain(siteId: string, hostname: string): Promise<IntelDomain>;

  mintSiteKey(
    siteId: string,
    opts?: { expiresAt?: string | null },
  ): Promise<{ plaintext: string; record: IntelSiteKey }>;
  rotateSiteKey(
    keyId: string,
    opts?: { expiresAt?: string | null },
  ): Promise<{ plaintext: string; record: IntelSiteKey }>;
  revokeSiteKey(keyId: string, reason: string): Promise<IntelSiteKey>;
  authenticateSiteKey(plaintext: string): Promise<SiteKeyAuthContext | null>;

  recordOwnershipProof(
    siteId: string,
    kind: OwnershipKind,
    input: OwnershipProofInput,
  ): Promise<IntelOwnershipProof>;
  ownershipStatus(siteId: string): Promise<{
    installation_control: IntelOwnershipProof | null;
    domain_control: IntelOwnershipProof | null;
  }>;
  needsReverification(now: Date): Promise<IntelOwnershipProof[]>;

  /**
   * Site → tenant + primary-hostname resolution for operation gating
   * and scan targeting (SLICE-262-6). null when the site is unknown.
   */
  resolveSiteContext(siteId: string): Promise<{
    site: IntelSite;
    customerId: string;
    tenantId: string | null;
    primaryHostname: string | null;
  } | null>;
}
