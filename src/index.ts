import { field, text, ui } from '@auto-mas/plugin-sdk/server/features'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import type { Feature, FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { ManagedMaaProjects } from './lib/maa/managed-projects.ts'
import { inspectProjectRelease, installProjectRelease, redirectHosts } from './lib/maa/release-projects.ts'
import { checkManagedProject, createProjectsService, updateManagedProject } from './lib/maa/update-source.ts'
import type { MaaUpdateOptions, MaaUpdateProgress } from './lib/maa/auto-update-api.ts'
import { MaaAgentEnvironments } from './lib/maa/agent-environment.ts'
import { MaaNodeAgentEnvironments } from './lib/maa/node-agent-environment.ts'
import { probeNativeMaa } from './shared/maa/native-runtime.ts'

export default function createFeature({ dataDir, files }: FeatureRuntime): Feature {
  const projects = new ManagedMaaProjects(dataDir)
  const environments = new MaaAgentEnvironments(dataDir)
  const nodeEnvironments = new MaaNodeAgentEnvironments(dataDir)
  return { id: 'maafw-projects', name: 'MaaFramework 项目管理', description: '预览 ProjectInterface、导入本地副本、同步来源与切换历史版本', component: { inject: ['mas.ui'], provide: ['maafw.projects'], apply(ctx) {
    ctx.provide('maafw.projects', createProjectsService(projects))
    const inspect = async (input: Input) => (await import('./shared/maa/index.ts')).inspectProject(text(input, 'projectPath', '项目目录'))
    const directory = field('projectPath', '后端主机上的项目目录', { required: true, kind: 'hostpath', directory: true })
    const project = field('id', '托管项目', { required: true, kind: 'select', source: 'maafw.managed.options' })
    const updateInput = (input: Input, onProgress: (value: MaaUpdateProgress) => void): MaaUpdateOptions => {
      const pick = <T extends string>(key: string, allowed: readonly T[], fallback: T) => {
        const value = typeof input[key] === 'string' ? (input[key] as string).trim() : ''
        if (!value) return fallback
        if (!(allowed as readonly string[]).includes(value)) throw new Error('更新选项无效')
        return value as T
      }
      const secret = (key: string) => typeof input[key] === 'string' && (input[key] as string).trim() ? (input[key] as string).trim() : undefined
      return { source: pick('source', ['github', 'mirrorchyan'] as const, 'github'), channel: pick('channel', ['stable', 'beta'] as const, 'stable'),
        packageMode: pick('packageMode', ['full', 'incremental'] as const, 'full'), cdk: secret('cdk'), proxy: secret('proxy'), onProgress }
    }
    const current = (item: Awaited<ReturnType<typeof projects.get>>) => ({ id: item.id, name: item.label, path: item.path,
      version: item.revisions.find(revision => revision.id === item.current)?.version ?? '项目未声明版本' })
    const registry = ui(ctx)
    // The panel registers no access, so its operations fall back to system.manage; the option sources keep that guard.
    const access = { capability: 'system.manage' } as const
    // Project copies live in the plugin's own store and change with every import, sync and install.
    registry.optionSource(ctx, 'maafw.managed.options', { cache: false, access,
      resolve: async () => (await projects.list()).map(item => ({ value: item.id, label: item.label })) })
    registry.optionSource(ctx, 'maafw.managed.revisions', { cache: false, access,
      resolve: async ({ values }) => (await projects.get(text(values, 'id', '项目'))).revisions.toReversed()
        .map(item => ({ value: item.id, label: `${item.version || '未声明版本'} · ${item.created.replace('T', ' ').slice(0, 19)}` })) })
    // Immediate cloud source: installing re-queries GitHub with the same client and only accepts an asset from that list.
    registry.optionSource(ctx, 'maafw.managed.release-assets', { cache: false, access, cloud: ['api.github.com', ...redirectHosts],
      resolve: async ({ values, signal }) => {
        const release = await inspectProjectRelease(projects, text(values, 'id', '项目'), signal)
        return release.assets.map(asset => ({ value: asset.sha256, label: `${release.tag} · ${asset.name}` }))
      } }, [{ kind: 'option.cloud', scope: ['maafw.managed.release-assets'],
      summary: '安装 GitHub 项目完整包时，发行包列表从 GitHub 实时查询',
      reason: '发行包列表必须与随后安装时校验的列表来自同一次 GitHub 查询' }])
    registry.panel(ctx, 'maafw-projects', [
      { type: 'form', title: '预览 ProjectInterface 项目', action: 'maafw.inspect', result: true,
        fields: [directory] },
      { type: 'table', title: '项目副本', query: 'maafw.managed.list', columns: [
        { key: 'name', label: '项目' }, { key: 'version', label: '当前版本' }, { key: 'path', label: '副本路径' },
      ] },
      { type: 'form', title: '导入本地项目副本', action: 'maafw.managed.import', result: true, submitLabel: '导入副本', fields: [directory] },
      { type: 'form', title: '准备 Python Agent 环境', action: 'maafw.environment.prepare', result: true, submitLabel: '准备独立环境', fields: [directory] },
      { type: 'form', title: '准备 Node Agent 环境', action: 'maafw.environment.prepare-node', result: true, submitLabel: '从 npm 锁文件准备', fields: [directory] },
      { type: 'form', title: '检查项目原生运行库', action: 'maafw.environment.probe-native', result: true, submitLabel: '检查原生运行库', fields: [
        field('nativePython', '安装了 maafw 的 Python', { required: true, kind: 'hostpath' }),
        field('nativeLibraries', 'MaaFramework 原生库目录', { required: true, kind: 'hostpath', directory: true }),
      ] },
      { type: 'form', title: '同步来源目录', action: 'maafw.managed.sync', result: true, submitLabel: '同步项目', fields: [project] },
      { type: 'form', title: '检查 GitHub 发行', action: 'maafw.managed.check-release', result: true, submitLabel: '检查发行', fields: [project] },
      { type: 'form', title: '安装 GitHub 项目完整包', action: 'maafw.managed.install-release', result: true, submitLabel: '安装所选发行包', fields: [project,
        field('sha256', '已校验来源的发行包', { required: true, kind: 'select', source: 'maafw.managed.release-assets', sourceBy: 'id' }),
      ] },
      { type: 'form', title: '更新项目到最新版本', action: 'maafw.managed.update', result: true, submitLabel: '检查并更新', fields: [project,
        field('source', '更新源', { kind: 'select', default: 'github', options: [{ label: 'GitHub', value: 'github' }, { label: 'Mirror酱（需要 CDK）', value: 'mirrorchyan' }] }),
        field('channel', '更新通道', { kind: 'select', default: 'stable', options: [{ label: '稳定版', value: 'stable' }, { label: '测试版', value: 'beta' }] }),
        field('packageMode', '更新方式', { kind: 'select', default: 'full', options: [{ label: '完整包', value: 'full' }, { label: '增量包（不可用时自动改用完整包）', value: 'incremental' }] }),
        field('cdk', 'Mirror酱 CDK', { kind: 'password', hint: '仅在本次更新中使用，不会保存或写入日志。', visibleWhen: { key: 'source', equals: 'mirrorchyan' } }),
        field('proxy', '代理地址（可选）', { hint: '形如 http://127.0.0.1:7890，仅用于本次更新请求。' }),
        field('checkOnly', '只检查不安装', { kind: 'boolean' }),
      ] },
      { type: 'form', title: '切换项目历史版本', action: 'maafw.managed.restore', result: true, submitLabel: '切换版本', fields: [project,
        field('revision', '历史版本', { required: true, kind: 'select', source: 'maafw.managed.revisions', sourceBy: 'id' }),
      ] },
      { type: 'form', title: '清理历史版本', action: 'maafw.managed.prune', result: true, submitLabel: '清理旧版本', fields: [project,
        field('keep', '保留最近的版本数（含当前版本）', { kind: 'number', default: 3 })] },
      { type: 'form', title: '删除项目副本', action: 'maafw.managed.remove', result: true, submitLabel: '删除', fields: [project,
        field('confirmed', '确认删除该项目的全部副本和历史版本', { kind: 'boolean', required: true })] },
    ], {
      'maafw.inspect': inspect,
      'maafw.managed.list': async () => (await projects.list()).map(current),
    }, {
      'maafw.inspect': inspect,
      'maafw.managed.import': async input => current(await projects.importFrom(text(input, 'projectPath', '项目目录'))),
      'maafw.environment.prepare': input => environments.prepare(text(input, 'projectPath', '项目目录')),
      'maafw.environment.prepare-node': input => nodeEnvironments.prepare(text(input, 'projectPath', '项目目录')),
      'maafw.environment.probe-native': input => probeNativeMaa(text(input, 'nativePython', 'Python'), text(input, 'nativeLibraries', '原生库目录'), files.forPlugin('maafw-projects')),
      'maafw.managed.sync': async input => current(await projects.sync(text(input, 'id', '项目'))),
      'maafw.managed.check-release': input => inspectProjectRelease(projects, text(input, 'id', '项目')),
      'maafw.managed.install-release': async input => current(await installProjectRelease(projects, text(input, 'id', '项目'), text(input, 'sha256', '发行包'))),
      'maafw.managed.update': async input => {
        const log: string[] = []
        const options = updateInput(input, value => {
          const line = value.total ? `${value.message} ${value.current ?? 0}/${value.total}` : value.message
          if (log.at(-1) !== line && log.length < 200) log.push(line)
        })
        const id = text(input, 'id', '项目')
        const result = input.checkOnly === true ? await checkManagedProject(projects, id, options) : await updateManagedProject(projects, id, options)
        return { ...result, 进度: log }
      },
      'maafw.managed.prune': async input => {
        const result = await projects.prune(text(input, 'id', '项目'), Number(input.keep ?? 3))
        return { ...current(result), 已删除版本数: result.removed }
      },
      'maafw.managed.remove': async input => {
        if (input.confirmed !== true) throw new Error('请先确认删除')
        await projects.remove(text(input, 'id', '项目'))
        return { 已删除: true }
      },
      'maafw.managed.restore': async input => current(await projects.restore(text(input, 'id', '项目'), text(input, 'revision', '历史版本'))),
    })
  } } }
}
