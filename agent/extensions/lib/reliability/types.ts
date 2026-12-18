import type { RepairPlan } from "./delivery.ts";
import type { CoverageReview } from "./request-coverage.ts";

export type TaskStatus = "queued" | "active" | "paused" | "complete";
export type RequirementState = "pending" | "implemented" | "integrated" | "verified";
export type CheckKind = "command" | "test";
export type CheckOutcome = "passed" | "failed" | "empty" | "unrecognized" | "incomplete" | "changed_during_run";

export interface Snapshot {
  root: string;
  paths: string[];
  digest: string;
  files: number;
}

export interface Receipt {
  id: string;
  toolCallId: string;
  sessionId: string;
  jobId?: string;
  /** Terminal job output was harvested, even when its provenance/report stayed incomplete. */
  harvestedAt?: string;
  /** Durable leases attached before this finite native check started. */
  testEnvironmentIds?: string[];
  command: string;
  cwd: string;
  kind: CheckKind;
  outcome: CheckOutcome;
  exitCode: number | null;
  summary: string;
  startedAt: string;
  finishedAt: string;
  before: Snapshot;
  after: Snapshot;
  outputPath: string;
}

export interface IntegrationLink {
  id: string;
  description: string;
  paths: string[];
  state: "pending" | "verified" | "not_applicable";
  evidence: string[];
  reason?: string;
}

export interface Requirement {
  id: string;
  text: string;
  owner: string;
  state: RequirementState;
  verification: CheckKind;
  paths: string[];
  links: IntegrationLink[];
  evidence: string[];
}

export interface Principle {
  path: string;
  why: string;
}

export interface Decision {
  id: string;
  choice: string;
  reason: string;
  rejected: string[];
}

export interface Finding {
  id: string;
  title: string;
  origin: string;
  kind: "reported" | "confirmed" | "suspected" | "check_failure";
  severity: "critical" | "high" | "normal" | "low";
  relation: "causal" | "adjacent" | "unrelated";
  evidence: string[];
  owner?: string;
  disposition?: "fix_now" | "separate_task" | "not_a_bug" | "accepted_risk";
  reason?: string;
  followUpTask?: string;
  state: "open" | "resolved";
}

export interface RequestSourceRef {
  id: string;
  kind: "user_message" | "legacy_intent";
  sessionId: string;
  entryId: string;
  digest: string;
  capturedAt: string;
}

export interface RequestSource extends RequestSourceRef {
  text: string;
}

export interface RequirementRevision {
  id: string;
  revision: number;
  contractRevision: number;
  text: string;
  sourceIds: string[];
  reason: string;
}

export interface WorkerContract {
  id: string;
  requirementIds: string[];
  ownedPaths: string[];
  revision: number;
  acknowledgedRevision?: number;
  sessionId?: string;
  retiredReason?: string;
}

export interface NavigationObservation {
  id: string;
  toolCallId: string;
  sessionId: string;
  file: string;
  symbol: string;
  action: "references" | "rename" | "rename_file";
  status: "complete" | "incomplete";
  paths: string[];
  snapshot: Snapshot;
  outputPath: string;
  reason?: string;
}

export interface FeatureStage {
  role: "entry" | "application" | "state" | "consumer" | "surface";
  path?: string;
  linkId?: string;
  notApplicableReason?: string;
}

export interface PublicContractImpact {
  id: string;
  file: string;
  symbol: string;
  navigationId: string;
  consumers: Array<{ path: string; disposition: "migrated" | "unchanged"; linkId?: string; reason?: string }>;
}

export interface RequirementImpact {
  requirementId: string;
  revision: number;
  scope: "local" | "cross_component" | "public_contract";
  reason: string;
  stages: FeatureStage[];
  contracts: PublicContractImpact[];
  lifecycle: Array<{ kind: "initialization" | "restart" | "cancellation" | "cleanup" | "migration"; linkId: string }>;
}

export interface TestCaseResult {
  /** Stable identity: JSON.stringify([suite, name]); duplicates are ambiguous. */
  id: string;
  suite: string;
  name: string;
  outcome: "passed" | "failed" | "skipped" | "error";
  file?: string;
  properties: Record<string, string>;
  attachments: string[];
}

export interface TestReport {
  format: "junit" | "native_browser";
  digest: string;
  cases: TestCaseResult[];
  errors: number;
}

export interface TestReportReference {
  format: "junit" | "native_browser";
  digest: string;
  caseCount: number;
  passed: number;
  failed: number;
  skipped: number;
  errors: number;
}

export type BehaviorKind = "test" | "integration" | "browser" | "cli" | "external";
export type JourneyState = "primary" | "loading" | "empty" | "error" | "success" | "recovery" | "keyboard" | "responsive";

export interface BehaviorAssertion {
  id: string;
  kind: BehaviorKind;
  description: string;
  testId?: string;
  command?: string;
  expectedOutput?: string;
}

export interface BehaviorPlan {
  requirementId: string;
  revision: number;
  surface: "none" | "cli" | "browser";
  journey: string;
  url?: string;
  assertions: BehaviorAssertion[];
  states: Array<{ state: JourneyState; assertionId?: string; notApplicableReason?: string }>;
}

export interface BehaviorEvidence {
  receiptId: string;
  requirementId: string;
  revision: number;
  planDigest: string;
  candidateDigest: string;
  kind: BehaviorKind | "build" | "typecheck";
  assertions: string[];
  /** Browser screenshots read from the native runner's report, not model-authored image claims. */
  screenshots: Array<{ testId: string; path: string; digest: string; width: number; height: number }>;
  incompleteReason?: string;
}

