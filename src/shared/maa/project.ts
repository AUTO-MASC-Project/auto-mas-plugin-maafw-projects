import { open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { getNodeValue, parseTree, printParseErrorCode } from 'jsonc-parser';
import type { ParseError } from 'jsonc-parser';
import { hotkeyPlaceholders, hotkeyValues, resolveHotkey } from './hotkey.ts';
import { withinProject } from './path-scope.ts';
import { isSecretToken } from './secrets.ts';
import type { MaaTaskQueueItem } from './task-queue.ts';

export type MaaOptionValue = string | boolean | string[] | Record<string, string>;

export type MaaRunInput = {
  projectPath: string;
  controller?: string;
  resource?: string;
  preset?: string;
  tasks?: string[];
  taskQueue?: MaaTaskQueueItem[];
  options?: Record<string, MaaOptionValue>;
  requiredOptions?: string[];
  adbPath?: string;
  address?: string;
  adbServerPort?: number;
  agentPython?: string;
  agentNodeRoot?: string;
  nativePython?: string;
  nativeLibraries?: string;
  windowHandle?: number;
  /** Drop stale tasks and option values with a warning instead of failing. Used for real runs, not for saving. */
  lenient?: boolean;
  /** Minutes one task may run, 0 for no limit, and per task name overrides. The original defaults to 45. */
  taskTimeLimit?: number;
  taskTimeLimits?: Record<string, number>;
  /** Entries whose failure ends the round, and entries whose failure is not counted. */
  abortEntries?: string[];
  nonFatalEntries?: string[];
  /** ADB capture and input method masks, and Win32 method names, overriding what the project or discovery gives. */
  adbScreencap?: number;
  adbInput?: number;
  win32Screencap?: string;
  win32Mouse?: string;
  win32Keyboard?: string;
};

type JsonObject = Record<string, unknown>;
type Filter = { controller?: string[]; resource?: string[] };
type Named = JsonObject & { name: string };
type Controller = Named & { type: string; attach_resource_path?: string[]; option?: string[] };
type Resource = Named & Filter & { path: string[]; option?: string[] };
type Task = Named & Filter & { entry: string; option?: string[]; origin?: string };
type Option = JsonObject & Filter;
type Agent = { executable: string; args: string[]; identifier?: string };
type Pretask = Agent & Filter & { name?: string; option?: string[] };
type PresetItem = { name: string; enabled: boolean; option?: JsonObject };
type Preset = Named & Filter & { task: PresetItem[]; pretask?: PresetItem[] };
type Selection = { controller: Controller; resource: Resource };
type ReadOptions = { confined?: boolean };
type Warn = (message: string) => void;

type Project = {
  path: string;
  directory: string;
  name: string;
  label: string;
  version?: string;
  github?: string;
  controllers: Controller[];
  resources: Resource[];
  tasks: Task[];
  presets: Preset[];
  agents: Agent[];
  pretasks: Pretask[];
  options: Map<string, Option>;
  globalOptions: string[];
  language?: string;
  translate: (value: unknown, fallback?: string) => string | undefined;
  warnings: string[];
};

const clientVersion = '0.3.0';

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function requiredString(value: unknown, field: string): string {
  const result = string(value);
  if (!result) throw new Error(`ProjectInterface ${field} requires a nonempty string.`);
  return result;
}

function stringList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error(`ProjectInterface ${field} must be an array of strings.`);
  }
  return value;
}

function objects(value: unknown, field: string): JsonObject[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`ProjectInterface ${field} must be an array.`);
  return value.map((item, index) => {
    const result = object(item);
    if (!result) throw new Error(`ProjectInterface ${field}[${index}] must be an object.`);
    return result;
  });
}

function namedObjects(value: unknown, field: string): Named[] {
  const seen = new Set<string>();
  return objects(value, field).map((item, index) => {
    const name = requiredString(item.name, `${field}[${index}].name`);
    if (seen.has(name)) throw new Error(`ProjectInterface contains duplicate ${field} name "${name}".`);
    seen.add(name);
    return { ...item, name };
  });
}

/** Tasks may repeat a name. Later copies become "name#2" so a queue can address each of them. */
function uniqueTasks(items: JsonObject[], warnings: string[]): Named[] {
  const seen = new Map<string, number>();
  return items.map((item, index) => {
    const origin = requiredString(item.name, `task[${index}].name`);
    const count = (seen.get(origin) ?? 0) + 1;
    seen.set(origin, count);
    if (count === 1) return { ...item, name: origin };
    const name = `${origin}#${count}`;
    if (count === 2) warnings.push(`ProjectInterface 存在同名任务「${origin}」，后续同名任务以「${origin}#N」区分。`);
    return { ...item, name, origin };
  });
}

function filters(item: JsonObject, field: string): Filter {
  return {
    controller: stringList(item.controller, `${field}.controller`),
    resource: stringList(item.resource, `${field}.resource`),
  };
}

