import type Database from 'better-sqlite3';
import { withImmediate } from '../sqlite.js';

export interface GraphNodeRow {
  node_id: string;
  project_path: string;
  file_path: string;
  symbol_name: string;
  symbol_type: string;
  symbol_path: string;
  chunk_id: string | null;
  start_line: number;
  end_line: number;
}

export interface GraphEdgeRow {
  edge_id: string;
  project_path: string;
  source_node_id: string;
  target_node_name: string;
  target_node_id: string | null;
  relationship_type: string;
}

export class GraphRepo {
  constructor(private readonly db: Database.Database) {}

  insertNodes(nodes: GraphNodeRow[]): void {
    if (nodes.length === 0) return;

    withImmediate(this.db, () => {
      this.insertNodesInTransaction(nodes);
      this.resolveEdgesInTransaction(nodes[0]!.project_path, [...new Set(nodes.map((node) => node.symbol_name))]);
    });
  }

  private insertNodesInTransaction(nodes: GraphNodeRow[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO graph_nodes
        (node_id, project_path, file_path, symbol_name, symbol_type, symbol_path, chunk_id, start_line, end_line)
       VALUES
        (@node_id, @project_path, @file_path, @symbol_name, @symbol_type, @symbol_path, @chunk_id, @start_line, @end_line)
       ON CONFLICT(node_id) DO UPDATE SET
        chunk_id = excluded.chunk_id,
        start_line = excluded.start_line,
        end_line = excluded.end_line`,
    );

    for (const node of nodes) {
      stmt.run(node);
    }
  }

  insertEdges(edges: GraphEdgeRow[]): void {
    if (edges.length === 0) return;

    withImmediate(this.db, () => this.insertEdgesInTransaction(edges));
  }

  private insertEdgesInTransaction(edges: GraphEdgeRow[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO graph_edges
        (edge_id, project_path, source_node_id, target_node_name, target_node_id, relationship_type)
       VALUES
        (@edge_id, @project_path, @source_node_id, @target_node_name, @target_node_id, @relationship_type)
       ON CONFLICT(edge_id) DO UPDATE SET
        target_node_id = excluded.target_node_id`,
    );

    for (const edge of edges) {
      stmt.run(edge);
    }
  }

  /** Replace all graph state owned by a file as one transaction. */
  replaceFileGraph(
    projectPath: string,
    filePath: string,
    nodes: GraphNodeRow[],
    edges: GraphEdgeRow[],
  ): void {
    withImmediate(this.db, () => {
      const affectedNames = new Set(
        (this.db
          .prepare(`SELECT symbol_name FROM graph_nodes WHERE project_path = ? AND file_path = ?`)
          .all(projectPath, filePath) as { symbol_name: string }[])
          .map((node) => node.symbol_name),
      );
      for (const node of nodes) affectedNames.add(node.symbol_name);
      for (const edge of edges) affectedNames.add(edge.target_node_name);

      // File-scoped deletion also removes old nodes without a chunk. SQLite
      // cascades their outgoing edges and clears inbound target IDs.
      this.db
        .prepare(`DELETE FROM graph_nodes WHERE project_path = ? AND file_path = ?`)
        .run(projectPath, filePath);

      this.insertNodesInTransaction(nodes);
      this.insertEdgesInTransaction(edges);
      this.resolveEdgesInTransaction(projectPath, [...affectedNames]);
    });
  }

  deleteByFile(projectPath: string, filePath: string): void {
    withImmediate(this.db, () => {
      const affectedNames = (this.db
        .prepare(`SELECT DISTINCT symbol_name FROM graph_nodes WHERE project_path = ? AND file_path = ?`)
        .all(projectPath, filePath) as { symbol_name: string }[])
        .map((node) => node.symbol_name);
      // Deleting nodes will trigger cascade delete on graph_edges where source_node_id is node_id
      this.db
        .prepare(`DELETE FROM graph_nodes WHERE project_path = ? AND file_path = ?`)
        .run(projectPath, filePath);
      this.resolveEdgesInTransaction(projectPath, affectedNames);
    });
  }

  deleteByChunkIds(projectPath: string, chunkIds: string[]): void {
    if (chunkIds.length === 0) return;
    const placeholders = chunkIds.map(() => '?').join(', ');
    withImmediate(this.db, () => {
      const affectedNames = (this.db
        .prepare(`SELECT DISTINCT symbol_name FROM graph_nodes WHERE project_path = ? AND chunk_id IN (${placeholders})`)
        .all(projectPath, ...chunkIds) as { symbol_name: string }[])
        .map((node) => node.symbol_name);
      this.db
        .prepare(`DELETE FROM graph_nodes WHERE project_path = ? AND chunk_id IN (${placeholders})`)
        .run(projectPath, ...chunkIds);
      this.resolveEdgesInTransaction(projectPath, affectedNames);
    });
  }

  resolveEdges(projectPath: string): void {
    withImmediate(this.db, () => this.resolveEdgesInTransaction(projectPath));
  }

  private resolveEdgesInTransaction(projectPath: string, targetNames?: string[]): void {
    if (targetNames !== undefined && targetNames.length === 0) return;
    const targetNameFilter = targetNames === undefined
      ? ''
      : ` AND target_node_name IN (${targetNames.map(() => '?').join(', ')})`;
    const params = targetNames === undefined ? [projectPath] : [projectPath, ...targetNames];

    // Recompute previously resolved edges too: adding or removing a matching
    // symbol can make a once-unique name ambiguous or unique again.
    this.db.prepare(
      `UPDATE graph_edges
       SET target_node_id = CASE
         WHEN 1 = (
           SELECT COUNT(*) FROM graph_nodes
           WHERE graph_nodes.project_path = graph_edges.project_path
             AND graph_nodes.symbol_name = graph_edges.target_node_name
         ) THEN (
           SELECT node_id FROM graph_nodes
           WHERE graph_nodes.project_path = graph_edges.project_path
             AND graph_nodes.symbol_name = graph_edges.target_node_name
         )
         ELSE NULL
       END
       WHERE project_path = ?${targetNameFilter}`
    ).run(...params);
  }
}
