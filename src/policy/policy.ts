import { PERMISSION_LEVELS, type PermissionLevel } from '../contracts/types.js';
import { OriginPolicy, type OriginPolicyConfig, isLoopbackUrl } from './origin.js';
import { canonicalOrigin, type HostResolver } from './network.js';

/**
 * Session policy: permission level, origin rules, budgets and side-effect handling (spec §11).
 * The policy is fixed at session creation, bounded by the server's ceiling, and cannot be changed
 * by page content or by the agent afterwards.
 */
export type RiskClass = 'none' | 'interaction' | 'mutation' | 'external';

export interface SessionPolicyConfig extends OriginPolicyConfig {
  level: PermissionLevel;
  /** Exact origins granted access to private addresses (computed, operator-derived). */
  private_origins: string[];
  /** Operator-registered test origins inside this session's scope (disposable data). */
  test_origins: string[];
  /** "test-data-only": the allowed origins are an isolated test environment; deleting test records is a mutation, not an external side effect. */
  side_effect_policy: 'test-data-only' | 'real-world';
  /** Allows revealing raw cookie/storage values and sensitive headers. Only an operator can grant it. */
  allow_sensitive_data: boolean;
  max_actions: number;
  max_tabs: number;
  max_duration_ms: number;
  max_artifact_bytes: number;
  max_download_bytes: number;
  max_upload_bytes: number;
  action_timeout_ms: number;
  navigation_timeout_ms: number;
}

export const DEFAULT_POLICY: SessionPolicyConfig = {
  level: 'interact',
  allowed_origins: ['*'],
  private_origins: [],
  test_origins: [],
  block_private_network: true,
  subresources: 'allow_public',
  side_effect_policy: 'real-world',
  allow_sensitive_data: false,
  max_actions: 500,
  max_tabs: 10,
  max_duration_ms: 60 * 60 * 1000,
  max_artifact_bytes: 500 * 1024 * 1024,
  max_download_bytes: 50 * 1024 * 1024,
  max_upload_bytes: 20 * 1024 * 1024,
  action_timeout_ms: 5_000,
  navigation_timeout_ms: 20_000,
};

export function levelRank(l: PermissionLevel): number {
  return PERMISSION_LEVELS.indexOf(l);
}

export function atLeast(have: PermissionLevel, need: PermissionLevel): boolean {
  return levelRank(have) >= levelRank(need);
}

/** Lower `requested` to `ceiling` if it exceeds it. Returns the effective level and whether it was capped. */
export function capLevel(requested: PermissionLevel, ceiling: PermissionLevel): { level: PermissionLevel; capped: boolean } {
  return levelRank(requested) > levelRank(ceiling) ? { level: ceiling, capped: true } : { level: requested, capped: false };
}

/** Minimum level required for each risk class. External always also needs a per-action human approval. */
export function requiredLevel(risk: RiskClass): PermissionLevel {
  switch (risk) {
    case 'none':
      return 'observe';
    case 'interaction':
      return 'interact';
    case 'mutation':
      return 'test_mutation';
    case 'external':
      return 'external_side_effects';
  }
}

export class SessionPolicy {
  readonly origin: OriginPolicy;
  constructor(
    public readonly config: SessionPolicyConfig,
    resolver?: HostResolver,
  ) {
    this.origin = new OriginPolicy(config, resolver);
  }
  /** An app on this machine, in a session that may use those freely (the agent tools). */
  isLocalApp(url: string): boolean {
    return !!this.config.allow_loopback && isLoopbackUrl(url);
  }
  /** Whether a URL's origin is an operator-registered test origin of this session. */
  isTestOrigin(url: string): boolean {
    if (this.isLocalApp(url)) return true;
    const key = canonicalOrigin(url);
    return !!key && this.config.test_origins.includes(key);
  }
  allows(risk: RiskClass): boolean {
    return atLeast(this.config.level, requiredLevel(risk));
  }
  toJSON(): SessionPolicyConfig {
    return { ...this.config };
  }
}
