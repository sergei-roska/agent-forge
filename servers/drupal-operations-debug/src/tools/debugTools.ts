import { buildEnvelope } from '@agent-forge/mcp-core';
import { DrushRunner } from '../runtime/drushRunner.js';
import { RuntimeLogsAdapter } from '../ops/runtimeLogs.js';
import { WatchdogAdapter } from '../ops/watchdog.js';
import { QueuesAdapter } from '../ops/queues.js';
import { CronAdapter } from '../ops/cron.js';
import { CacheAdapter } from '../ops/cache.js';
import { UpdatesAdapter } from '../ops/updates.js';
import { EnvironmentAdapter } from '../ops/environment.js';
import { StateAdapter } from '../ops/state.js';
import { FailedOperationsAnalyzer } from '../analysis/failedOperations.js';
import { RuntimeHealthAnalyzer } from '../analysis/runtimeHealth.js';

import {
  WatchdogSchema,
  QueueStateSchema,
  CronStateSchema,
  CacheStateSchema,
  UpdateStateSchema,
  FailedOperationsSchema,
  RuntimeHealthSchema,
  StateSystemSchema,
  EnvironmentSummarySchema,
  InspectRuntimeLogsSchema
} from '../contracts/schemas.js';

// Helper to find root from args
const getRootDir = (args: any) => args.project_root || process.cwd();

