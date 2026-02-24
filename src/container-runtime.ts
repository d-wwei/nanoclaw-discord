/**
 * Container runtime abstraction for NanoClaw.
 * All runtime-specific logic lives here so swapping runtimes means changing one file.
 */
import { execSync } from 'child_process';

import { logger } from './logger.js';

/** The container runtime binary name. Set to 'native' to run without containers. */
export const CONTAINER_RUNTIME_BIN = process.env.NATIVE_MODE === '1' ? 'native' : 'docker';

/** Returns CLI args for a readonly bind mount. */
export function readonlyMountArgs(hostPath: string, containerPath: string): string[] {
  return ['-v', `${hostPath}:${containerPath}:ro`];
}

/** Returns the shell command to stop a container by name. */
export function stopContainer(name: string): string {
  if (CONTAINER_RUNTIME_BIN === 'native') {
    return ''; // No-op for native mode
  }
  return `${CONTAINER_RUNTIME_BIN} stop ${name}`;
}

/**
 * Ensure the container runtime is running, starting it if needed.
 * In native mode, this checks if claude CLI is available.
 */
export function ensureContainerRuntimeRunning(): void {
  if (CONTAINER_RUNTIME_BIN === 'native') {
    // Native mode: check if claude CLI is available
    try {
      execSync('claude --version', { stdio: 'pipe', timeout: 10000 });
      logger.debug('Claude CLI is available (native mode)');
      return;
    } catch (err) {
      logger.error({ err }, 'Claude CLI not found');
      console.error(
        '\n╔════════════════════════════════════════════════════════════════╗',
        '║  FATAL: Claude CLI not found                                   ║',
        '║                                                                ║',
        '║  Native mode requires claude CLI to be installed.             ║',
        '║                                                                ║',
        '║  To fix:                                                       ║',
        '║  1. Install: npm install -g @anthropic-ai/claude-code         ║',
        '║  2. Authenticate: claude                                       ║',
        '║  3. Run NanoClaw again                                         ║',
        '╚════════════════════════════════════════════════════════════════╝\n',
      );
      throw new Error('Claude CLI is required for native mode but not found');
    }
  }

  // Docker mode
  try {
    execSync('docker info', { stdio: 'pipe', timeout: 10000 });
    logger.debug('Docker runtime is running');
  } catch (err) {
    logger.error({ err }, 'Failed to reach Docker runtime');
    console.error(
      '\n╔════════════════════════════════════════════════════════════════╗',
      '║  FATAL: Docker runtime failed to start                         ║',
      '║                                                                ║',
      '║  Agents cannot run without a container runtime. To fix:        ║',
      '║  1. Ensure Docker is installed and running                     ║',
      '║  2. Run: docker info                                           ║',
      '║  3. Or use native mode: export NATIVE_MODE=1                   ║',
      '║  4. Restart NanoClaw                                           ║',
      '╚════════════════════════════════════════════════════════════════╝\n',
    );
    throw new Error('Container runtime is required but failed to start');
  }
}

/** Kill orphaned NanoClaw containers from previous runs. */
export function cleanupOrphans(): void {
  if (CONTAINER_RUNTIME_BIN === 'native') {
    return; // No containers to clean up in native mode
  }
  try {
    const output = execSync(
      `${CONTAINER_RUNTIME_BIN} ps --filter name=nanoclaw- --format '{{.Names}}'`,
      { stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf-8' },
    );
    const orphans = output.trim().split('\n').filter(Boolean);
    for (const name of orphans) {
      try {
        execSync(stopContainer(name), { stdio: 'pipe' });
      } catch { /* already stopped */ }
    }
    if (orphans.length > 0) {
      logger.info({ count: orphans.length, names: orphans }, 'Stopped orphaned containers');
    }
  } catch (err) {
    logger.warn({ err }, 'Failed to clean up orphaned containers');
  }
}
