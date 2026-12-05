import { field, text, ui } from '@auto-mas/plugin-sdk/server/features'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import type { Feature, FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { ManagedMaaProjects } from './lib/maa/managed-projects.ts'
import { inspectProjectRelease, installProjectRelease } from './lib/maa/release-projects.ts'
import { MaaAgentEnvironments } from './lib/maa/agent-environment.ts'
import { MaaNodeAgentEnvironments } from './lib/maa/node-agent-environment.ts'
import { probeNativeMaa } from './shared/maa/native-runtime.ts'

export default function createFeature({ dataDir, files }: FeatureRuntime): Feature {
  const projects = new ManagedMaaProjects(dataDir)
  const environments = new MaaAgentEnvironments(dataDir)
  const nodeEnvironments = new MaaNodeAgentEnvironments(dataDir)
  return { id: 'maafw-projects', name: 'MaaFramework 项目管理', description: '预览 ProjectInterface、导入本地副本、同步来源与切换历史版本', component: { inject: ['mas.ui'], apply(ctx) {
    const inspect = async (input: Input) => (await import('./shared/maa/index.ts')).inspectProject(text(input, 'projectPath', '项目目录'))
    const directory = field('projectPath', '后端主机上的项目目录', { required: true, kind: 'hostpath', directory: true })
    const project = field('id', '托管项目', { required: true, kind: 'select', source: 'maafw.managed.options' })
    const current = (item: Awaited<ReturnType<typeof projects.get>>) => ({ id: item.id, name: item.label, path: item.path,
      version: item.revisions.find(revision => revision.id === item.current)?.version ?? '项目未声明版本' })
    ui(ctx).panel(ctx, 'maafw-projects', [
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
      { type: 'form', title: '切换项目历史版本', action: 'maafw.managed.restore', result: true, submitLabel: '切换版本', fields: [project,
        field('revision', '历史版本', { required: true, kind: 'select', source: 'maafw.managed.revisions', sourceBy: 'id' }),
      ] },
    ], {
      'maafw.inspect': inspect,
      'maafw.managed.list': async () => (await projects.list()).map(current),
      'maafw.managed.options': async () => (await projects.list()).map(item => ({ value: item.id, label: item.label })),
      'maafw.managed.revisions': async input => (await projects.get(text(input, 'id', '项目'))).revisions.toReversed()
        .map(item => ({ value: item.id, label: `${item.version || '未声明版本'} · ${item.created.replace('T', ' ').slice(0, 19)}` })),
      'maafw.managed.release-assets': async input => {
        const release = await inspectProjectRelease(projects, text(input, 'id', '项目'))
        return release.assets.map(asset => ({ value: asset.sha256, label: `${release.tag} · ${asset.name}` }))
      },
    }, {
      'maafw.inspect': inspect,
      'maafw.managed.import': async input => current(await projects.importFrom(text(input, 'projectPath', '项目目录'))),
      'maafw.environment.prepare': input => environments.prepare(text(input, 'projectPath', '项目目录')),
      'maafw.environment.prepare-node': input => nodeEnvironments.prepare(text(input, 'projectPath', '项目目录')),
      'maafw.environment.probe-native': input => probeNativeMaa(text(input, 'nativePython', 'Python'), text(input, 'nativeLibraries', '原生库目录'), files.forPlugin('maafw-projects')),
      'maafw.managed.sync': async input => current(await projects.sync(text(input, 'id', '项目'))),
      'maafw.managed.check-release': input => inspectProjectRelease(projects, text(input, 'id', '项目')),
      'maafw.managed.install-release': async input => current(await installProjectRelease(projects, text(input, 'id', '项目'), text(input, 'sha256', '发行包'))),
      'maafw.managed.restore': async input => current(await projects.restore(text(input, 'id', '项目'), text(input, 'revision', '历史版本'))),
    })
  } } }
}
