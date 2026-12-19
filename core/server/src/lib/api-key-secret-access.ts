/**
 * Pure policy for revealing / rotating API key secrets — no DB import.
 *
 * Rules (OS-214 security follow-up):
 * - local_shell (Remon owner session) may reveal/rotate any workspace key.
 * - Remon session/device keys are never revealable/rotatable via an API key
 *   (even the key itself) — owner session only.
 * - An owner Access key (no contact, settings:write) may reveal/rotate other
 *   keys, except the payment-proposal agent key.
 * - Any other API key may never reveal or rotate **another** key's secret.
 * - An API key may reveal/rotate **itself** only when it is a non-agent,
 *   non-payment Access key (unbound contactId).
 */

import {
  isOwnerAccessKeyAuth,
  type KeyAdminPolicyAuth,
} from "./api-key-cross-key-policy.js";

export type ApiKeySecretAccessTarget = {
  apiKeyId: string;
  contactId: string | null;
  /** True when this key is bound to BUNQ_PAYMENT_PROPOSAL_AGENT_ID. */
  isPaymentProposalAgentKey: boolean;
  /** Remon device/session allowlist (Macbook, Firm, …). */
  isRemonSessionKey: boolean;
};

export type ApiKeySecretAccessDecision =
  | { allowed: true }
  | { allowed: false; reason: string };

export function evaluateApiKeySecretAccess(
  auth: KeyAdminPolicyAuth,
  target: ApiKeySecretAccessTarget,
): ApiKeySecretAccessDecision {
  if (auth.kind === "local_shell") return { allowed: true };

  if (target.isRemonSessionKey) {
    return {
      allowed: false,
      reason:
        "Remon device/session key secrets can only be revealed or rotated from the owner session",
    };
  }

  if (isOwnerAccessKeyAuth(auth)) {
    if (target.isPaymentProposalAgentKey) {
      return {
        allowed: false,
        reason:
          "The payment-proposal agent key can only be revealed or rotated from the local shell",
      };
    }
    return { allowed: true };
  }

  if (auth.kind === "api_key") {
    const self =
      Boolean(auth.apiKeyId?.trim()) &&
      auth.apiKeyId!.trim() === target.apiKeyId.trim();
    if (!self) {
      return {
        allowed: false,
        reason: "API keys cannot reveal or rotate another key's secret",
      };
    }
    if (target.isPaymentProposalAgentKey) {
      return {
        allowed: false,
        reason:
          "The payment-proposal agent key can only be revealed or rotated from the local shell",
      };
    }
    if (target.contactId != null) {
      return {
        allowed: false,
        reason:
          "Agent API keys can only be revealed or rotated from the local shell",
      };
    }
    return { allowed: true };
  }

  return {
    allowed: false,
    reason: "Only the owner session or the key itself may access this secret",
  };
}
