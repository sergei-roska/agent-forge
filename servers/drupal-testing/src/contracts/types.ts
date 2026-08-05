export const TEST_LEVELS = [
  'unit',
  'kernel',
  'functional',
  'functional_javascript',
  'javascript',
] as const;

export type TestLevel = (typeof TEST_LEVELS)[number];
export type Executor = 'auto' | 'local' | 'lando' | 'ddev';
export type ResolvedExecutor = Exclude<Executor, 'auto'>;

export const EXECUTION_OUTCOMES = [
  'PASSED',
  'ASSERTION_FAILED',
  'COMPILE_ERROR',
  'BOOTSTRAP_ERROR',
  'ENVIRONMENT_ERROR',
  'TIMEOUT',
  'PROCESS_CRASH',
] as const;

export type ExecutionOutcome = (typeof EXECUTION_OUTCOMES)[number];

export interface CapabilityState {
  capability: TestLevel;
  available: boolean;
  status: 'AVAILABLE' | 'BLOCKED' | 'UNAVAILABLE';
  prerequisites: string[];
  missing: string[];
  executor: ResolvedExecutor;
  details?: Record<string, unknown>;
}

export interface DiscoveredTest {
  test_id: string;
  runner: 'phpunit' | 'javascript';
  level: TestLevel;
  file_path: string;
  class_name?: string;
  namespace?: string;
  methods: string[];
  groups: string[];
  module?: string;
  source_associations: Array<{
    type: 'module' | 'path' | 'symbol';
    value: string;
    evidence: string;
  }>;
}

export interface ChangedLineRange {
  start: number;
  end: number;
}

export interface ChangesetItem {
  path: string;
  status?: string;
  surfaces: string[];
  changed_symbols: string[];
  changed_lines: ChangedLineRange[];
}

export interface ReferenceEdge {
  source: string;
  target: string;
  edge_type: string;
  confidence?: number;
  evidence?: string;
}

export interface CommandSpec {
  command: string;
  args: string[];
  cwd: string;
  display: string;
}

export interface ProcessResult {
  exit_code: number | null;
  signal: NodeJS.Signals | null;
  timed_out: boolean;
  stdout: string;
  stderr: string;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
  duration_ms: number;
  spawn_error?: string;
}

export interface TestRunManifest {
  schema_version: '1.0';
  test_run_id: string;
  validation_run_id?: string;
  kind: 'test' | 'quality';
  project_root: string;
  commit_hash?: string;
  runner: string;
  test_level?: TestLevel;
  selector?: Record<string, unknown>;
  quality_check?: string;
  executor: ResolvedExecutor;
  command: {
    executable: string;
    args: string[];
    display: string;
  };
  started_at: string;
  finished_at: string;
  duration_ms: number;
  exit_code: number | null;
  signal: NodeJS.Signals | null;
  execution_outcome: ExecutionOutcome;
  environment: Record<string, unknown>;
  artifacts: string[];
  warnings: string[];
  failure_details?: string;
}

export interface Finding {
  check: string;
  file_path?: string;
  line?: number;
  column?: number;
  severity: 'error' | 'warning' | 'unknown';
  message: string;
}
