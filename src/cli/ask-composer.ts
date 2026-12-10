import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { DecisionFormField } from "../adapters/types";
import { FREEFORM_OPTION } from "../decision-bot/mailbox";
import { runDecisionModel, type DecisionModelResult } from "../decision-bot/runner";

export interface AskModelConfig {
  readonly enabled: boolean;
  readonly model: string;
  readonly timeoutMs: number;
  readonly configPath: string;
}

export const DEFAULT_ASK_MODEL_TIMEOUT_MS = 12_000;
const MIN_ASK_MODEL_TIMEOUT_MS = 2_000;
const MAX_ASK_MODEL_TIMEOUT_MS = 60_000;

export function resolveOverloadConfigPath(stateDir?: string): string {
  const base = stateDir?.trim() || process.env.OVERLOAD_STATE_DIR?.trim() || join(homedir(), ".overload");
  return join(base, "config.json");
}

export function loadAskModelConfig(options?: {
  stateDir?: string;
  configPath?: string;
  env?: Record<string, string | undefined>;
}): AskModelConfig {
  const env = options?.env ?? process.env;
  const configPath = options?.configPath?.trim() || resolveOverloadConfigPath(options?.stateDir);
  let block: Record<string, unknown> = {};
  let routingRoutineModel = "";

  try {
    if (existsSync(configPath)) {
      const root = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
      if (root && typeof root === "object" && !Array.isArray(root)) {
        if (root.ask && typeof root.ask === "object" && !Array.isArray(root.ask)) {
          block = root.ask as Record<string, unknown>;
        }
        const routing = root.routing as { routine?: { model?: unknown } } | undefined;
        if (typeof routing?.routine?.model === "string" && routing.routine.model.trim()) {
          routingRoutineModel = routing.routine.model.trim();
        }
      }
    }
  } catch {
    // Missing or unreadable config falls back to defaults.
  }

  const envModel = env.OVERLOAD_ASK_MODEL?.trim() || env.OVERLOAD_ROUTINE_MODEL?.trim() || "";
  const cfgModel = typeof block.model === "string" ? block.model.trim() : "";
  const model = envModel || cfgModel || routingRoutineModel;
  const enabled = typeof block.enabled === "boolean" ? block.enabled : true;
  const rawTimeout = block.timeout_ms;
  const timeoutMs =
    typeof rawTimeout === "number" &&
    Number.isInteger(rawTimeout) &&
    rawTimeout >= MIN_ASK_MODEL_TIMEOUT_MS &&
    rawTimeout <= MAX_ASK_MODEL_TIMEOUT_MS
      ? rawTimeout
      : DEFAULT_ASK_MODEL_TIMEOUT_MS;

  return { enabled, model, timeoutMs, configPath };
}

