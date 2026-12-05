import { open, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { getNodeValue, parseTree, printParseErrorCode } from 'jsonc-parser';
import type { ParseError } from 'jsonc-parser';
import { managedRevisionPath, readManagedProject, withinProject } from './managed-project-path.ts';

export type MaaOptionValue = string | boolean | string[] | Record<string, string>;

export type MaaRunInput = {
  projectPath: string;
  controller?: string;
  resource?: string;
  preset?: string;
  tasks?: string[];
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
};

type JsonObject = Record<string, unknown>;
type Filter = { controller?: string[]; resource?: string[] };
type Named = JsonObject & { name: string };
type Controller = Named & { type: string; attach_resource_path?: string[]; option?: string[] };
type Resource = Named & Filter & { path: string[]; option?: string[] };
type Task = Named & Filter & { entry: string; option?: string[] };
type Option = JsonObject & Filter;
type Agent = { executable: string; args: string[]; identifier?: string };
type Pretask = Agent & Filter & { name?: string; option?: string[] };
type PresetItem = { name: string; enabled: boolean; option?: JsonObject };
type Preset = Named & Filter & { task: PresetItem[]; pretask?: PresetItem[] };
type Selection = { controller: Controller; resource: Resource };
type ReadOptions = { confined?: boolean };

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
  const contents = (await readInterfaceText(path, root)).replace(/^\uFEFF/, '');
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

export async function loadProject(input: string, options: ReadOptions = {}): Promise<Project> {
  if (!input.trim()) throw new Error('A MaaFramework project directory or interface file is required.');
  const providedPath = resolve(input);
  const directoryInput = (await stat(providedPath)).isDirectory();
  const managed = directoryInput && !options.confined ? await readManagedProject(providedPath) : undefined;
  const path = directoryInput
    ? join(managed ? await managedRevisionPath(providedPath, managed.current) : providedPath, 'interface.json')
    : providedPath;
  const directory = dirname(path);
  const mainCanonical = await realpath(path);
  const root = options.confined ? await realpath(directory) : undefined;
  const main = await readObject(mainCanonical, root);
  if (main.interface_version !== 2) throw new Error(`${path}: ProjectInterface version 2 is required.`);

  const fragments = [main];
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
      await readFragments(fragment);
      visiting.delete(canonical);
      loaded.add(canonical);
    }
  }
  await readFragments(main);

  const warnings: string[] = [];
  const languages = object(main.languages) ?? {};
  const language = ['zh_cn', 'en_us', ...Object.keys(languages)].find((key) => string(languages[key]));
  let translations: JsonObject = {};
  if (language) {
    try {
      const file = await realpath(projectPath(directory, String(languages[language])));
      translations = await readObject(file, root);
    } catch (error) {
      warnings.push(`Could not load the ${language} ProjectInterface translations: ${String(error)}`);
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
  const tasks: Task[] = namedObjects(fragments.flatMap((fragment) => objects(fragment.task, 'task')), 'task').map((item) => ({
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
  const label = (item: Named) => project.translate(item.label, item.name) ?? item.name;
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
      controllers: option.controller,
      resources: option.resource,
      defaultCase: Array.isArray(option.default_case) ? stringList(option.default_case, `option ${name}.default_case`) : string(option.default_case),
      cases: namedObjects(option.cases, `option ${name}.cases`).map((item) => ({
        name: item.name, label: label(item), options: stringList(item.option, `option ${name}.${item.name}.option`),
      })),
      inputs: namedObjects(option.inputs, `option ${name}.inputs`).map((item) => ({
        name: item.name, label: label(item), type: string(item.pipeline_type),
        default: item.password === true ? undefined : string(item.default),
        password: item.password === true, verify: string(item.verify),
      })),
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
    if (input.password === true && provided) throw new Error(`ProjectInterface option "${key}.${input.name}" requires password storage, which is unavailable.`);
    const value = input.password === true ? '' : provided ?? string(input.default) ?? '';
    const verify = string(input.verify);
    if (verify && !new RegExp(verify).test(value)) throw new Error(`ProjectInterface option "${key}" needs a value for "${input.name}".`);
    if (input.password !== true) raw.set(input.name, value);
    switch (input.pipeline_type) {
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

function chosenCases(option: Option, key: string, type: 'select' | 'switch' | 'checkbox', supplied: unknown): Named[] {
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

function resolveOptions(project: Project, selection: Selection, keys: string[], overrides: ReadonlyMap<string, unknown>) {
  const current = new Set<string>();
  const selected = new Map<string, unknown>();
  let override: JsonObject = {};
  function apply(key: string) {
    const option = project.options.get(key);
    if (!option) throw new Error(`ProjectInterface references unknown option "${key}".`);
    if (!matches(option, selection)) return;
    if (current.has(key)) throw new Error(`Circular ProjectInterface option reference at "${key}".`);
    current.add(key);
    const type = option.type ?? 'select';
    const supplied = overrides.get(key);
    if (type === 'input') {
      const inputs = inputValues(option, key, supplied);
      selected.set(key, inputs.raw);
      override = merge(override, substitute(pipeline(option.pipeline_override, `option ${key}`), inputs.values) as JsonObject);
    } else if (type === 'select' || type === 'switch' || type === 'checkbox') {
      const active = chosenCases(option, key, type, supplied);
      selected.set(key, type === 'checkbox' ? active.map((item) => item.name) : active[0].name);
      for (const item of active) {
        override = merge(override, pipeline(item.pipeline_override, `option ${key}.${item.name}`));
        for (const nested of stringList(item.option, `option ${key}.${item.name}.option`) ?? []) apply(nested);
      }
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
  const specified = input.options === undefined ? {} : object(input.options);
  if (!specified) throw new Error('ProjectInterface options must be an object keyed by option name.');
  const overrides = new Map(Object.entries(specified));
  for (const key of overrides.keys()) {
    if (!project.options.has(key)) throw new Error(`ProjectInterface has unknown option "${key}".`);
  }
  const unapplied = new Set(input.requiredOptions);
  for (const key of unapplied) {
    const option = project.options.get(key);
    const value = object(overrides.get(key));
    if (option?.type === 'input' && value && namedObjects(option.inputs, `option ${key}.inputs`)
      .some(field => field.password === true && Object.hasOwn(value, field.name))) {
      throw new Error('当前版本无法安全保存 MaaFramework 密码选项');
    }
  }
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
  const names = input.tasks ?? presetTasks?.map(task => task.name)
    ?? project.tasks.filter(task => task.default_check === true && matches(task, selection)).map(task => task.name);
  if (names.length === 0) throw new Error('No tasks are selected. Choose at least one ProjectInterface task.');
  const presetOptions = new Map<string, (JsonObject | undefined)[]>();
  for (const task of presetTasks ?? []) {
    const entries = presetOptions.get(task.name) ?? [];
    entries.push(task.option);
    presetOptions.set(task.name, entries);
  }
  const withPreset = (options?: JsonObject) => options ? new Map(Object.entries(merge(options, specified))) : overrides;
  function resolveApplied(keys: string[], values: ReadonlyMap<string, unknown>) {
    const resolved = resolveOptions(project, selection, keys, values);
    for (const name of Object.keys(resolved.selected)) unapplied.delete(name);
    return resolved;
  }
  const sharedKeys = [...project.globalOptions, ...resource.option ?? [], ...controller.option ?? []];
  const sharedOptions = resolveApplied(sharedKeys, overrides).override;
  const tasks = names.map((name) => {
    const task = tasksByName.get(name);
    if (!task) throw new Error(`Unknown ProjectInterface task "${name}".`);
    if (!matches(task, selection)) throw new Error(`Task "${name}" cannot run with controller "${controller.name}" and resource "${resource.name}".`);
    const taskOptions = resolveApplied(task.option ?? [], withPreset(presetOptions.get(name)?.shift())).override;
    return { name: task.name, entry: task.entry, override: merge(merge(pipeline(task.pipeline_override, `task ${name}`), sharedOptions), taskOptions) };
  });
  const presetPretasks = preset?.pretask && new Map(preset.pretask.map(item => [item.name, item]));
  const pretasks = project.pretasks.filter(item => matches(item, selection)
    && (!presetPretasks || item.name && presetPretasks.get(item.name)?.enabled)).map((item) => ({
    ...item,
    optionArgument: item.option?.length
      ? JSON.stringify(resolveApplied(item.option, withPreset(item.name ? presetPretasks?.get(item.name)?.option : undefined)).selected)
      : undefined,
  }));
  if (unapplied.size) throw new Error(`账号选项不适用于当前任务、控制器或资源：${[...unapplied].join('、')}`);
  return {
    controller, resource, tasks,
    resourcePaths: resource.path.map((path) => projectPath(project.directory, path)),
    attachedPaths: (controller.attach_resource_path ?? []).map((path) => projectPath(project.directory, path)),
    agents: project.agents,
    pretasks,
    agentEnvironment: {
      PI_INTERFACE_VERSION: 'v2.8.1',
      PI_CLIENT_NAME: 'Cordis MAS',
      PI_CLIENT_LANGUAGE: project.language ?? 'zh_cn',
      PI_VERSION: project.version ?? '',
      PI_CONTROLLER: translatedSelection(project, controller),
      PI_RESOURCE: translatedSelection(project, resource),
    },
    warnings: project.warnings,
  };
}