export const debugTools: any[] = [
  {
    name: 'debug_watchdog',
    description: 'Query Drupal watchdog DB logs (needs bootstrap). Returns wid, severity, type, message, timestamp. Use for PHP exceptions, cron failures, module channel errors. Do NOT use when bootstrap is dead — then inspect_runtime_logs; not for webserver/FPM fatals outside DB.',
    inputSchema: WatchdogSchema.shape,
    handler: async (args: any) => {
      const runner = new DrushRunner(getRootDir(args));
      const adapter = new WatchdogAdapter(runner);
      const data = await adapter.getLogs(args);
      const dataArray = Array.isArray(data) ? data : [data];
      return buildEnvelope({
        summary: `Retrieved ${dataArray.length} log entries.`,
        data: dataArray,
      });
    }
  },
  {
    name: 'debug_queue_state',
    description: 'List queue table backlog per name. Returns item_count, oldest_item_age. Use for stuck batch/cron queues.',
    inputSchema: QueueStateSchema.shape,
    handler: async (args: any) => {
      const runner = new DrushRunner(getRootDir(args));
      const adapter = new QueuesAdapter(runner);
      const data = await adapter.getQueueState(args);
      return buildEnvelope({
        summary: 'Summarized active Drupal queues.',
        data: Array.isArray(data) ? data : [data],
      });
    }
  },
  {
    name: 'debug_cron_state',
    description: 'Report cron last_run and status (OK/STALE/NEVER_RUN). Returns is_running lock. Use when cron may be stale.',
    inputSchema: CronStateSchema.shape,
    handler: async (args: any) => {
      const runner = new DrushRunner(getRootDir(args));
      const adapter = new CronAdapter(runner);
      const data = await adapter.getCronState(args);
      return buildEnvelope({
        summary: 'Retrieved site cron metrics.',
        data: [data],
      });
    }
  },
  {
    name: 'debug_cache_state',
    description: 'Inspect cache bins (default, render, config, etc.). Returns EXISTS or entry_count/stale_count. Use for cache storage symptoms. Do NOT use for render-array cache contexts/tags correctness (→ skill cacheability-access-auditor).',
    inputSchema: CacheStateSchema.shape,
    handler: async (args: any) => {
      const runner = new DrushRunner(getRootDir(args));
      const adapter = new CacheAdapter(runner);
      const data = await adapter.getCacheState(args);
      return buildEnvelope({
        summary: `Cache state for ${args.bin || 'primary bins'}.`,
        data: Array.isArray(data) ? data : [data],
      });
    }
  },
  {
    name: 'debug_update_state',
    description: 'Pending hook_update_N / entity definition updates. Returns modules + update numbers. Use before updb / update-hook work. Do NOT use for config sync drift (→ detect_config_drift).',
    inputSchema: UpdateStateSchema.shape,
    handler: async (args: any) => {
       const runner = new DrushRunner(getRootDir(args));
       const adapter = new UpdatesAdapter(runner);
       const data = await adapter.getUpdateState(args);
       return buildEnvelope({
         summary: 'Checked for pending database updates.',
         data: [data],
       });
    }
  },
  {
    name: 'debug_environment_summary',
    description: 'Safe runtime snapshot: Drupal version, maintenance_mode, optional PHP/DB/cache backend. No secrets.',
    inputSchema: EnvironmentSummarySchema.shape,
    handler: async (args: any) => {
       const runner = new DrushRunner(getRootDir(args));
       const adapter = new EnvironmentAdapter(runner);
       const data = await adapter.getEnvironmentSummary(args);
       return buildEnvelope({
         summary: `Drupal ${data.drupal_version}${data.php_version ? ` on PHP ${data.php_version}` : ''}`,
         data: [data],
       });
    }
  },
  {
    name: 'debug_state_system',
    description: 'Read allowlisted state keys (system.*, cron, maintenance). Non-allowlisted keys rejected. Use for cron_last, maintenance_mode.',
    inputSchema: StateSystemSchema.shape,
    handler: async (args: any) => {
       const runner = new DrushRunner(getRootDir(args));
       const adapter = new StateAdapter(runner);
       const data = await adapter.getStateValues(args);
       return buildEnvelope({
         summary: (data as any).error ? 'Access denied or no valid keys.' : 'Retrieved state keys.',
         data: [data],
       });
    }
  },
  {
    name: 'debug_runtime_health',
    description: 'Aggregate health: maintenance, pending updates, cron + optional next_steps. Use FIRST for quick site triage. Do NOT use for deep single-domain drill-down (prefer specific debug_*).',
    inputSchema: RuntimeHealthSchema.shape,
    handler: async (args: any) => {
      const runner = new DrushRunner(getRootDir(args));
      const analyzer = new RuntimeHealthAnalyzer(runner);
      const health = await analyzer.analyze(args);

      return buildEnvelope({
        summary: `Site Health: ${health.alerts.length > 0 ? 'Issues detected' : 'Operational'}`,
        data: [health],
      });
    }
  },
  {
    name: 'inspect_runtime_logs',
    description:
      'Tail non-bootstrap runtime logs (php_cli/php_fpm/webserver/container) across Lando/DDEV/Docker/local. Unreadable sources return LOG_SOURCE_UNAVAILABLE. Use when debug_* are unavailable or fatals occur before Drupal bootstrap. Do NOT use as a watchdog substitute when DB logs are available and bootstrap works.',
    inputSchema: InspectRuntimeLogsSchema.shape,
    handler: async (args: any) => {
      const adapter = new RuntimeLogsAdapter(getRootDir(args));
      const sources = await adapter.collect({
        sources: args.sources,
        lines: args.lines,
        query: args.query,
        severity: args.severity,
        container_service: args.container_service,
      });
      const readCount = sources.filter((s) => s.status === 'READ').length;
      const unavailable = sources.filter((s) => s.status === 'LOG_SOURCE_UNAVAILABLE').map((s) => s.source);
      const warnings = unavailable.length
        ? [`Unavailable log sources: ${unavailable.join(', ')} (see per-source detail; not reported as clean).`]
        : undefined;
      return buildEnvelope({
        summary: `Inspected ${sources.length} log source(s); ${readCount} readable, ${unavailable.length} unavailable.`,
        data: sources,
        warnings,
      });
    }
  },
  {
    name: 'debug_failed_operations',
    description: 'Cross-domain failure scan (watchdog/queues/cron/updates). Returns failure list + count. Use after incidents for a ranked failure list. Do NOT use as a full incident skill substitute (→ skill incident-triage).',
    inputSchema: FailedOperationsSchema.shape,
    handler: async (args: any) => {
      const runner = new DrushRunner(getRootDir(args));
      const analyzer = new FailedOperationsAnalyzer(runner);
      const result = await analyzer.analyze(args);

      return buildEnvelope({
        summary: `Found ${result.total_failures} operational failure indicators.`,
        data: [result],
      });
    }
  }
];
