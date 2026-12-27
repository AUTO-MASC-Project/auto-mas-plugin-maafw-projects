import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from 'cordis'
import { parse as parseJsonc } from 'jsonc-parser'
import { releaseUpdater, type Environment, type GithubResource, type InstallationProvider } from '@auto-mas/plugin-sdk/server/environment'
import { field, text, ui } from '@auto-mas/plugin-sdk/server/features'
import type { Feature, FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { compareMirrorVersions, hostMirrorPlatform } from '@auto-mas/plugin-sdk/server/mirrorchyan'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { frontendOf, pickAsset, type Frontend } from './frontend.ts'
import { MaaAgentEnvironments } from './lib/maa/agent-environment.ts'
import { MaaNodeAgentEnvironments } from './lib/maa/node-agent-environment.ts'
import { probeNativeMaa } from './shared/maa/native-runtime.ts'
import { inspectProject } from './shared/maa/project.ts'

/** Program kind of MaaFramework ProjectInterface V2 projects, used by the maafw, m9a and mss adapters. */
export const maafwProjectKind = 'maafw-project'

async function interfaceMeta(directory: string) {
  const source = await readFile(join(directory, 'interface.json'), 'utf8')
  const document = parseJsonc(source.replace(/^﻿/u, '')) as Record<string, unknown> | undefined
  const value = (key: string) => typeof document?.[key] === 'string' && (document[key] as string).trim() ? (document[key] as string).trim() : undefined
  return { rid: value('mirrorchyan_rid'), github: value('github'), multiplatform: document?.mirrorchyan_multiplatform }
}

/** `owner/name` of a GitHub URL or slug. */
function repository(raw: string | undefined) {
  if (!raw) return undefined
  const match = /^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/iu.exec(raw.trim())
  return match?.[1]
}

const osPatterns = { win32: /(?<![a-z])win(?:dows|32|64)?(?![a-z])/iu, darwin: /mac|darwin|osx/iu, linux: /linux/iu } as Record<string, RegExp>
const archPatterns = { x64: /x64|x86[_-]64|amd64/iu, arm64: /arm64|aarch64/iu } as Record<string, RegExp>

/** Release archives for this host: the host's system, or no system in the name; the host's architecture when one is named. */
export function hostAsset(name: string) {
  if (!/\.(?:zip|tar\.gz|tgz)$/iu.test(name)) return false
  const os = osPatterns[process.platform]
  const otherOs = Object.entries(osPatterns).some(([platform, pattern]) => platform !== process.platform && pattern.test(name))
  if (os ? !os.test(name) && otherOs : otherOs) return false
  const arch = archPatterns[process.arch]
  const otherArch = Object.entries(archPatterns).some(([key, pattern]) => key !== process.arch && pattern.test(name))
  return arch ? arch.test(name) || !otherArch : !otherArch
}

const githubResource = (repository: string, frontend: Frontend | undefined): GithubResource =>
  ({ repository, asset: (name, names) => pickAsset(names, hostAsset, frontend) === name })

// M9A publishes MXU as a disk image on macOS and not at all for Linux on arm64.
const hasM9aMxu = process.platform === 'win32' || process.platform === 'linux' && process.arch === 'x64'

export function maafwProjectProvider(environments: MaaAgentEnvironments, nodeEnvironments: MaaNodeAgentEnvironments): InstallationProvider {
  return {
    label: 'MaaFramework 项目', pathKind: 'directory', pathHint: '包含 interface.json 的 ProjectInterface V2 项目目录。',
    async inspect(path) {
      const project = await inspectProject(path)
      return { version: project.version, name: project.label }
    },
    // Projects that can be installed from scratch. Each package carries its own interface.json, which then drives updates.
    catalog: [
      { id: 'm9a-mfaa', label: 'M9A（MFAA 界面）', description: '重返未来：1999 小助手。两种界面功能相同，任选一种，之后按所选的界面更新',
        mirrorchyan: { rid: 'M9A', platform: hostMirrorPlatform() }, github: githubResource('MAA1999/M9A', 'MFAA') },
      ...hasM9aMxu ? [{ id: 'm9a-mxu', label: 'M9A（MXU 界面）', description: '重返未来：1999 小助手。两种界面功能相同，任选一种，之后按所选的界面更新',
        mirrorchyan: { rid: 'M9A-MXU', platform: hostMirrorPlatform() }, github: githubResource('MAA1999/M9A', 'MXU') }] : [],
      { id: 'mss', label: 'MSS', description: '星塔旅人小助手',
        mirrorchyan: { rid: 'SSAH', platform: hostMirrorPlatform() }, github: githubResource('MaaStellaSora/MaaStellaSora', 'MFAA') },
    ],
    updater: releaseUpdater({
      // MaaFramework projects publish one package per system to Mirror酱, named by interface.json; a project that sets
      // `mirrorchyan_multiplatform: false` publishes one package for every system.
      async mirrorchyan(installation) {
        const { rid, multiplatform } = await interfaceMeta(installation.path)
        return rid ? { rid, ...multiplatform === false ? {} : { platform: hostMirrorPlatform() } } : undefined
      },
      async github(installation): Promise<GithubResource | undefined> {
        const { github, rid } = await interfaceMeta(installation.path)
        const slug = repository(github)
        return slug ? githubResource(slug, await frontendOf(installation.path, rid)) : undefined
      },
      // Some projects publish both front ends under one Mirror酱 resource.
      async accepts(installation, content) {
        const installed = await frontendOf(installation.path, (await interfaceMeta(installation.path)).rid)
        const received = await frontendOf(content)
        if (installed && received && installed !== received) {
          throw new Error(`下载到的是 ${received} 版安装包，与已安装的 ${installed} 版不同，未更新。请把更新源改为 GitHub，或手动更新`)
        }
      },
      compareVersions: compareMirrorVersions,
      // Users' own settings and diagnostics written inside the project folder.
      preserve: ['config', 'debug', 'cache'],
    }),
    actions: [
      { id: 'agent-python', label: '准备 Python Agent 环境', async run(installation) {
        const result = await environments.prepare(installation.path)
        return `已准备 Python Agent 环境：${result.python}`
      } },
      { id: 'agent-node', label: '准备 Node Agent 环境', async run(installation) {
        const result = await nodeEnvironments.prepare(installation.path)
        return `已准备 Node Agent 环境：${result.directory}`
      } },
    ],
  }
}

export default function createFeature({ dataDir, files }: FeatureRuntime): Feature {
  const environments = new MaaAgentEnvironments(dataDir)
  const nodeEnvironments = new MaaNodeAgentEnvironments(dataDir)
  return { id: 'maafw-projects', name: 'MaaFramework 项目', description: '识别和更新 MaaFramework 项目，准备 Agent 运行环境', component: {
    inject: ['mas.ui', 'mas.environment'], apply(ctx: Context) {
      const environment = ctx.get('mas.environment') as Environment
      ctx.effect(() => environment.installations.register(maafwProjectKind, maafwProjectProvider(environments, nodeEnvironments)))
      const inspect = async (input: Input) => (await import('./shared/maa/index.ts')).inspectProject(text(input, 'projectPath', '项目目录'))
      const directory = field('projectPath', '后端主机上的项目目录', { required: true, kind: 'hostpath', directory: true })
      ui(ctx).panel(ctx, 'maafw-projects', [
        { type: 'text', title: '登记项目', text: '在「脚本程序」页登记 MaaFramework 项目后，可在那里检查和安装更新、准备 Agent 环境。' },
        { type: 'form', title: '预览 ProjectInterface 项目', action: 'maafw.inspect', result: true, fields: [directory] },
        { type: 'form', title: '检查项目原生运行库', action: 'maafw.environment.probe-native', result: true, submitLabel: '检查原生运行库', fields: [
          field('nativePython', '安装了 maafw 的 Python', { required: true, kind: 'hostpath' }),
          field('nativeLibraries', 'MaaFramework 原生库目录', { required: true, kind: 'hostpath', directory: true }),
        ] },
      ], { 'maafw.inspect': inspect }, {
        'maafw.inspect': inspect,
        'maafw.environment.probe-native': input => probeNativeMaa(text(input, 'nativePython', 'Python'), text(input, 'nativeLibraries', '原生库目录'), files.forPlugin('maafw-projects')),
      })
    },
  } }
}
