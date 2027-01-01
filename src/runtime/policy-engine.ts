import { AppError, type AgentCardRecord } from '../protocol/types.js';
import type { CoordinationStore } from '../store/database.js';

export interface CallerIdentity {
  principalId: string;
  team?: string;
}

export interface PolicyDecision {
  allowed: boolean;
  requiresApproval: boolean;
  reason: string;
}

export interface DlpRedactionResult {
  redacted: string;
  findings: string[];
}

const SENSITIVE_FILENAME_PATTERNS = [
  /(^|\/)\.env(\.|$)/i,
  /\.(pem|key|p12|pfx|jks)$/i,
  /(^|\/)id_(rsa|ed25519|ecdsa)$/i,
  /(secret|credential|password|token)\.(json|ya?ml|txt|ini|conf)$/i
];

export function isSensitiveFilename(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  return SENSITIVE_FILENAME_PATTERNS.some((re) => re.test(normalized));
}

/**
 * Lightweight outbound DLP scanner to mask credentials, tokens, and unmasked PII
 * before consultation responses or trace outputs leave a domain agent.
 */
export function redactSensitiveText(input: string): DlpRedactionResult {
  let text = input;
  const findings: string[] = [];

  const rules: Array<{ name: string; regex: RegExp; replacement: string | ((m: string, ...g: string[]) => string) }> = [
    {
      name: 'PRIVATE_KEY_BLOCK',
      regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      replacement: '[REDACTED_PRIVATE_KEY]'
    },
    {
      name: 'AWS_ACCESS_KEY',
      regex: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g,
      replacement: '[REDACTED_AK]'
    },
    {
      name: 'BEARER_OR_JWT',
      regex: /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
      replacement: 'Bearer [REDACTED_TOKEN]'
    },
    {
      name: 'JWT_TOKEN',
      regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
      replacement: '[REDACTED_JWT]'
    },
    {
      name: 'DB_URI_PASSWORD',
      regex: /((?:postgres|postgresql|mysql|mongodb|redis):\/\/[^:\s/]+:)([^@\s/]+)(@)/gi,
      replacement: '$1[REDACTED_PWD]$3'
    },
    {
      name: 'CN_MOBILE_PII',
      regex: /(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g,
      replacement: '$1****$2'
    }
  ];

  for (const rule of rules) {
    if (rule.regex.test(text)) {
      findings.push(rule.name);
      rule.regex.lastIndex = 0;
      text =
        typeof rule.replacement === 'string'
          ? text.replace(rule.regex, rule.replacement)
          : text.replace(rule.regex, rule.replacement);
    }
  }

  return { redacted: text, findings };
}

/**
 * Intranet Governance Policy Engine:
 * - Authorizes cross-person / cross-team Agent Card consultations
 * - Enforces per-caller daily Token budgets ("caller pays")
 */
export class PolicyEngine {
  public authorizeConsultation(caller: CallerIdentity, card: AgentCardRecord): PolicyDecision {
    if (caller.principalId === card.owner_uid) {
      return {
        allowed: true,
        requiresApproval: false,
        reason: 'Owner direct access'
      };
    }

    if (card.visibility === 'PUBLIC') {
      return {
        allowed: true,
        requiresApproval: false,
        reason: 'Public read-only service agent'
      };
    }

    if (card.visibility === 'TEAM') {
      if (caller.team && caller.team.toLowerCase() === card.team.toLowerCase()) {
        return {
          allowed: true,
          requiresApproval: false,
          reason: `Same-team access (${card.team})`
        };
      }
      return {
        allowed: true,
        requiresApproval: true,
        reason: `Cross-team consultation to "${card.display_name}" (${card.team}) requires owner (${card.owner_uid}) approval`
      };
    }

    return {
      allowed: true,
      requiresApproval: true,
      reason: `Agent "${card.display_name}" requires explicit owner (${card.owner_uid}) approval`
    };
  }

  public assertCallerBudget(
    store: CoordinationStore,
    principalId: string,
    estimatedTokens = 1
  ): void {
    const budget = store.getCallerBudget(principalId);
    if (!budget) return;
    if (budget.used_tokens + estimatedTokens > budget.daily_token_limit) {
      throw new AppError(
        429,
        'CALLER_BUDGET_EXCEEDED',
        `Caller "${principalId}" exceeded daily token budget (${budget.used_tokens}/${budget.daily_token_limit})`
      );
    }
  }
}
