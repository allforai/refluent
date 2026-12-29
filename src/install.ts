import fs from 'node:fs';
import path from 'node:path';
import { dataDir, nowIso, stableNodePath } from './config.js';
import type { DatabaseType } from './db.js';
import { HttpAnalysisClient, analysisClientFor, type EndpointProbe } from './analysis/http.js';
import { getSetting, setSetting } from './settings.js';
import { DEFAULT_AGENT, agentDefinition, type AgentDefinition, type AgentId } from './agents.js';
import { PI_EXTENSION_FILENAME, piExtensionSource } from './pi-extension.js';
import {
  MODEL_ENDPOINT_KEY,
  MODEL_KEY,
  normalizeEndpoint,
  resolveModelConfig,
  sanitizedEndpoint,
  setModelSetting,
} from './model-config.js';

export interface HookStatus {
  installed: boolean;
  loaded: boolean;
}

export interface InstallOptions {
  consent: boolean;
  /** Claude settings file, Codex hooks file, or the Pi extensions directory. */
  settingsPath: string;
  nodePath?: string;
  binPath: string;
  env?: NodeJS.ProcessEnv;
  agent?: AgentId;
}

export interface InstallReport {
  installed: boolean;
  captureEnabled: boolean;
  hookPath: string;
  hookLoaded: boolean;
  hookStatus: HookStatus;
  endpoint: EndpointProbe;
  dataDir: string;
  dataDirWritable: boolean;
  apiKey: ApiKeyStatus;
  messages: string[];
}

/**
 * Whether this shell can see the analysis key, by variable name only. `not_applicable`
 * means no model is configured yet; `not_named` is fine for a keyless local endpoint.
 */
export interface ApiKeyStatus {
  status: 'found' | 'missing' | 'not_named' | 'not_applicable';
  envName: string | null;
}

const SET_MODEL_COMMANDS =
  '`refluent settings set model-endpoint <url>`, `refluent settings set model <id>` and `refluent settings set model-api-key-env <ENV_VAR>`';

export function hookCommands(
  nodePath: string,
  binPath: string,
  agent: AgentId = DEFAULT_AGENT,
): { capture: string; sessionStart: string } {
  const suffix = ` --agent ${agent}`;
  return {
    capture: `${nodePath} ${binPath} hook user-prompt-submit${suffix}`,
    sessionStart: `${nodePath} ${binPath} hook session-start${suffix}`,
  };
}

