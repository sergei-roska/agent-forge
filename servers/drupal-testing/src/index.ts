#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMcpServer,
  parseManifest,
  startServer,
} from '@agent-forge/mcp-core';
import { testingTools } from './tools/testingTools.js';

const currentDirectory = dirname(fileURLToPath(import.meta.url));
const manifest = parseManifest(
  JSON.parse(readFileSync(resolve(currentDirectory, '../server.manifest.json'), 'utf8')),
);

const server = createMcpServer({
  manifest,
  tools: testingTools,
});

startServer(server).catch((error: unknown) => {
  console.error('[drupal-testing] Fatal startup error:', error);
  process.exit(1);
});