export function supportsController(type: string): boolean {
  return type === 'Adb' || (type === 'Win32' && process.platform === 'win32');
}

async function readInterfaceText(path: string, root?: string): Promise<string> {
  if (!root) return readFile(path, 'utf8');
  if (!withinProject(root, path)) throw new Error(`ProjectInterface file is outside the project directory: ${path}.`);
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 16 * 1024 * 1024) throw new Error(`ProjectInterface file cannot be read: ${path}.`);
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== info.size) throw new Error(`ProjectInterface file changed while reading: ${path}.`);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await file.close();
  }
}

async function readObject(path: string, root?: string): Promise<JsonObject> {
  const contents = (await readInterfaceText(path, root)).replace(/^﻿/, '');
  const errors: ParseError[] = [];
  const parsed = parseTree(contents, errors, { allowTrailingComma: true });
  const first = errors[0];
  if (first) {
    const line = contents.slice(0, first.offset).split(/\r\n|\n|\r/).length;
    throw new Error(`${path}:${line}: ${printParseErrorCode(first.error)}.`);
  }
  const result = object(parsed && getNodeValue(parsed));
  if (!result) throw new Error(`${path}: expected a JSON object.`);
  return result;
}

function projectProcesses(value: unknown, field: 'pretask' | 'agent'): Pretask[] {
  const isAgent = field === 'agent';
  return objects(object(value) ? [value] : value, field).map((item, index) => {
    const location = `${field}[${index}]`;
    const execKey = isAgent ? 'child_exec' : 'exec';
    const argsKey = isAgent ? 'child_args' : 'args';
    return {
      executable: requiredString(item[execKey], `${location}.${execKey}`),
      args: stringList(item[argsKey], `${location}.${argsKey}`) ?? [],
      identifier: isAgent ? string(item.identifier) : undefined,
      name: isAgent ? undefined : string(item.name),
      option: isAgent ? undefined : stringList(item.option, `${location}.option`),
      ...(isAgent ? {} : filters(item, location)),
    };
  });
}

export function projectPath(directory: string, path: string): string {
  return resolve(directory, path.replaceAll('{PROJECT_DIR}', directory));
}