export interface BehaviorClaim {
  requirementId: string;
  revision: number;
  planDigest: string;
  assertions: string[];
}

export interface CheckSpecification {
  kind: BehaviorKind | "build" | "typecheck";
  claims: BehaviorClaim[];
  reportPath?: string;
  browserRunner?: boolean;
  testRunner?: boolean;
  browserTestIds?: string[];
  environment?: string;
  compareWith?: string;
}
export interface SealedCandidate {
  id: string;
  snapshot: Snapshot;
  contractRevision: number;
  sealedAt: string;
  reviewReasons: string[];
}

export type MaintainabilityArea = "duplication" | "state_ownership" | "dependency_surface" | "error_handling" | "migration_cleanup" | "test_integrity" | "proportionality";
export interface MaintainabilityCheck {
  area: MaintainabilityArea;
  status: "clear" | "finding" | "not_applicable";
  paths: string[];
  evidence: string;
}
export interface ReviewFinding {
  path: string;
  issue: string;
  evidence: string;
  simplification: string;
}
export interface ReviewAssessment {
  verdict: "accepted" | "changes_required" | "incomplete";
  findings: ReviewFinding[];
  checks?: MaintainabilityCheck[];
}

export interface CandidateReview {
  id: string;
  candidateId: string;
  requestedAt: string;
  packetPath: string;
  reviewerId?: string;
  reviewerSessionId?: string;
  finishedAt?: string;
  reviewerModel?: string;
  verdict?: "accepted" | "changes_required" | "incomplete";
  findings?: ReviewFinding[];
  checks?: MaintainabilityCheck[];
}


export interface RegressionBaseline {
  id: string;
  taskId: string;
  receiptId: string;
  command: string;
  cwd: string;
  environment: string;
  paths: string[];
  testPaths: string[];
  contractPaths: string[];
  capturedAt: string;
  before: Snapshot;
  testSnapshot: Snapshot;
  contractSnapshot?: Snapshot;
}

export interface RegressionComparison {
  baselineId: string;
  receiptId: string;
  comparable: boolean;
  reason?: string;
  introducedFailures: string[];
  preexistingFailures: string[];
  addedFailures: string[];
  removed: string[];
  skipped: string[];
  changedTests: boolean;
  changedContracts: boolean;
}

/** Versioned additive state in the existing task database; legacy task JSON stays readable. */
export interface TaskContract {
  version: 1;
  revision: number;
  sources: RequestSourceRef[];
  history: RequirementRevision[];
  workers: WorkerContract[];
  receiptRevisions: Record<string, Record<string, number>>;
  navigation?: NavigationObservation[];
  impacts?: RequirementImpact[];
  impactRequired?: boolean;
  behaviorRequired?: boolean;
  behaviors?: BehaviorPlan[];
  behaviorEvidence?: BehaviorEvidence[];
  checkSpecifications?: Record<string, CheckSpecification>;
  testReports?: Record<string, TestReportReference>;
  baselineRequired?: boolean;
  baselines?: RegressionBaseline[];
  baselineNotApplicableReason?: string;
  implementationStartedAt?: string;
  comparisons?: RegressionComparison[];
  initialSnapshot?: Snapshot;
  candidateRequired?: boolean;
  candidates?: SealedCandidate[];
  receiptCandidates?: Record<string, string>;
  reviews?: CandidateReview[];
  maintainabilityRequired?: boolean;
}

export interface TestEnvironmentCleanup {
  at: string;
  stopped: string[];
  errors: string[];
}

export interface TestEnvironment {
  id: string;
  kind: "docker" | "compose" | "process";
  ownerSessionId: string;
  createdAt: string;
  state: "active" | "cleaning" | "cleaned" | "cleanup_failed";
  attempts: TestEnvironmentCleanup[];
  docker?: { daemonId: string };
  processGroups?: Array<{ pid: number; startTime: string }>;
}

export interface TaskRecord {
  version: 1;
  id: string;
  revision: number;
  root: string;
  ownerSessionId: string;
  parentTaskId?: string;
  repairAuthorized?: boolean;
  status: TaskStatus;
  intent: string;
  nonGoals: string[];
  requirements: Requirement[];
  principles: Principle[];
  decisions: Decision[];
  findings: Finding[];
  receipts: Receipt[];
  deadEnds: string[];
  nextAction: string;
  pauseReason?: string;
  createdAt: string;
  updatedAt: string;
  contract?: TaskContract;
  repairPlan?: RepairPlan;
  deployments?: Array<{ target: string; revision: string; receiptId?: string; state: "reported" | "execution_recorded"; at: string }>;
  executionRequired?: boolean;
  coverageRequired?: boolean;
  coverageReviews?: CoverageReview[];
  testEnvironments?: TestEnvironment[];
}

export interface BoundaryRule {
  from: string;
  disallow: string[];
  message: string;
}

export interface ProjectPolicy {
  version: 1;
  principles: Principle[];
  boundaries: BoundaryRule[];
}

export interface ProjectInfo {
  root: string;
  packageRoot: string;
  markers: string[];
  childProjects: string[];
  languageServers: Array<{ name: string; available: boolean; command?: string }>;
  scripts: Record<string, string>;
  warnings: string[];
}

export interface ResultEvaluation {
  outcome: Exclude<CheckOutcome, "changed_during_run">;
  exitCode: number | null;
  summary: string;
}
