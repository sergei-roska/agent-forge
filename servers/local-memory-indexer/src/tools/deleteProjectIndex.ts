import type { ToolDefinition } from '../mcp/runtime.js';
import { ok, err } from '../mcp/envelope.js';
import { ErrorCode } from '../errors/codes.js';
import { deleteProjectIndexInputShape, DeleteProjectIndexInputSchema } from '../contracts/deleteProjectIndex.schema.js';
import { validateProjectPath } from './validatePath.js';
import type { RunCoordinator } from '../indexer/RunCoordinator.js';

export function makeDeleteProjectIndexTool(coordinator: RunCoordinator): ToolDefinition {
  return {
    name: 'delete_project_index',
    description:
      'Delete all SQLite+LanceDB index data for a project_path. Use before force reindex on corruption/schema drift with user intent. Do NOT use casually.',
    inputSchema: deleteProjectIndexInputShape,

    handler: async (rawArgs) => {
      const parsed = DeleteProjectIndexInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return err(ErrorCode.PROJECT_PATH_REQUIRED, parsed.error.issues[0]?.message ?? 'Invalid input.');
      }
      const { project_path } = parsed.data;

      const pathErr = validateProjectPath(project_path);
      if (pathErr) return pathErr;

      try {
        const result = await coordinator.deleteProjectIndex(project_path);
        if (result.status === 'deleted') {
          return ok(
            `Successfully deleted project index data at ${result.root}. You can now start indexing with force=true.`,
            { status: 'deleted', project_path }
          );
        } else {
          return ok(
            `No project index data found at ${result.root}.`,
            { status: 'not_found', project_path }
          );
        }
      } catch (e) {
        if (e instanceof Error && 'code' in e) {
          const code = String((e as { code: unknown }).code);
          if (code === ErrorCode.CONCURRENT_INDEXING_REJECTED) return err(code, e.message);
        }
        return err('INTERNAL_ERROR', e instanceof Error ? e.message : String(e));
      }
    },
  };
}