function globPattern(filter: string): RegExp {
  let source = '';
  for (let index = 0; index < filter.length; index++) {
    const char = filter[index];
    if (char === '*' && filter[index + 1] === '*') {
      index += filter[index + 2] === '/' ? 2 : 1;
      source += filter[index] === '/' ? '(?:.*/)?' : '.*';
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

/** scan_select options list the files under scan_dir that match scan_filter (a glob relative to scan_dir). */
async function scanCases(directory: string, key: string, option: Option, warn: Warn): Promise<Named[]> {
  const scanDir = string(option.scan_dir);
  const scanFilter = string(option.scan_filter);
  if (!scanDir || !scanFilter) {
    warn(`scan_select 选项 ${key} 需要非空的 scan_dir 与 scan_filter，已按没有可选项处理。`);
    return [];
  }
  const base = projectPath(directory, scanDir);
  if (!withinProject(directory, base)) {
    warn(`scan_select 选项 ${key} 的 scan_dir 超出项目目录，已忽略。`);
    return [];
  }
  const pattern = globPattern(scanFilter.replaceAll('\\', '/'));
  const found: string[] = [];
  async function walk(folder: string, depth: number) {
    if (depth > 8 || found.length >= 2000) return;
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) await walk(path, depth + 1);
      else if (entry.isFile()) {
        const name = relative(base, path).split(sep).join('/');
        if (pattern.test(name)) found.push(name);
      }
    }
  }
  const info = await stat(base).catch(() => undefined);
  if (!info?.isDirectory()) {
    warn(`scan_select 选项 ${key} 的目录不存在：${scanDir}，已按没有可选项处理。`);
    return [];
  }
  await walk(base, 0);
  return found.sort().map(name => ({ name, label: name }));
}

/** The interface.json of `input`: a project folder or the interface file itself. */
async function locateInterface(input: string): Promise<string> {
  if (!input.trim()) throw new Error('A MaaFramework project directory or interface file is required.');
  const providedPath = resolve(input);
  return (await stat(providedPath)).isDirectory() ? join(providedPath, 'interface.json') : providedPath;
}

/** The main interface document and the fragments it imports, with the canonical path of each file read. */
async function readInterfaces(path: string, root?: string) {
  const directory = dirname(path);
  const mainCanonical = await realpath(path);
  const main = await readObject(mainCanonical, root);
  if (main.interface_version !== 2) throw new Error(`${path}: ProjectInterface version 2 is required.`);

  const fragments = [main];
  const files = [mainCanonical];
  const loaded = new Set([mainCanonical]);
  const visiting = new Set([mainCanonical]);
  async function readFragments(document: JsonObject) {
    for (const relative of stringList(document.import, 'import') ?? []) {
      const file = projectPath(directory, relative);
      const canonical = await realpath(file);
      if (visiting.has(canonical)) throw new Error(`Circular import in ProjectInterface: ${file}.`);
      if (loaded.has(canonical)) continue;
      visiting.add(canonical);
      const fragment = await readObject(canonical, root);
      fragments.push(fragment);
      files.push(canonical);
      await readFragments(fragment);
      visiting.delete(canonical);
      loaded.add(canonical);
    }
  }
  await readFragments(main);
  return { main, fragments, files };
}

function translationFile(directory: string, main: JsonObject) {
  const languages = object(main.languages) ?? {};
  const language = ['zh_cn', 'en_us', ...Object.keys(languages)].find((key) => string(languages[key]));
  return language ? { language, path: projectPath(directory, String(languages[language])) } : undefined;
}

/** The files loadProject reads for `input`: interface.json, its imports and the translation file. Option source caches watch them. */
export async function interfaceFiles(input: string): Promise<string[]> {
  const path = await locateInterface(input);
  const { main, files } = await readInterfaces(path);
  const translation = translationFile(dirname(path), main);
  return [...files, ...(translation ? [translation.path] : [])];
}

export async function loadProject(input: string, options: ReadOptions = {}): Promise<Project> {
  const path = await locateInterface(input);
  const directory = dirname(path);
  const root = options.confined ? await realpath(directory) : undefined;
  const { main, fragments } = await readInterfaces(path, root);

  const warnings: string[] = [];
  const translation = translationFile(directory, main);
  const language = translation?.language;
  let translations: JsonObject = {};
  if (translation) {
    try {
      const file = await realpath(translation.path);
      translations = await readObject(file, root);
    } catch (error) {
      warnings.push(`Could not load the ${translation.language} ProjectInterface translations: ${String(error)}`);
    }
  }
  function translate(value: unknown, fallback?: string) {
    const text = string(value);
    if (!text) return fallback;
    return text.startsWith('$') ? string(translations[text.slice(1)]) ?? fallback ?? text : text;
  }

  const name = requiredString(main.name, 'name');
  const controllers: Controller[] = namedObjects(main.controller, 'controller').map((item) => ({
    ...item,
    type: requiredString(item.type, `controller ${item.name}.type`),
    attach_resource_path: stringList(item.attach_resource_path, `controller ${item.name}.attach_resource_path`),
    option: stringList(item.option, `controller ${item.name}.option`),
  }));
  const resources: Resource[] = namedObjects(main.resource, 'resource').map((item) => ({
    ...item,
    ...filters(item, `resource ${item.name}`),
    path: stringList(item.path, `resource ${item.name}.path`) ?? [],
    option: stringList(item.option, `resource ${item.name}.option`),
  }));
  const tasks: Task[] = uniqueTasks(fragments.flatMap((fragment) => objects(fragment.task, 'task')), warnings).map((item) => ({
    ...item,
    ...filters(item, `task ${item.name}`),
    entry: requiredString(item.entry, `task ${item.name}.entry`),
    option: stringList(item.option, `task ${item.name}.option`),
  }));
  const presets: Preset[] = namedObjects(fragments.flatMap((fragment) => objects(fragment.preset, 'preset')), 'preset').map(item => {
    const path = `preset ${item.name}`;
    function entries(value: unknown, field: string): PresetItem[] {
      return objects(value, field).map((entry, index) => {
        const option = object(entry.option);
        if (entry.option !== undefined && !option) throw new Error(`ProjectInterface ${field}[${index}].option must be an object.`);
        return { name: requiredString(entry.name, `${field}[${index}].name`), enabled: entry.enabled !== false, option };
      });
    }
    return { ...item, ...filters(item, path), task: entries(item.task, `${path}.task`),
      pretask: item.pretask === undefined ? undefined : entries(item.pretask, `${path}.pretask`) };
  });
  const projectOptions = new Map<string, Option>();
  for (const fragment of fragments) {
    if (fragment.option === undefined) continue;
    const entries = object(fragment.option);
    if (!entries) throw new Error('ProjectInterface option must be an object.');
    for (const [key, value] of Object.entries(entries)) {
      const option = object(value);
      if (!option) throw new Error(`ProjectInterface option ${key} must be an object.`);
      projectOptions.set(key, { ...option, ...filters(option, `option ${key}`) });
    }
  }
  const warnOnce: Warn = message => { if (!warnings.includes(message)) warnings.push(message); };
  for (const [key, option] of projectOptions) {
    if (option.type === 'scan_select') option.cases = await scanCases(directory, key, option, warnOnce);
  }
  return {
    path, directory, name, label: translate(main.label, name) ?? name, version: string(main.version), github: string(main.github),
    controllers, resources, tasks, presets, options: projectOptions, language, translate, warnings,
    agents: projectProcesses(main.agent, 'agent'),
    pretasks: fragments.flatMap((fragment) => projectProcesses(fragment.pretask, 'pretask')),
    globalOptions: [...new Set(fragments.flatMap((fragment) => stringList(fragment.global_option, 'global_option') ?? []))],
  };
}

export async function inspectProject(path: string, options?: ReadOptions) {
  const project = await loadProject(path, options);
  const label = (item: Named & { origin?: string }) => project.translate(item.label, item.origin ?? item.name) ?? item.origin ?? item.name;
  const description = (item: JsonObject) => {
    const text = project.translate(item.description);
    return text && text.length > 4000 ? text.slice(0, 4000) : text;
  };
  return {
    interfacePath: project.path,
    projectPath: project.directory,
    interfaceVersion: 2,
    name: project.name,
    label: project.label,
    version: project.version,
    github: project.github,
    controllers: project.controllers.map((item) => ({
      name: item.name, label: label(item), type: item.type, supported: supportsController(item.type), options: item.option,
    })),
    resources: project.resources.map((item) => ({
      name: item.name, label: label(item), controllers: item.controller, options: item.option,
    })),
    tasks: project.tasks.map((item) => ({
      name: item.name, label: label(item), entry: item.entry, defaultCheck: item.default_check === true,
      controllers: item.controller, resources: item.resource, options: item.option,
      description: description(item),
      group: Array.isArray(item.group) ? item.group.filter((entry): entry is string => typeof entry === 'string')
        .map(entry => project.translate(entry, entry) ?? entry) : undefined,
      repeatCount: item.repeatable === true && typeof item.repeat_count === 'number' && Number.isInteger(item.repeat_count)
        ? Math.min(99, Math.max(1, item.repeat_count)) : 1,
    })),
    presets: project.presets.map((item) => ({
      name: item.name, label: label(item), controllers: item.controller, resources: item.resource,
      tasks: item.task.map(({ name, enabled }) => ({ name, enabled })),
    })),
    globalOptions: project.globalOptions,
    options: [...project.options].map(([name, option]) => ({
      name,
      label: label({ ...option, name }),
      type: string(option.type) ?? 'select',
      description: description(option),
      controllers: option.controller,
      resources: option.resource,
      defaultCase: Array.isArray(option.default_case) ? stringList(option.default_case, `option ${name}.default_case`) : string(option.default_case),
      minCount: typeof option.min_count === 'number' ? option.min_count : undefined,
      maxCount: typeof option.max_count === 'number' ? option.max_count : undefined,
      cases: namedObjects(option.cases, `option ${name}.cases`).map((item) => ({
        name: item.name, label: label(item), description: description(item), options: stringList(item.option, `option ${name}.${item.name}.option`),
      })),
      inputs: namedObjects(option.inputs, `option ${name}.inputs`).map((item) => ({
        name: item.name, label: label(item), type: string(item.pipeline_type), description: description(item),
        default: item.password === true ? undefined : string(item.default),
        password: item.password === true, verify: string(item.verify),
        verifyError: string(item.verify_error) ?? string(item.pattern_msg),
        inputType: item.input_type === 'file' || item.input_type === 'directory' ? item.input_type : 'text',
      })),
      hotkeys: Array.isArray(option.hotkeys) ? namedObjects(option.hotkeys, `option ${name}.hotkeys`).map((item) => ({
        name: item.name, label: label(item), default: string(item.default),
      })) : [],
    })),
    agentCount: project.agents.length,
    warnings: project.warnings,
  };
}

function matches(filter: Filter, { controller, resource }: Selection): boolean {
  return (!filter.controller || filter.controller.includes(controller.name)) &&
    (!filter.resource || filter.resource.includes(resource.name));
}

function merge(left: JsonObject, right: JsonObject): JsonObject {
  return Object.fromEntries(new Map([...Object.entries(left), ...Object.entries(right).map(([key, value]): [string, unknown] => {
    const earlier = Object.hasOwn(left, key) ? object(left[key]) : undefined;
    const later = object(value);
    return [key, earlier && later ? merge(earlier, later) : value];
  })]));
}

function pipeline(value: unknown, where: string): JsonObject {
  if (value === undefined) return {};
  const result = object(value);
  if (!result) throw new Error(`ProjectInterface ${where}.pipeline_override must be an object.`);
  return result;
}

function substitute(template: unknown, values: Map<string, string | number | boolean>): unknown {
  if (typeof template === 'string') {
    const whole = /^\{([^{}]+)\}$/.exec(template);
    if (whole && values.has(whole[1])) return values.get(whole[1]);
    return template.replace(/\{([^{}]+)\}/g, (token, key: string) => values.has(key) ? String(values.get(key)) : token);
  }
  if (Array.isArray(template)) return template.map((item) => substitute(item, values));
  const record = object(template);
  return record ? Object.fromEntries(Object.entries(record).map(([key, value]) => [key, substitute(value, values)])) : template;
}

function templateStrings(value: unknown, into = new Set<string>()): Set<string> {
  if (typeof value === 'string') into.add(value);
  else if (Array.isArray(value)) for (const item of value) templateStrings(item, into);
  else for (const item of Object.values(object(value) ?? {})) templateStrings(item, into);
  return into;
}

/** Whole-string placeholders become the typed value, for example a key code. */
function substituteTyped(template: unknown, values: ReadonlyMap<string, number>): unknown {
  if (typeof template === 'string') return values.has(template) ? values.get(template) : template;
  if (Array.isArray(template)) return template.map((item) => substituteTyped(item, values));
  const record = object(template);
  return record ? Object.fromEntries(Object.entries(record).map(([key, value]) => [key, substituteTyped(value, values)])) : template;
}

/** scan_select: a pipeline "attach" entry named after the option, or whose value is "{option}", receives the chosen file. */
function assignAttach(value: unknown, key: string, chosen: string): unknown {
  if (Array.isArray(value)) return value.map(item => assignAttach(item, key, chosen));
  const record = object(value);
  if (!record) return value;
  const copy: JsonObject = Object.fromEntries(Object.entries(record).map(([name, item]) => [name, assignAttach(item, key, chosen)]));
  const attach = object(copy.attach);
  if (attach) {
    const placeholder = `{${key}}`;
    const updated = { ...attach };
    let changed = false;
    for (const [name, item] of Object.entries(attach)) {
      if (name === key || item === placeholder) { updated[name] = chosen; changed = true; }
    }
    if (changed) copy.attach = updated;
  }
  return copy;
}

function inputValues(option: Option, key: string, supplied: unknown) {
  const specified = supplied === undefined ? {} : object(supplied);
  if (!specified || Object.values(specified).some((value) => typeof value !== 'string')) {
    throw new Error(`ProjectInterface option "${key}" requires a map of input names to string values.`);
  }
  const inputs = namedObjects(option.inputs, `option ${key}.inputs`);
  for (const name of Object.keys(specified)) {
    if (!inputs.some((item) => item.name === name)) throw new Error(`ProjectInterface option "${key}" has unknown input "${name}".`);
  }
  const values = new Map<string, string | number | boolean>();
  const raw = new Map<string, string>();
  for (const input of inputs) {
    const provided = Object.hasOwn(specified, input.name) ? specified[input.name] as string : undefined;
    const value = provided ?? (input.password === true ? '' : string(input.default) ?? '');
    // A sealed password is revealed only when a run starts. Until then it is checked as a whole, not by its token.
    const sealed = isSecretToken(value);
    const verify = string(input.verify);
    if (!sealed && verify && !new RegExp(verify).test(value)) {
      throw new Error(`ProjectInterface option "${key}" needs a value for "${input.name}"${string(input.verify_error) ? `: ${string(input.verify_error)}` : ''}.`);
    }
    raw.set(input.name, value);
    switch (sealed ? 'string' : input.pipeline_type) {
      case 'int': {
        const converted = /^[-+]?\d+$/.test(value) ? Number(value) : NaN;
        if (!Number.isSafeInteger(converted)) throw new Error(`ProjectInterface option "${key}.${input.name}" requires an integer value.`);
        values.set(input.name, converted);
        break;
      }
      case 'bool': {
        if (!/^(true|false|1|0)$/i.test(value)) throw new Error(`ProjectInterface option "${key}.${input.name}" requires a Boolean value.`);
        values.set(input.name, /^(true|1)$/i.test(value));
        break;
      }
      default:
        values.set(input.name, value);
    }
  }
  return { raw: Object.fromEntries(raw), values };
}

function hotkeyOptions(option: Option, key: string, supplied: unknown, selection: Selection, warn: Warn) {
  const specified = supplied === undefined ? {} : object(supplied);
  if (!specified || Object.values(specified).some((value) => typeof value !== 'string')) {
    throw new Error(`ProjectInterface option "${key}" requires a map of hotkey names to key combinations.`);
  }
  const items = namedObjects(option.hotkeys, `option ${key}.hotkeys`);
  for (const name of Object.keys(specified)) {
    if (!items.some((item) => item.name === name)) throw new Error(`ProjectInterface option "${key}" has unknown hotkey "${name}".`);
  }
  const selected = Object.fromEntries(items.map(item => [item.name, (specified[item.name] as string | undefined) ?? string(item.default) ?? '']));
  if (!option.pipeline_override) return { selected, override: {} as JsonObject };
  const strings = templateStrings(option.pipeline_override);
  const controller = selection.controller.type;
  const typed = new Map<string, number>();
  for (const item of items) {
    const allowed = hotkeyPlaceholders(item.name);
    const referenced = [...strings].filter(text => [...allowed].some(placeholder => text.includes(placeholder)));
    if (!referenced.length) continue;
    const bad = referenced.filter(text => !allowed.has(text));
    if (bad.length) {
      warn(`快捷键 ${key}.${item.name} 的占位符必须作为完整值使用：${bad.join(', ')}，已跳过该选项。`);
      return { selected, override: {} as JsonObject };
    }
    const fallback = string(item.default) ?? '';
    const raw = (specified[item.name] as string | undefined) ?? fallback;
    if (!raw.trim()) {
      warn(`快捷键 ${key}.${item.name} 没有默认值也未设置，已跳过该选项的 pipeline 覆盖。`);
      return { selected, override: {} as JsonObject };
    }
    const resolveFor = (text: string) => {
      const values = hotkeyValues(item.name, resolveHotkey(text, controller));
      const missing = referenced.filter(entry => !values.has(entry));
      if (missing.length) throw new Error(`快捷键 ${text} 不包含所需修饰键：${missing.join(', ')}`);
      return values;
    };
    let values: Map<string, number> | undefined;
    try { values = resolveFor(raw); }
    catch (error) {
      if (fallback.trim() && fallback !== raw) {
        try { values = resolveFor(fallback); warn(`快捷键 ${key}.${item.name} 无法使用：${String(error instanceof Error ? error.message : error)}，已改用项目默认键位。`); }
        catch { values = undefined; }
      }
      if (!values) {
        warn(`快捷键 ${key}.${item.name} 无法使用：${String(error instanceof Error ? error.message : error)}，已跳过该选项。`);
        return { selected, override: {} as JsonObject };
      }
    }
    for (const [name, code] of values) typed.set(name, code);
  }
  return { selected, override: substituteTyped(option.pipeline_override, typed) as JsonObject };
}

function chosenCases(option: Option, key: string, type: 'select' | 'switch' | 'checkbox' | 'scan_select', supplied: unknown): Named[] {
  const cases = namedObjects(option.cases, `option ${key}.cases`);
  let names: string[];
  if (type === 'checkbox') {
    const value = supplied ?? option.default_case;
    if (value !== undefined && (!Array.isArray(value) || !value.every((item) => typeof item === 'string'))) {
      throw new Error(`ProjectInterface option "${key}" requires an array of case names.`);
    }
    names = value as string[] | undefined ?? [];
  } else {
    let name: string;
    if (type === 'scan_select' && !cases.length) return [];
    if (typeof supplied === 'boolean' && type === 'switch') {
      const pattern = supplied ? /^y(es)?$/i : /^no?$/i;
      const found = cases.find((item) => pattern.test(item.name));
      if (!found) throw new Error(`ProjectInterface switch "${key}" has no case for the supplied Boolean value.`);
      name = found.name;
    } else {
      if (supplied !== undefined && typeof supplied !== 'string') throw new Error(`ProjectInterface option "${key}" requires a case name.`);
      const match = supplied ?? string(option.default_case) ?? cases[0]?.name;
      if (!match) throw new Error(`ProjectInterface option "${key}" requires a case name.`);
      name = match;
    }
    names = [name];
  }
  const active = cases.filter((item) => names.includes(item.name));
  if (new Set(names).size !== names.length || names.length !== active.length) {
    throw new Error(`ProjectInterface option "${key}" has an unknown case or duplicate selection.`);
  }
  if (type === 'checkbox' && ((typeof option.min_count === 'number' && active.length < option.min_count) ||
    (typeof option.max_count === 'number' && active.length > option.max_count))) {
    throw new Error(`ProjectInterface option "${key}" has an invalid selection count.`);
  }
  return active;
}

function resolveOptions(project: Project, selection: Selection, keys: string[], overrides: ReadonlyMap<string, unknown>, lenient: boolean, warn: Warn) {
  const current = new Set<string>();
  const selected = new Map<string, unknown>();
  let override: JsonObject = {};
  // A stale saved value should not stop a run: fall back to the project's own default and say so.
  function forgiving<T>(key: string, attempt: (supplied: unknown) => T, supplied: unknown): T {
    if (!lenient || supplied === undefined) return attempt(supplied);
    try { return attempt(supplied); }
    catch (error) {
      warn(`选项「${key}」的已保存值已失效，已改用项目默认值：${error instanceof Error ? error.message : String(error)}`);
      return attempt(undefined);
    }
  }
  function apply(key: string) {
    const option = project.options.get(key);
    if (!option) {
      if (lenient) { warn(`ProjectInterface 引用了不存在的选项「${key}」，已忽略。`); return; }
      throw new Error(`ProjectInterface references unknown option "${key}".`);
    }
    if (!matches(option, selection)) return;
    if (current.has(key)) throw new Error(`Circular ProjectInterface option reference at "${key}".`);
    current.add(key);
    const type = option.type ?? 'select';
    const supplied = overrides.get(key);
    if (type === 'input') {
      const inputs = forgiving(key, value => inputValues(option, key, value), supplied);
      selected.set(key, inputs.raw);
      override = merge(override, substitute(pipeline(option.pipeline_override, `option ${key}`), inputs.values) as JsonObject);
    } else if (type === 'hotkey') {
      const result = forgiving(key, value => hotkeyOptions(option, key, value, selection, warn), supplied);
      selected.set(key, result.selected);
      override = merge(override, result.override);
    } else if (type === 'select' || type === 'switch' || type === 'checkbox' || type === 'scan_select') {
      const active = forgiving(key, value => chosenCases(option, key, type, value), supplied);
      selected.set(key, type === 'checkbox' ? active.map((item) => item.name) : active[0]?.name ?? '');
      if (option.pipeline_override !== undefined) {
        const own = pipeline(option.pipeline_override, `option ${key}`);
        override = merge(override, type === 'scan_select' && active[0] ? assignAttach(own, key, active[0].name) as JsonObject : own);
      }
      for (const item of active) {
        override = merge(override, pipeline(item.pipeline_override, `option ${key}.${item.name}`));
        for (const nested of stringList(item.option, `option ${key}.${item.name}.option`) ?? []) apply(nested);
      }
    } else if (lenient) {
      warn(`选项「${key}」的类型「${String(type)}」暂不受支持，已忽略。`);
    } else {
      throw new Error(`ProjectInterface option "${key}" uses unsupported type "${String(type)}".`);
    }
    current.delete(key);
  }
  for (const key of keys) apply(key);
  return { override, selected: Object.fromEntries(selected) };
}

function translatedSelection(project: Project, item: Named): string {
  return JSON.stringify({
    ...item,
    label: project.translate(item.label, item.name),
    description: project.translate(item.description),
    icon: project.translate(item.icon),
  });
}

export function planRun(project: Project, input: MaaRunInput) {
  const lenient = input.lenient === true;
  const warnings = [...project.warnings];
  const warn: Warn = message => { if (!warnings.includes(message)) warnings.push(message); };
  const skipped: { name: string; reason: string }[] = [];
  let specified = input.options === undefined ? {} : object(input.options);
  if (!specified) throw new Error('ProjectInterface options must be an object keyed by option name.');
  const unknown = Object.keys(specified).filter(key => !project.options.has(key));
  if (unknown.length && !lenient) throw new Error(`ProjectInterface has unknown option "${unknown[0]}".`);
  if (unknown.length) {
    unknown.forEach(key => warn(`已保存的选项「${key}」在当前项目版本中不存在，已忽略。`));
    specified = Object.fromEntries(Object.entries(specified).filter(([key]) => project.options.has(key)));
  }
  const overrides = new Map(Object.entries(specified));
  const unapplied = new Set(input.requiredOptions?.filter(key => !unknown.includes(key)));
  const controller = input.controller === undefined
    ? project.controllers.find((item) => supportsController(item.type))
    : project.controllers.find((item) => item.name === input.controller);
  if (!controller) throw new Error(input.controller === undefined ? 'No supported ProjectInterface controller is available.' : `Unknown controller "${input.controller}".`);
  if (!supportsController(controller.type)) throw new Error(`Controller type "${controller.type}" is unsupported on ${process.platform}.`);

  const resources = project.resources.filter((item) => !item.controller || item.controller.includes(controller.name));
  const resource = input.resource === undefined ? resources[0] : resources.find((item) => item.name === input.resource);
  if (!resource) throw new Error(`No ${input.resource ? `resource "${input.resource}"` : 'resource'} is available for controller "${controller.name}".`);
  if (!resource.path.length) throw new Error(`Resource "${resource.name}" has no paths to load.`);

  const selection = { controller, resource };
  const preset = input.preset === undefined ? undefined : project.presets.find(item => item.name === input.preset);
  if (input.preset !== undefined && !preset) throw new Error(`Unknown ProjectInterface preset "${input.preset}".`);
  if (preset && !matches(preset, selection)) {
    throw new Error(`Preset "${preset.name}" cannot run with controller "${controller.name}" and resource "${resource.name}".`);
  }
  const tasksByName = new Map(project.tasks.map(task => [task.name, task]));
  const presetTasks = preset?.task.filter(item => {
    if (!item.enabled) return false;
    const task = tasksByName.get(item.name);
    return !task || matches(task, selection);
  });
  const repeats = (task: Task) => task.repeatable === true && typeof task.repeat_count === 'number' && Number.isInteger(task.repeat_count)
    ? Math.min(99, Math.max(1, task.repeat_count)) : 1;
  const names = input.tasks ?? presetTasks?.map(task => task.name)
    ?? project.tasks.filter(task => task.default_check === true && matches(task, selection))
      .flatMap(task => Array.from({ length: repeats(task) }, () => task.name));
  const queue: MaaTaskQueueItem[] = input.taskQueue ?? names.map(name => ({ name }));
  if (queue.length === 0) throw new Error('No tasks are selected. Choose at least one ProjectInterface task.');
  const presetOptions = new Map<string, (JsonObject | undefined)[]>();
  for (const task of presetTasks ?? []) {
    const entries = presetOptions.get(task.name) ?? [];
    entries.push(task.option);
    presetOptions.set(task.name, entries);
  }
  const withPreset = (options?: JsonObject) => options ? new Map(Object.entries(merge(options, specified))) : overrides;
  function resolveApplied(keys: string[], values: ReadonlyMap<string, unknown>) {
    const resolved = resolveOptions(project, selection, keys, values, lenient, warn);
    for (const name of Object.keys(resolved.selected)) unapplied.delete(name);
    return resolved;
  }
  const sharedKeys = [...project.globalOptions, ...resource.option ?? [], ...controller.option ?? []];
  const sharedOptions = resolveApplied(sharedKeys, overrides).override;
  const tasks = queue.flatMap((instance) => {
    const { name } = instance;
    const task = tasksByName.get(name);
    if (!task) {
      if (!lenient) throw new Error(`Unknown ProjectInterface task "${name}".`);
      warn(`任务「${name}」在当前项目版本中已不存在，已跳过。`);
      skipped.push({ name, reason: '任务已失效' });
      return [];
    }
    if (!matches(task, selection)) {
      if (!lenient) throw new Error(`Task "${name}" cannot run with controller "${controller.name}" and resource "${resource.name}".`);
      warn(`任务「${name}」不适用于控制器「${controller.name}」与资源「${resource.name}」，已跳过。`);
      skipped.push({ name, reason: '不适用于当前控制器或资源' });
      return [];
    }
    const defaults = withPreset(presetOptions.get(name)?.shift());
    const supplied = Object.entries(instance.options ?? {}).filter(([key]) => project.options.has(key) || !lenient);
    const values = supplied.length ? new Map(Object.entries(merge(Object.fromEntries(defaults), Object.fromEntries(supplied)))) : defaults;
    const taskOptions = resolveApplied(task.option ?? [], values);
    const invalid = supplied.map(([key]) => key).filter(key => !Object.hasOwn(taskOptions.selected, key));
    if (invalid.length) {
      if (!lenient) throw new Error(`任务「${name}」的选项不适用于当前任务：${invalid.join('、')}`);
      warn(`任务「${name}」已保存的选项不适用于当前任务，已忽略：${invalid.join('、')}`);
    }
    const origin = task.origin ?? task.name;
    const limit = Object.hasOwn(input.taskTimeLimits ?? {}, origin) ? input.taskTimeLimits![origin] : input.taskTimeLimit ?? 45;
    return [{ name: task.name, origin, limitMinutes: Number.isFinite(limit) && limit > 0 ? Math.min(limit, 1440) : 0,
      ...(input.abortEntries?.includes(task.entry) && { abortRound: true }), ...(input.nonFatalEntries?.includes(task.entry) && { nonFatal: true }), label: instance.label || `${project.translate(task.label, task.origin ?? task.name)}${task.origin ? task.name.slice(task.origin.length) : ''}`, entry: task.entry,
      override: merge(merge(pipeline(task.pipeline_override, `task ${name}`), sharedOptions), taskOptions.override),
      ...(input.taskQueue && { instance }) }];
  });
  if (!tasks.length) throw new Error('所有已选任务都无法在当前项目、控制器和资源下运行');
  const presetPretasks = preset?.pretask && new Map(preset.pretask.map(item => [item.name, item]));
  const pretasks = project.pretasks.filter(item => matches(item, selection)
    && (!presetPretasks || item.name && presetPretasks.get(item.name)?.enabled)).map((item) => ({
    ...item,
    optionArgument: item.option?.length
      ? JSON.stringify(resolveApplied(item.option, withPreset(item.name ? presetPretasks?.get(item.name)?.option : undefined)).selected)
      : undefined,
  }));
  if (unapplied.size) {
    const message = `账号选项不适用于当前任务、控制器或资源：${[...unapplied].join('、')}`;
    if (!lenient) throw new Error(message);
    warn(message);
  }
  return {
    controller, resource, tasks, skipped,
    resourcePaths: resource.path.map((path) => projectPath(project.directory, path)),
    attachedPaths: (controller.attach_resource_path ?? []).map((path) => projectPath(project.directory, path)),
    agents: project.agents,
    pretasks,
    agentEnvironment: {
      PI_INTERFACE_VERSION: 'v2.11.0',
      PI_CLIENT_NAME: 'Cordis MAS',
      PI_CLIENT_VERSION: clientVersion,
      PI_CLIENT_LANGUAGE: project.language ?? 'zh_cn',
      PI_VERSION: project.version ?? '',
      PI_USER_DATA_DIR: project.directory,
      PI_CONTROLLER: translatedSelection(project, controller),
      PI_RESOURCE: translatedSelection(project, resource),
    },
    warnings,
  };
}