function readSettingsFile(settingsPath: string): Record<string, unknown> {
  try {
    const raw = fs.readFileSync(settingsPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
  } catch {
    // A missing or unreadable file is created fresh; a malformed file is not
    // silently overwritten with unrelated content, so we return an empty object
    // only after a parse failure of an existing file.
    if (fs.existsSync(settingsPath)) {
      throw new Error(`refusing to overwrite unparseable settings file: ${settingsPath}`);
    }
  }
  return {};
}

function withoutRefluent(entries: unknown): unknown[] {
  if (!Array.isArray(entries)) return [];
  return entries.filter((entry) => !JSON.stringify(entry).includes('refluent'));
}

/**
 * Merges the refluent hook registration into an agent's hook file. The shape is
 * the same for Claude Code (`~/.claude/settings.json`) and Codex
 * (`~/.codex/hooks.json`): `{hooks: {Event: [{hooks: [{type, command}]}]}}`, with
 * the same event names.
 * The original file is copied once to `<settings>.refluent-backup`.
 */
export function writeAgentHookConfig(
  settingsPath: string,
  nodePath: string,
  binPath: string,
  agent: AgentId = DEFAULT_AGENT,
  db?: DatabaseType,
): void {
  const settings = readSettingsFile(settingsPath);
  const commands = hookCommands(nodePath, binPath, agent);
  const backupPath = `${settingsPath}.refluent-backup`;
  if (fs.existsSync(settingsPath) && !fs.existsSync(backupPath)) {
    fs.copyFileSync(settingsPath, backupPath);
  }
  if (db && agent === 'claude-code') restoreLegacyStatusLine(db, settings);
  const hooks = (settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {}) as Record<
    string,
    unknown
  >;
  hooks.UserPromptSubmit = [
    ...withoutRefluent(hooks.UserPromptSubmit),
    { hooks: [{ type: 'command', command: commands.capture }] },
  ];
  hooks.SessionStart = [
    ...withoutRefluent(hooks.SessionStart),
    { hooks: [{ type: 'command', command: commands.sessionStart }] },
  ];
  settings.hooks = hooks;

  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
}

/** Claude Code keeps its own name for the same write, for existing callers and tests. */
export function writeHookConfig(settingsPath: string, nodePath: string, binPath: string): void {
  return writeAgentHookConfig(settingsPath, nodePath, binPath, 'claude-code');
}

export function removeAgentHookConfig(
  settingsPath: string,
  db: DatabaseType,
  agent: AgentId,
): void {
  if (!fs.existsSync(settingsPath)) return;
  const settings = readSettingsFile(settingsPath);
  const hooks = (settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {}) as Record<string, unknown>;
  for (const event of ['UserPromptSubmit', 'SessionStart']) {
    const kept = withoutRefluent(hooks[event]);
    if (kept.length > 0) hooks[event] = kept;
    else delete hooks[event];
  }
  // A user whose settings had no `hooks` key must get their file back unchanged;
  // writing an empty object would leave a trace of the install behind. Hooks the
  // user already had are preserved above and keep the key alive.
  if (Object.keys(hooks).length > 0) settings.hooks = hooks;
  else delete settings.hooks;
  if (agent === 'claude-code') restoreLegacyStatusLine(db, settings);
  fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
}

// Upgrade only: undo the wrapper written by older Claude Code installations.
function restoreLegacyStatusLine(db: DatabaseType, settings: Record<string, unknown>): void {
  const line = settings.statusLine as { command?: unknown } | undefined;
  if (typeof line?.command !== 'string' ||
      !/(?:^|[\/\s])refluent hook statusline(?: --agent claude-code)?$/.test(line.command)) return;
  const previous = storedWrappedStatusLine(db);
  if (previous) settings.statusLine = previous;
  else delete settings.statusLine;
}

function storedWrappedStatusLine(db: DatabaseType): Record<string, unknown> | null {
  const raw = getSetting(db, 'wrapped_statusline') ?? '';
  try {
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function runUninstall(db: DatabaseType, settingsPath: string, agent: AgentId = DEFAULT_AGENT): string[] {
  if (agentDefinition(agent).capture === 'extension') {
    const removed = removePiExtension(settingsPath);
    setSetting(db, 'hook_installed', 'false');
    setSetting(db, 'hook_seen_at', '');
    return [
      removed ? `Removed the refluent Pi extension from: ${settingsPath}` : `No refluent Pi extension at: ${settingsPath}`,
      'Restart Pi so the extension is unloaded.',
      'Your knowledge points are kept; delete the data directory to remove them.',
    ];
  }
  removeAgentHookConfig(settingsPath, db, agent);
  setSetting(db, 'hook_installed', 'false');
  setSetting(db, 'hook_seen_at', '');
  return [
    `Removed the refluent hooks from: ${settingsPath}`,
    'Your knowledge points are kept; delete the data directory to remove them.',
  ];
}

export function verifyAgentHookConfig(
  settingsPath: string,
  agent: AgentId = DEFAULT_AGENT,
): boolean {
  try {
    const settings = readSettingsFile(settingsPath);
    const json = JSON.stringify(settings);
    return ['user-prompt-submit', 'session-start'].every(name =>
      json.includes(` hook ${name} --agent ${agent}`),
    );
  } catch {
    return false;
  }
}

/** Claude Code keeps its own name for the same check, for existing callers and tests. */
export function verifyHookConfig(settingsPath: string): boolean {
  return verifyAgentHookConfig(settingsPath, 'claude-code');
}

/** The Pi extension refluent owns; Pi loads it from its personal extensions directory. */
export function writePiExtension(extensionsDir: string, nodePath: string, binPath: string): string {
  fs.mkdirSync(extensionsDir, { recursive: true });
  const target = path.join(extensionsDir, PI_EXTENSION_FILENAME);
  fs.writeFileSync(target, piExtensionSource({ nodePath, binPath }), 'utf8');
  return target;
}

export function verifyPiExtension(extensionsDir: string): boolean {
  try {
    const target = path.join(extensionsDir, PI_EXTENSION_FILENAME);
    return fs.readFileSync(target, 'utf8').includes('install --agent pi');
  } catch {
    return false;
  }
}

export function removePiExtension(extensionsDir: string): boolean {
  const target = path.join(extensionsDir, PI_EXTENSION_FILENAME);
  if (!fs.existsSync(target)) return false;
  fs.unlinkSync(target);
  return true;
}

function dataDirWritable(): boolean {
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    const probe = path.join(dataDir(), '.write-probe');
    fs.writeFileSync(probe, 'refluent writability probe', 'utf8');
    const readBack = fs.readFileSync(probe, 'utf8');
    fs.unlinkSync(probe);
    return readBack === 'refluent writability probe';
  } catch {
    return false;
  }
}

export async function probeEndpoint(db: DatabaseType, env: NodeJS.ProcessEnv = process.env): Promise<EndpointProbe> {
  const client = analysisClientFor(db, env);
  if (!(client instanceof HttpAnalysisClient)) {
    return { status: 'not_configured', error: null, checkedAt: nowIso() };
  }
  return client.probe();
}

/**
 * The endpoint and model are not secrets, so install copies them out of the
 * environment into local settings: Claude Code's hooks are children of the
 * agent and never see a variable that only a terminal profile defines. The API
 * key is deliberately not stored.
 */
function persistEnvModelConfig(db: DatabaseType, env: NodeJS.ProcessEnv, messages: string[]): void {
  const envEndpoint = normalizeEndpoint(env.REFLUENT_MODEL_ENDPOINT);
  const envModel = env.REFLUENT_MODEL?.trim();
  let saved = false;
  if (envEndpoint && setModelSetting(db, MODEL_ENDPOINT_KEY, envEndpoint).ok) saved = true;
  if (envModel && setModelSetting(db, MODEL_KEY, envModel).ok) saved = true;
  if (saved) {
    const effective = normalizeEndpoint(getSetting(db, MODEL_ENDPOINT_KEY));
    messages.push(
      `Saved the analysis endpoint and model locally (${sanitizedEndpoint(effective)}), so hooks do not depend on your shell profile.`,
    );
  }
}

/**
 * A key that only this shell can see is not visible to the hook. Naming a
 * variable does not move a value between environments: `model-api-key-env`
 * only chooses *which* variable the hook looks up, so the guidance is to name
 * one the agent already passes to its hooks.
 */
function describeKeyVisibility(db: DatabaseType, env: NodeJS.ProcessEnv, messages: string[]): void {
  const resolved = resolveModelConfig(db, env);
  if (!resolved.env) return;
  if (!resolved.env.apiKey) {
    if (resolved.apiKeyEnvNameConfigured) {
      messages.push(
        `model-api-key-env names ${resolved.apiKeyEnvNameConfigured}, which is not set in this shell. Hooks read it from the agent's environment, so confirm it there (this shell proves nothing either way).`,
      );
    } else {
      messages.push(
        'No analysis API key is reachable from this shell: name a variable that Claude Code passes to its hooks, e.g. `refluent settings set model-api-key-env OPENROUTER_API_KEY`.',
      );
    }
    return;
  }
  if (resolved.apiKeyEnvName === 'REFLUENT_MODEL_API_KEY') {
    messages.push(
      'The API key came from REFLUENT_MODEL_API_KEY in this shell only. Hooks inherit the agent\'s environment, not this shell: name a variable the agent already has, e.g. `refluent settings set model-api-key-env OPENROUTER_API_KEY`.',
    );
  }
}

export function recordEndpointProbe(db: DatabaseType, probe: EndpointProbe): void {
  setSetting(db, 'endpoint_status', probe.status);
  setSetting(db, 'endpoint_checked_at', probe.checkedAt);
  setSetting(db, 'endpoint_error', probe.error ?? '');
}

/**
 * First-run setup. A declined consent neither writes hooks nor leaves a
 * half-enabled capture state. A one-time real probe decides endpoint readiness.
 */
export async function runInstall(db: DatabaseType, options: InstallOptions): Promise<InstallReport> {
  const messages: string[] = [];
  const writable = dataDirWritable();
  const endpointEnv = options.env ?? process.env;

  if (!writable) {
    setSetting(db, 'hook_installed', 'false');
    messages.push(`The local data directory is not writable: ${dataDir()}`);
    messages.push('Installation stopped without writing any hook.');
    return {
      installed: false,
      captureEnabled: false,
      hookPath: options.settingsPath,
      hookLoaded: false,
      hookStatus: { installed: false, loaded: false },
      endpoint: { status: 'not_configured', error: null, checkedAt: nowIso() },
      dataDir: dataDir(),
      dataDirWritable: false,
      apiKey: { status: 'not_applicable', envName: null },
      messages,
    };
  }
  messages.push(`Local data directory is writable: ${dataDir()}`);

  if (!options.consent) {
    setSetting(db, 'hook_installed', 'false');
    messages.push('Hook installation was declined. Capture is not enabled and nothing is recorded.');
    messages.push('Re-run `refluent install` any time to authorize.');
    return {
      installed: false,
      captureEnabled: false,
      hookPath: options.settingsPath,
      hookLoaded: false,
      hookStatus: { installed: false, loaded: false },
      endpoint: { status: 'not_configured', error: null, checkedAt: nowIso() },
      dataDir: dataDir(),
      dataDirWritable: true,
      apiKey: { status: 'not_applicable', envName: null },
      messages,
    };
  }

  const agent = options.agent ?? DEFAULT_AGENT;
  const definition = agentDefinition(agent);
  const nodePath = options.nodePath ?? stableNodePath();

  let registered: boolean;
  if (definition.capture === 'extension') {
    const written = writePiExtension(options.settingsPath, nodePath, options.binPath);
    registered = verifyPiExtension(options.settingsPath);
    messages.push(`Wrote the Pi extension to: ${written}`);
    messages.push('Restart Pi to load the capture extension.');
  } else {
    writeAgentHookConfig(options.settingsPath, nodePath, options.binPath, agent, db);
    registered = verifyAgentHookConfig(options.settingsPath, agent);
    messages.push(`Wrote the UserPromptSubmit and SessionStart hooks to: ${options.settingsPath}`);
    if (agent === 'codex') {
      messages.push(
        'Codex runs only hooks it has trusted: the first time it sees this one it asks you to approve it, and `codex exec` needs that approval too (or --dangerously-bypass-hook-trust in automation).',
      );
    }
  }
  setSetting(db, 'hook_installed', registered ? 'true' : 'false');
  const loaded = (getSetting(db, 'hook_seen_at') ?? '') !== '';
  if (!loaded) {
    messages.push(`${definition.label} has not run the hook yet: send any message there, then run \`refluent settings\` to confirm.`);
  }
  messages.push('Only your outgoing messages are captured; agent replies, code and logs are never captured.');

  persistEnvModelConfig(db, endpointEnv, messages);

  const endpoint = await probeEndpoint(db, endpointEnv);
  recordEndpointProbe(db, endpoint);
  if (endpoint.status === 'ready') {
    messages.push('Analysis endpoint probe succeeded: ready.');
  } else if (endpoint.status === 'not_configured') {
    messages.push(`Analysis model is not configured. Set it with ${SET_MODEL_COMMANDS}.`);
    messages.push('Capture stays enabled but no suggestions will be produced until it is configured.');
  } else {
    messages.push(`Analysis endpoint is unreachable: ${endpoint.error ?? 'unknown error'}`);
    messages.push('Capture stays enabled but no suggestions will be produced until it works.');
  }
  describeKeyVisibility(db, endpointEnv, messages);
  return {
    installed: registered,
    captureEnabled: registered,
    hookPath: options.settingsPath,
    hookLoaded: loaded,
    hookStatus: { installed: registered, loaded },
    endpoint,
    dataDir: dataDir(),
    dataDirWritable: true,
    apiKey: apiKeyStatus(db, endpointEnv),
    messages,
  };
}

function apiKeyStatus(db: DatabaseType, env: NodeJS.ProcessEnv): ApiKeyStatus {
  const resolved = resolveModelConfig(db, env);
  if (!resolved.env) return { status: 'not_applicable', envName: null };
  if (resolved.env.apiKey) return { status: 'found', envName: resolved.apiKeyEnvName };
  if (resolved.apiKeyEnvNameConfigured) return { status: 'missing', envName: resolved.apiKeyEnvNameConfigured };
  return { status: 'not_named', envName: null };
}

/**
 * The closing `api key` and `next` lines of `refluent install`. The first suggestion is
 * promised only when the endpoint answered and the key is visible, so a summary that ends
 * well never hides a key the hook cannot read.
 */
export function installSummary(report: InstallReport, definition: AgentDefinition): string[] {
  if (!report.installed || report.endpoint.status !== 'ready') return [];
  const firstSuggestion = `run \`refluent overlay install\` if needed, then send your next message in ${definition.label} to see the first suggestion.`;
  const { status, envName } = report.apiKey;
  if (status === 'missing') {
    return [
      `  api key        : env ${envName} is not set in this shell`,
      `  next           : make sure ${envName} is set where ${definition.label} runs, then restart ${definition.label}.`,
    ];
  }
  if (status === 'not_named') {
    return [
      '  api key        : none (fine for a local endpoint)',
      `  next           : ${firstSuggestion} If the endpoint needs a key, first run \`refluent settings set model-api-key-env <ENV_VAR>\`.`,
    ];
  }
  return [`  api key        : ${envName ? 'read from env ' + envName : 'macOS Keychain'}`, `  next           : ${firstSuggestion}`];
}