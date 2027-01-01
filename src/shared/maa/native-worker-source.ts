// Runs with the project's chosen Python binding and native libraries, in a separate process.
export const nativeWorkerSource = String.raw`
import json
import os
import re
import subprocess
import sys
import threading
from importlib.metadata import version
from pathlib import Path


def say(message):
    print(message, flush=True)


def require(job, label):
    if not job.wait().succeeded:
        raise RuntimeError(label)


def executable(command, directory, agent_python=None):
    if agent_python and re.fullmatch(r'python3?(?:\.exe)?', command, re.IGNORECASE):
        return agent_python
    expanded = command.replace('{PROJECT_DIR}', directory)
    candidate = Path(directory, expanded)
    if Path(expanded).is_absolute() or '/' in expanded or '\\' in expanded or candidate.is_file():
        return str(candidate)
    if sys.platform == 'win32' and Path(str(candidate) + '.exe').is_file():
        return str(candidate) + '.exe'
    return expanded


def launch(command, args, directory, env, agent_python):
    program = executable(command['executable'], directory, agent_python)
    return subprocess.Popen([program, *args], cwd=directory, env=env, stdin=subprocess.DEVNULL)


def methods(enum, value, default):
    names = value if isinstance(value, list) else value.split('|') if isinstance(value, str) else [default]
    result = 0
    for name in names:
        result |= int(enum[name.strip()])
    return result


def mark(state, **fields):
    say('[MaaTask] ' + json.dumps({'s': state, **fields}, ensure_ascii=False, separators=(',', ':')))


def unsigned(value, fallback):
    if isinstance(value, int) and not isinstance(value, bool):
        return value & 0xFFFFFFFFFFFFFFFF
    return fallback


def make_controller(job):
    from maa.controller import AdbController, Win32Controller
    from maa.define import MaaWin32ScreencapMethodEnum, MaaWin32InputMethodEnum
    from maa.toolkit import Toolkit

    definition = job['controller']
    selection = job['input']
    if definition['type'] == 'Adb':
        adb = selection.get('adbPath')
        address = selection.get('address')
        if adb:
            adb = executable(adb, job['directory'])
        devices = [item for item in Toolkit.find_adb_devices(adb) if not address or item.address == address]
        if len(devices) > 1:
            raise RuntimeError('发现多个 ADB 设备，请选择设备地址')
        if devices:
            device = devices[0]
            return AdbController(device.adb_path, device.address, unsigned(selection.get('adbScreencap'), device.screencap_methods),
                                 unsigned(selection.get('adbInput'), device.input_methods), device.config)
        if adb and address:
            if selection.get('adbScreencap') is not None or selection.get('adbInput') is not None:
                from maa.define import MaaAdbScreencapMethodEnum, MaaAdbInputMethodEnum
                return AdbController(adb, address, unsigned(selection.get('adbScreencap'), MaaAdbScreencapMethodEnum.Default),
                                     unsigned(selection.get('adbInput'), MaaAdbInputMethodEnum.Default))
            return AdbController(adb, address)
        raise RuntimeError('原生运行器未发现所选 ADB 设备')

    if definition['type'] != 'Win32' or sys.platform != 'win32':
        raise RuntimeError('原生运行器仅支持 ADB 和 Windows Win32 控制器')
    config = definition.get('win32') or {}
    handle = selection.get('windowHandle')
    if handle is None:
        class_filter = config.get('class_regex')
        window_filter = config.get('window_regex')
        if not class_filter and not window_filter:
            raise RuntimeError('请选择 Win32 窗口或声明窗口过滤条件')
        windows = [item for item in Toolkit.find_desktop_windows()
                   if (not class_filter or re.search(class_filter, item.class_name))
                   and (not window_filter or re.search(window_filter, item.window_name))]
        if len(windows) != 1:
            raise RuntimeError('Win32 窗口匹配数为 ' + str(len(windows)) + '，请选择唯一窗口')
        handle = windows[0].hwnd
    elif not isinstance(handle, int) or handle <= 0:
        raise RuntimeError('Win32 窗口句柄必须是正整数')

    return Win32Controller(handle,
                           methods(MaaWin32ScreencapMethodEnum, selection.get('win32Screencap') or config.get('screencap'), 'Background'),
                           methods(MaaWin32InputMethodEnum, selection.get('win32Mouse') or config.get('mouse'), 'PostMessage'),
                           methods(MaaWin32InputMethodEnum, selection.get('win32Keyboard') or config.get('keyboard'), 'PostMessage'))


def configure_display(controller, definition):
    if definition.get('display_raw') is True:
        controller.set_screenshot_use_raw_size(True)
    elif isinstance(definition.get('display_expand'), list) and len(definition['display_expand']) == 2:
        controller.set_screenshot_target_expand(*definition['display_expand'])
    elif isinstance(definition.get('display_long_side'), int):
        controller.set_screenshot_target_long_side(definition['display_long_side'])
    else:
        controller.set_screenshot_target_short_side(definition.get('display_short_side') or 720)


def run(job, framework_version):
    from maa.agent_client import AgentClient
    from maa.resource import Resource
    from maa.tasker import Tasker

    directory = job['directory']
    agent_python = job['input'].get('agentPython')
    env = dict(os.environ, **job['agentEnvironment'], PI_CLIENT_MAAFW_VERSION=framework_version)
    # Agent executables own their libraries. Apply the override only to this worker.
    env.pop('MAAFW_BINARY_PATH', None)
    for index, pretask in enumerate(job['pretasks'], 1):
        say(f'[DBG] 启动前置任务 {index}')
        cwd = pretask.get('directory', directory)
        args = [arg.replace('{PROJECT_DIR}', cwd) for arg in pretask['args']]
        if pretask.get('optionArgument'):
            args.append(pretask['optionArgument'])
        if launch(pretask, args, cwd, env, agent_python).wait() != 0:
            raise RuntimeError(f'前置任务 {index} 执行失败')

    resource = Resource()
    for path in [*job['resourcePaths'], *job['attachedPaths']]:
        require(resource.post_bundle(path), '原生运行器无法加载资源：' + path)
    controller = make_controller(job)
    configure_display(controller, job['controller'])
    require(controller.post_connection(), '原生运行器无法连接控制目标')
    tasker = Tasker()
    if not tasker.bind(resource, controller):
        raise RuntimeError('原生运行器无法绑定资源及控制器')
    agents = []
    try:
        for index, agent in enumerate(job['agents'], 1):
            say(f'[DBG] 启动 Agent {index}')
            client = AgentClient(agent.get('identifier'))
            if not client.identifier or not client.bind(resource) or not client.register_sink(resource, controller, tasker):
                raise RuntimeError(f'Agent {index} 无法绑定 MaaFramework')
            client.set_timeout(15_000)
            cwd = agent.get('directory', directory)
            args = [arg.replace('{PROJECT_DIR}', cwd) for arg in agent['args']] + [client.identifier]
            process = launch(agent, args, cwd, env, agent_python)
            agents.append((client, process))
            if not client.connect():
                raise RuntimeError(f'Agent {index} 无法连接')
        for item in job.get('skipped', []):
            mark('skip', id=item['name'], m=item['reason'], k='invalid')
        failures = []
        total = len(job['tasks'])
        for index, task in enumerate(job['tasks'], 1):
            ident = f"{index}.{task['name']}"
            fields = {'id': ident, 'l': task.get('label') or task['name'], 'i': index, 'n': total}
            mark('start', **fields)
            say('[DBG] 任务 ' + task['name'] + ' 的入口：' + task['entry'])
            timed_out = []
            timer = None
            limit = task.get('limitMinutes') or 0
            if limit > 0:
                def stop_task():
                    timed_out.append(True)
                    say(f"[WRN] 任务 {task['name']} 超过 {limit} 分钟，正在停止")
                    try:
                        tasker.post_stop().wait()
                    except Exception as error:
                        say('[WRN] 停止任务失败：' + str(error))
                timer = threading.Timer(limit * 60, stop_task)
                timer.daemon = True
                timer.start()
            try:
                succeeded = tasker.post_task(task['entry'], task['override']).wait().succeeded
            finally:
                if timer:
                    timer.cancel()
            if any(process.poll() is not None for _, process in agents):
                raise RuntimeError('Agent 提前退出')
            if succeeded and not timed_out:
                mark('done', **fields)
                continue
            if timed_out:
                mark('timeout', m=f'{limit} 分钟', **fields)
            else:
                mark('fail', **fields)
            if not task.get('nonFatal'):
                failures.append(task['name'])
            if task.get('abortRound') or (timed_out and index == 1):
                say('[WRN] 任务 ' + task['name'] + ' 未完成，按设置结束本轮，其余任务不再运行')
                break
            say('[DBG] 继续运行后面的任务')
        if failures:
            raise RuntimeError('任务执行失败：' + '、'.join(failures[:5]))
    finally:
        for client, process in reversed(agents):
            try:
                if client.connected:
                    client.disconnect()
            finally:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()


def main():
    if len(sys.argv) > 1:
        request = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))
    else:
        request = json.load(sys.stdin)
    path = request['nativeLibraries']
    os.environ['MAAFW_BINARY_PATH'] = path
    dll_directory = os.add_dll_directory(path) if sys.platform == 'win32' else None
    try:
        from maa.library import Library
        binding_version = version('maafw')
        framework_version = Library.version()
        number = lambda value: re.match(r'^v?(\d+\.\d+\.\d+)', value)
        binding_number = number(binding_version)
        library_number = number(framework_version)
        if not binding_number or not library_number or binding_number.group(1) != library_number.group(1):
            raise RuntimeError(f'MaaFramework 原生库 {framework_version} 与 Python 绑定 {binding_version} 不匹配')
        if request.get('job') is not None:
            say('[INF] MaaFramework 项目原生运行库 ' + framework_version)
            run(request['job'], framework_version)
        say('MAS_MAA_NATIVE_DONE ' + framework_version)
    finally:
        if dll_directory:
            dll_directory.close()


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        say('MAS_MAA_NATIVE_ERROR ' + str(error).replace('\n', ' ')[:400])
        sys.exit(1)
`