export function saveAskModelConfig(
  update: { enabled?: boolean; model?: string; timeoutMs?: number },
  options?: { stateDir?: string; configPath?: string },
): AskModelConfig {
  const configPath = options?.configPath?.trim() || resolveOverloadConfigPath(options?.stateDir);
  let root: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      root = { ...(parsed as Record<string, unknown>) };
    }
  }

  const prev =
    root.ask && typeof root.ask === "object" && !Array.isArray(root.ask)
      ? (root.ask as Record<string, unknown>)
      : {};

  const nextEnabled =
    typeof update.enabled === "boolean"
      ? update.enabled
      : typeof prev.enabled === "boolean"
        ? prev.enabled
        : true;
  const nextModel =
    typeof update.model === "string"
      ? update.model.trim()
      : typeof prev.model === "string"
        ? prev.model.trim()
        : "";
  if (nextModel.length > 160 || /[\r\n\0]/.test(nextModel)) {
    throw new Error("Invalid ask model name");
  }
  const rawTimeout =
    update.timeoutMs !== undefined
      ? update.timeoutMs
      : typeof prev.timeout_ms === "number"
        ? prev.timeout_ms
        : DEFAULT_ASK_MODEL_TIMEOUT_MS;
  if (
    !Number.isInteger(rawTimeout) ||
    rawTimeout < MIN_ASK_MODEL_TIMEOUT_MS ||
    rawTimeout > MAX_ASK_MODEL_TIMEOUT_MS
  ) {
    throw new Error(`timeout_ms must be an integer between ${MIN_ASK_MODEL_TIMEOUT_MS} and ${MAX_ASK_MODEL_TIMEOUT_MS}`);
  }

  root.ask = {
    enabled: nextEnabled,
    model: nextModel,
    timeout_ms: rawTimeout,
  };

  const dir = dirname(configPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.${basename(configPath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(root, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, configPath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
    throw err;
  }

  return { enabled: nextEnabled, model: nextModel, timeoutMs: rawTimeout, configPath };
}

export interface ComposedAskSpec {
  readonly title: string;
  readonly prompt: string;
  readonly mode: "input" | "choice" | "form";
  readonly options: string[];
  readonly formFields?: DecisionFormField[];
}

export type AskComposerRunner = (options: {
  model: string;
  prompt: string;
  systemPrompt: string;
  timeoutMs: number;
  maxOutputBytes: number;
  thinking?: "off" | "minimal" | "low" | "medium" | "high";
}) => Promise<DecisionModelResult>;

const ASK_COMPOSER_SYSTEM_PROMPT = `You compile a caller's natural-language ask intent into a clean Feishu CardKit 2.0 specification for the human owner.
Output ONLY one valid JSON object (no markdown prose outside JSON).

Rules:
1. Preserve the user's exact meaning and facts. Strip meta-phrasing like "帮我问下老板" / "ask the owner".
2. Choose the best human interaction mode:
   - "choice": when the intent asks for a single discrete choice (e.g. "选 1-8", "发还是不发", "staging 或 prod"). Put ALL concrete options in "options" (expand explicit small ranges like "1-8" into ["1","2","3","4","5","6","7","8"], max 30 items).
   - "form": when the intent asks 2+ distinct questions or combines a choice with a text input (e.g. "问要不要发版，如果要发顺便确认回滚窗口"). Provide 1-4 items in "fields".
   - "input": for open-ended questions or freeform replies.
3. Keep "title" concise (<= 30 Chinese chars or <= 60 ASCII chars) and "question" clear and direct in the caller's language.
4. Never invent facts, risks, or extra options the caller did not imply.

JSON schema:
{
  "title": "short card title",
  "question": "clear question shown to owner",
  "mode": "input" | "choice" | "form",
  "options": ["opt1", "opt2"],
  "fields": [
    { "name": "snake_case_id", "label": "field label", "kind": "input" | "select" | "multi_select", "options": ["..."], "required": true }
  ]
}`;

function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*\n([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function cleanOptions(raw: unknown, max = 30): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const str = typeof item === "string" || typeof item === "number" ? String(item).trim() : "";
    if (!str || seen.has(str)) continue;
    seen.add(str);
    out.push(str.slice(0, 80));
    if (out.length >= max) break;
  }
  return out;
}

function cleanFields(raw: unknown): DecisionFormField[] {
  if (!Array.isArray(raw)) return [];
  const out: DecisionFormField[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length && out.length < 4; i++) {
    const row = raw[i];
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const rec = row as Record<string, unknown>;
    const rawKind = typeof rec.kind === "string" ? rec.kind.trim().toLowerCase() : "input";
    const kind: DecisionFormField["kind"] =
      rawKind === "select" || rawKind === "single_select"
        ? "select"
        : rawKind === "multi_select"
          ? "multi_select"
          : "input";
    const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim().slice(0, 60) : `字段 ${i + 1}`;
    const rawName = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : `field_${i + 1}`;
    const safeName = rawName.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 32) || `field_${i + 1}`;
    if (seen.has(safeName)) continue;
    seen.add(safeName);
    const options = kind === "input" ? undefined : cleanOptions(rec.options, 30);
    if (kind !== "input" && (!options || options.length === 0)) continue;
    out.push({
      name: safeName,
      label,
      kind,
      ...(options ? { options } : {}),
      ...(typeof rec.placeholder === "string" && rec.placeholder.trim()
        ? { placeholder: rec.placeholder.trim().slice(0, 80) }
        : {}),
      required: typeof rec.required === "boolean" ? rec.required : true,
    });
  }
  return out;
}

export function parseComposedAskOutput(text: string): ComposedAskSpec | null {
  const obj = extractJsonObject(text);
  if (!obj) return null;
  const question = typeof obj.question === "string" ? obj.question.trim() : "";
  const title = typeof obj.title === "string" && obj.title.trim() ? obj.title.trim().slice(0, 100) : question.slice(0, 80);
  if (!question || !title) return null;

  const rawMode = typeof obj.mode === "string" ? obj.mode.trim().toLowerCase() : "input";
  const options = cleanOptions(obj.options);
  const fields = cleanFields(obj.fields);

  if (rawMode === "form" && fields.length > 0) {
    return { title, prompt: question, mode: "form", options: [], formFields: fields };
  }
  if (rawMode === "choice" && options.length > 0) {
    return { title, prompt: question, mode: "choice", options };
  }
  if (fields.length > 1) {
    return { title, prompt: question, mode: "form", options: [], formFields: fields };
  }
  if (options.length > 0) {
    return { title, prompt: question, mode: "choice", options };
  }
  return { title, prompt: question, mode: "input", options: [] };
}

export async function composeAskCardWithModel(params: {
  prompt: string;
  context?: string;
  config: AskModelConfig;
  runModel?: AskComposerRunner;
}): Promise<ComposedAskSpec | null> {
  if (!params.config.enabled) return null;
  const runner = params.runModel ?? runDecisionModel;
  const userInput = params.context
    ? `Caller intent:\n${params.prompt}\n\nExtra context (reference only):\n${params.context.slice(0, 2000)}`
    : `Caller intent:\n${params.prompt}`;
  try {
    const res = await runner({
      model: params.config.model,
      prompt: userInput,
      systemPrompt: ASK_COMPOSER_SYSTEM_PROMPT,
      timeoutMs: params.config.timeoutMs,
      maxOutputBytes: 32_768,
      thinking: "off",
    });
    if (!res.ok) return null;
    return parseComposedAskOutput(res.text);
  } catch {
    return null;
  }
}

export interface ResolvedAskCardLayout {
  readonly title: string;
  readonly prompt: string;
  readonly requestMethod: "input" | "select";
  readonly formFields?: DecisionFormField[];
  readonly targetOptions: string[];
  readonly cardOptions: string[];
  readonly recommendation: string | null;
}

function defaultShortTitle(prompt: string, explicitTitle?: string): string {
  if (explicitTitle?.trim()) return explicitTitle.trim().replace(/\s+/g, " ").slice(0, 100);
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? prompt.trim();
  return firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine;
}

export function resolveAskCardLayout(params: {
  rawPrompt: string;
  explicitTitle?: string;
  explicitOptions: readonly string[];
  composed?: ComposedAskSpec | null;
}): ResolvedAskCardLayout {
  const { rawPrompt, explicitTitle, explicitOptions, composed } = params;
  const effectivePrompt = composed?.prompt || rawPrompt;
  const title = explicitTitle?.trim()
    ? defaultShortTitle(rawPrompt, explicitTitle)
    : (composed?.title || defaultShortTitle(rawPrompt));

  if (explicitOptions.length === 0 && composed?.mode === "form" && composed.formFields?.length) {
    return {
      title,
      prompt: effectivePrompt,
      requestMethod: "input",
      formFields: composed.formFields,
      targetOptions: [FREEFORM_OPTION],
      cardOptions: [FREEFORM_OPTION],
      recommendation: null,
    };
  }

  const effectiveOptions =
    explicitOptions.length > 0
      ? [...explicitOptions]
      : composed?.mode === "choice" && composed.options.length > 0
        ? [...composed.options]
        : [];

  if (effectiveOptions.length > 0) {
    const useDropdownForm = effectiveOptions.length > 4 || effectiveOptions.length === 1;
    return {
      title,
      prompt: effectivePrompt,
      requestMethod: "select",
      ...(useDropdownForm
        ? {
            formFields: [
              {
                name: "answer",
                label: "请选择",
                kind: "select" as const,
                options: [...effectiveOptions],
                required: true,
              },
            ],
          }
        : {}),
      targetOptions: [...effectiveOptions, FREEFORM_OPTION],
      cardOptions: [...effectiveOptions],
      recommendation: effectiveOptions[0] ?? null,
    };
  }

  return {
    title,
    prompt: effectivePrompt,
    requestMethod: "input",
    targetOptions: [FREEFORM_OPTION],
    cardOptions: [FREEFORM_OPTION],
    recommendation: null,
  };
}
