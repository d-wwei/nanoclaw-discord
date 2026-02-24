/**
 * Native Runner for NanoClaw (No Docker required)
 * Runs agents directly on the host without container isolation.
 * WARNING: This is less secure than containerized execution.
 * Only use this in trusted environments.
 */
import { ChildProcess, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';

import {
  CONTAINER_MAX_OUTPUT_SIZE,
  DATA_DIR,
  GROUPS_DIR,
  TIMEZONE,
} from './config.js';
import { readEnvFile } from './env.js';
import { resolveGroupFolderPath, resolveGroupIpcPath } from './group-folder.js';
import { logger } from './logger.js';
import { RegisteredGroup } from './types.js';

const OUTPUT_START_MARKER = '---NANOCLAW_OUTPUT_START---';
const OUTPUT_END_MARKER = '---NANOCLAW_OUTPUT_END---';

export interface ContainerInput {
  prompt: string;
  sessionId?: string;
  groupFolder: string;
  chatJid: string;
  isMain: boolean;
  isScheduledTask?: boolean;
  assistantName?: string;
  secrets?: Record<string, string>;
}

export interface ContainerOutput {
  status: 'success' | 'error';
  result: string | null;
  newSessionId?: string;
  error?: string;
}

function readSecrets(): Record<string, string> {
  return readEnvFile(['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL']);
}

export async function runNativeAgent(
  group: RegisteredGroup,
  input: ContainerInput,
  onProcess: (proc: ChildProcess) => void,
  onOutput?: (output: ContainerOutput) => Promise<void>,
): Promise<ContainerOutput> {
  const startTime = Date.now();

  const groupDir = resolveGroupFolderPath(group.folder);
  fs.mkdirSync(groupDir, { recursive: true });

  const secrets = readSecrets();
  const env = { ...process.env };

  // Set timezone
  env.TZ = TIMEZONE;

  // Set Anthropic API environment variables
  if (secrets.ANTHROPIC_API_KEY) {
    env.ANTHROPIC_API_KEY = secrets.ANTHROPIC_API_KEY;
  }
  if (secrets.ANTHROPIC_BASE_URL) {
    env.ANTHROPIC_BASE_URL = secrets.ANTHROPIC_BASE_URL;
  }
  if (secrets.ANTHROPIC_MODEL) {
    env.ANTHROPIC_MODEL = secrets.ANTHROPIC_MODEL;
  }

  // Unset CLAUDECODE to allow nested Claude Code sessions
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;

  // Enable agent teams
  env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = '1';
  env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD = '1';
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '0';

  // Set working directory
  const workDir = groupDir;
  fs.mkdirSync(workDir, { recursive: true });

  logger.info(
    {
      group: group.name,
      workDir,
      isMain: input.isMain,
    },
    'Spawning native agent',
  );

  const logsDir = path.join(groupDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  return new Promise((resolve) => {
    // Build claude command with prompt
    const claudeArgs = ['--continue', '--dangerously-skip-permissions'];

    const agent = spawn('claude', claudeArgs, {
      cwd: workDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    onProcess(agent);

    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;

    // Send prompt to stdin
    const promptMessage = input.isScheduledTask
      ? `[Scheduled Task] ${input.prompt}`
      : input.prompt;

    agent.stdin.write(promptMessage + '\n');
    agent.stdin.end();

    let newSessionId: string | undefined;
    let hadStreamingOutput = false;

    const outputChain = Promise.resolve();

    agent.stdout.on('data', (data) => {
      const chunk = data.toString();

      if (!stdoutTruncated) {
        const remaining = CONTAINER_MAX_OUTPUT_SIZE - stdout.length;
        if (chunk.length > remaining) {
          stdout += chunk.slice(0, remaining);
          stdoutTruncated = true;
        } else {
          stdout += chunk;
        }
      }

      // Parse output markers
      if (onOutput) {
        const startIdx = chunk.indexOf(OUTPUT_START_MARKER);
        const endIdx = chunk.indexOf(OUTPUT_END_MARKER);
        if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
          try {
            const jsonStr = chunk.slice(startIdx + OUTPUT_START_MARKER.length, endIdx).trim();
            const parsed: ContainerOutput = JSON.parse(jsonStr);
            if (parsed.newSessionId) {
              newSessionId = parsed.newSessionId;
            }
            hadStreamingOutput = true;
            outputChain.then(() => onOutput(parsed));
          } catch (err) {
            logger.warn({ group: group.name, error: err }, 'Failed to parse output chunk');
          }
        }
      }
    });

    agent.stderr.on('data', (data) => {
      const chunk = data.toString();
      const lines = chunk.trim().split('\n');
      for (const line of lines) {
        if (line) logger.debug({ agent: group.folder }, line);
      }
      if (!stderrTruncated) {
        const remaining = CONTAINER_MAX_OUTPUT_SIZE - stderr.length;
        if (chunk.length > remaining) {
          stderr += chunk.slice(0, remaining);
          stderrTruncated = true;
        } else {
          stderr += chunk;
        }
      }
    });

    agent.on('close', (code) => {
      const duration = Date.now() - startTime;

      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const logFile = path.join(logsDir, `agent-${timestamp}.log`);

      const logLines = [
        `=== Native Agent Run Log ===`,
        `Timestamp: ${new Date().toISOString()}`,
        `Group: ${group.name}`,
        `Duration: ${duration}ms`,
        `Exit Code: ${code}`,
        ``,
      ];

      if (code !== 0) {
        logLines.push(
          `=== Stderr ===`,
          stderr,
          ``,
        );
      } else {
        // Success: use stdout as the result
        logLines.push(
          `=== Stdout (first 500 chars) ===`,
          stdout.slice(0, 500),
          ``,
        );
      }

      fs.writeFileSync(logFile, logLines.join('\n'));
      logger.debug({ logFile }, 'Agent log written');

      if (code !== 0) {
        logger.error(
          { group: group.name, code, duration, stderr },
          'Native agent exited with error',
        );
        resolve({
          status: 'error',
          result: null,
          error: `Agent exited with code ${code}`,
        });
        return;
      }

      logger.info(
        { group: group.name, duration, newSessionId, stdoutLength: stdout.length },
        'Native agent completed',
      );

      // Use stdout as the result
      resolve({
        status: 'success',
        result: stdout.trim() || null,
        newSessionId,
      });
    });

    agent.on('error', (err) => {
      logger.error({ group: group.name, error: err }, 'Native agent spawn error');
      resolve({
        status: 'error',
        result: null,
        error: `Agent spawn error: ${err.message}. Make sure 'claude' CLI is installed and in PATH.`,
      });
    });
  });
}

// Re-export other functions that don't need container-specific code
export function writeTasksSnapshot(
  groupFolder: string,
  isMain: boolean,
  tasks: Array<{
    id: string;
    groupFolder: string;
    prompt: string;
    schedule_type: string;
    schedule_value: string;
    status: string;
    next_run: string | null;
  }>,
): void {
  const groupIpcDir = resolveGroupIpcPath(groupFolder);
  fs.mkdirSync(groupIpcDir, { recursive: true });

  const filteredTasks = isMain
    ? tasks
    : tasks.filter((t) => t.groupFolder === groupFolder);

  const tasksFile = path.join(groupIpcDir, 'current_tasks.json');
  fs.writeFileSync(tasksFile, JSON.stringify(filteredTasks, null, 2));
}

export interface AvailableGroup {
  jid: string;
  name: string;
  lastActivity: string;
  isRegistered: boolean;
}

export function writeGroupsSnapshot(
  groupFolder: string,
  isMain: boolean,
  groups: AvailableGroup[],
  registeredJids: Set<string>,
): void {
  const groupIpcDir = resolveGroupIpcPath(groupFolder);
  fs.mkdirSync(groupIpcDir, { recursive: true });

  const visibleGroups = isMain ? groups : [];

  const groupsFile = path.join(groupIpcDir, 'available_groups.json');
  fs.writeFileSync(
    groupsFile,
    JSON.stringify(
      {
        groups: visibleGroups,
        lastSync: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
}
