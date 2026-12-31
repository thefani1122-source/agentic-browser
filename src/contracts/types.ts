/**
 * Versioned, provider-neutral contracts shared by every layer (service, MCP, REST, SDK).
 * Field names follow the architecture specification (snake_case on the wire).
 */
export const SCHEMA_VERSION = '1.0';

/** Statuses an action/tool call can end in (spec §6.3). Never collapse these into success. */
export type ActionStatus =
  | 'success'
  | 'failed'
  | 'blocked_by_policy'
  | 'needs_approval'
  | 'unsupported'
  | 'timed_out'
  | 'ambiguous_target'
  | 'stale_element_reference'
  | 'partially_completed';

/** Verification verdicts (spec §8.3). */
export type Verdict = 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT TESTED' | 'INCONCLUSIVE';

/** Permission levels, ordered from least to most privileged (spec §11.2). */
export const PERMISSION_LEVELS = ['observe', 'interact', 'test_mutation', 'external_side_effects'] as const;
export type PermissionLevel = (typeof PERMISSION_LEVELS)[number];

export type SessionState = 'starting' | 'active' | 'paused' | 'cancelled' | 'closed' | 'crashed' | 'expired';

/** How a target element is described. Exactly one strategy should be given. Ordered by preference (spec §6.1). */
export interface TargetSpec {
  role?: string;
  name?: string;
  exact?: boolean;
  label?: string;
  placeholder?: string;
  test_id?: string;
  text?: string;
  ref?: string;
  css?: string;
  /** Screenshot-grounded coordinates in CSS pixels of the viewport; requires screenshot_id. */
  x?: number;
  y?: number;
  screenshot_id?: string;
  /** Narrow to a frame: frame id from an observation ("main", "f1"…), or frame name / URL substring. */
  frame?: string;
  /** Choose among several matches explicitly (0-based). Only honoured together with a semantic strategy. */
  nth?: number;
}

export interface BoundingBox { x: number; y: number; width: number; height: number }

export interface InteractiveElement {
  element_id: string;
  role: string;
  name: string;
  tag: string;
  text?: string;
  type?: string;
  value_preview?: string;
  visible: boolean;
  enabled: boolean;
  in_viewport: boolean;
  checked?: boolean;
  obscured_by?: string;
  bounding_box: BoundingBox;
  frame_id: string;
  in_shadow_dom?: boolean;
  suggested_target: TargetSpec;
  locator_hints: string[];
  snapshot_revision: number;
}

export interface ErrorInfo {
  code: string;
  message: string;
  recoverable?: boolean;
  hint?: string;
  details?: Record<string, unknown>;
}

export interface CorrelatedEvents {
  navigations: Array<{ url: string; tab_id: string }>;
  requests: Array<{ request_id: string; method: string; url: string; status?: number; failure?: string; resource_type: string }>;
  console_errors: Array<{ text: string; tab_id: string }>;
  page_errors: Array<{ message: string; tab_id: string }>;
  dialogs: Array<{ type: string; message: string; handled: string }>;
  popups: Array<{ tab_id: string; url: string }>;
  downloads: Array<{ artifact_id?: string; filename: string; bytes?: number; error?: string }>;
  policy_blocks: Array<{ url: string; reason: string }>;
}

export interface ActionResult {
  schema_version: string;
  status: ActionStatus;
  action_id: string;
  session_id: string;
  tab_id?: string;
  action: string;
  target?: TargetSpec;
  resolved_target?: { role?: string; name?: string; tag?: string; element_id?: string; strategy: string; frame_id?: string };
  executed_at: string;
  duration_ms: number;
  preconditions?: Record<string, boolean | string>;
  postcondition?: { checked: boolean; passed?: boolean; description?: string; details?: unknown };
  retry_safe: boolean;
  risk?: string;
  approval?: { approval_id: string; status: string; summary: string };
  candidates?: InteractiveElement[];
  events?: CorrelatedEvents;
  page_after?: { url: string; title: string };
  evidence_refs: string[];
  warnings: string[];
  error?: ErrorInfo;
}

export interface BrowserCapabilities {
  engine: string;
  version: string;
  provider: string;
  adapters: string[];
  supported: string[];
  unsupported: Array<{ capability: string; reason: string }>;
  mode: { location: 'local' | 'remote'; headless: boolean; profile: 'ephemeral' | 'persistent' };
  /**
   * Whether this repository's adversarial security suite has been run on this engine. "not_tested"
   * means the boundary is implemented with engine-independent layers (egress proxy, route layer)
   * but has not been verified there; do not rely on it for untrusted sites.
   */
  verification: { security_suite: 'verified' | 'not_tested'; layers: string[]; note: string };
}

export interface AcceptanceCriterion {
  id: string;
  text: string;
  status: Verdict;
  evidence_refs: string[];
  note?: string;
  recorded_at?: string;
}

export interface EvidenceItem {
  evidence_id: string;
  session_id: string;
  task_id: string;
  source: 'browser' | 'network' | 'console' | 'screenshot' | 'trace' | 'assertion' | 'test_runner' | 'download' | 'dom' | 'accessibility' | 'report' | 'integration';
  kind: string;
  seq: number;
  captured_at: string;
  action_id?: string;
  observation_id?: string;
  tab_id?: string;
  url?: string;
  artifact_id?: string;
  assertion?: { status: Verdict; check: unknown; observed: unknown };
  redaction?: { applied: boolean; rules: string[] };
  sha256?: string;
  summary: string;
}

export interface ArtifactMeta {
  artifact_id: string;
  session_id: string;
  kind: string;
  mime: string;
  bytes: number;
  sha256: string;
  created_at: string;
  action_id?: string;
  observation_id?: string;
  tab_id?: string;
  url?: string;
  encrypted: boolean;
  redaction?: string[];
  description?: string;
  /** For viewport screenshots: what the coordinates refer to. */
  visual?: { scroll_x: number; scroll_y: number; viewport_width: number; viewport_height: number; device_scale_factor: number; layout_signature: string; url: string };
}

export interface TimelineEvent {
  seq: number;
  ts: string;
  session_id: string;
  type: string;
  tab_id?: string;
  action_id?: string;
  data: Record<string, unknown>;
}

/** Returned by every tool; images are only included for interfaces that can carry them. */
export interface ToolOutput {
  data: unknown;
  images?: Array<{ artifact_id: string; mime: string; base64: string }>;
}

export class AbrError extends Error {
  constructor(public code: string, message: string, public extra: Partial<ErrorInfo> = {}) {
    super(message);
  }
  toInfo(): ErrorInfo {
    return { code: this.code, message: this.message, ...this.extra };
  }
}
