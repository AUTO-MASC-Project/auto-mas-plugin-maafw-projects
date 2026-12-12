// ProjectInterface v2.8 hotkey options: map a "Ctrl+Alt+A" style text to the key codes of the active controller.

export type HotkeyController = 'Win32' | 'Adb'
type Resolved = { primary: number; modifiers: number[] }

const aliases: Record<string, string> = {
  CONTROL: 'CTRL', CTL: 'CTRL', OPTION: 'ALT', COMMAND: 'META', CMD: 'META', WIN: 'META', WINDOWS: 'META', SUPER: 'META',
  ESC: 'ESCAPE', RETURN: 'ENTER', SPACEBAR: 'SPACE', ARROWLEFT: 'LEFT', ARROWRIGHT: 'RIGHT', ARROWUP: 'UP', ARROWDOWN: 'DOWN',
  PGUP: 'PAGEUP', PGDN: 'PAGEDOWN', DEL: 'DELETE', INS: 'INSERT', BACKTICK: 'GRAVE', BACKQUOTE: 'GRAVE', APOSTROPHE: 'QUOTE',
  EQUAL: 'EQUALS', ADD: 'NUMPADADD', SUBTRACT: 'NUMPADSUBTRACT',
}
const modifiers = new Set(['CTRL', 'ALT', 'SHIFT', 'META'])
const punctuation: Record<string, string> = {
  '-': 'MINUS', '=': 'EQUALS', ',': 'COMMA', '.': 'PERIOD', '/': 'SLASH', '\\': 'BACKSLASH', ';': 'SEMICOLON', "'": 'QUOTE',
  '`': 'GRAVE', '[': 'BRACKETLEFT', ']': 'BRACKETRIGHT',
}
const win32: Record<string, number> = {
  BACKSPACE: 0x08, TAB: 0x09, ENTER: 0x0D, SHIFT: 0x10, CTRL: 0x11, ALT: 0x12, PAUSE: 0x13, CAPSLOCK: 0x14, ESCAPE: 0x1B,
  SPACE: 0x20, PAGEUP: 0x21, PAGEDOWN: 0x22, END: 0x23, HOME: 0x24, LEFT: 0x25, UP: 0x26, RIGHT: 0x27, DOWN: 0x28,
  PRINTSCREEN: 0x2C, INSERT: 0x2D, DELETE: 0x2E, META: 0x5B, MULTIPLY: 0x6A, PLUS: 0x6B, DECIMAL: 0x6E, DIVIDE: 0x6F,
  NUMPADMULTIPLY: 0x6A, NUMPADADD: 0x6B, NUMPADSUBTRACT: 0x6D, NUMPADDECIMAL: 0x6E, NUMPADDIVIDE: 0x6F, NUMLOCK: 0x90,
  SCROLLLOCK: 0x91, SEMICOLON: 0xBA, EQUALS: 0xBB, COMMA: 0xBC, MINUS: 0xBD, PERIOD: 0xBE, SLASH: 0xBF, GRAVE: 0xC0,
  BRACKETLEFT: 0xDB, BACKSLASH: 0xDC, BRACKETRIGHT: 0xDD, QUOTE: 0xDE,
}
const adb: Record<string, number> = {
  LEFT: 21, RIGHT: 22, UP: 19, DOWN: 20, ALT: 57, SHIFT: 59, TAB: 61, SPACE: 62, ENTER: 66, BACKSPACE: 67, GRAVE: 68, MINUS: 69,
  EQUALS: 70, BRACKETLEFT: 71, BRACKETRIGHT: 72, BACKSLASH: 73, SEMICOLON: 74, QUOTE: 75, SLASH: 76, PLUS: 81, PAGEUP: 92,
  PAGEDOWN: 93, ESCAPE: 111, DELETE: 112, CTRL: 113, CAPSLOCK: 115, SCROLLLOCK: 116, META: 117, PRINTSCREEN: 120, PAUSE: 121,
  HOME: 122, END: 123, INSERT: 124, NUMLOCK: 143, DIVIDE: 154, MULTIPLY: 155, DECIMAL: 158, NUMPADDIVIDE: 154,
  NUMPADMULTIPLY: 155, NUMPADSUBTRACT: 156, NUMPADADD: 157, NUMPADDECIMAL: 158, COMMA: 55, PERIOD: 56,
}

function canonical(value: string): string {
  if (value === ' ') return 'SPACE'
  const trimmed = value.trim()
  if (Object.hasOwn(punctuation, trimmed)) return punctuation[trimmed]
  let name = trimmed.replace(/[\s_-]+/g, '').toUpperCase()
  if (/^KEY[A-Z]$/.test(name)) name = name.slice(-1)
  else if (/^DIGIT\d$/.test(name)) name = name.slice(-1)
  return aliases[name] ?? punctuation[name] ?? name
}

function keycode(key: string, controller: string): number {
  if (controller === 'Win32') {
    if (/^[A-Z0-9]$/.test(key)) return key.charCodeAt(0)
    const fn = /^F([1-9]|1\d|2[0-4])$/.exec(key)
    if (fn) return 0x70 + Number(fn[1]) - 1
    const pad = /^NUMPAD(\d)$/.exec(key)
    if (pad) return 0x60 + Number(pad[1])
    if (Object.hasOwn(win32, key)) return win32[key]
    throw new Error(`Win32 不支持快捷键: ${key}`)
  }
  if (controller === 'Adb') {
    if (/^[A-Z]$/.test(key)) return 29 + key.charCodeAt(0) - 65
    if (/^\d$/.test(key)) return 7 + Number(key)
    const fn = /^F([1-9]|1[0-2])$/.exec(key)
    if (fn) return 131 + Number(fn[1]) - 1
    const pad = /^NUMPAD(\d)$/.exec(key)
    if (pad) return 144 + Number(pad[1])
    if (Object.hasOwn(adb, key)) return adb[key]
    throw new Error(`Adb 不支持快捷键: ${key}`)
  }
  throw new Error(`暂不支持 ${controller} 控制器的 hotkey 键码映射`)
}

export function resolveHotkey(value: string, controller: string): Resolved {
  const parts = value.split('+').map(canonical)
  if (!parts.length || parts.some(part => !part)) throw new Error(`快捷键格式无效: ${JSON.stringify(value)}`)
  if (parts.length > 3) throw new Error('PI v2.8 hotkey 最多支持两个修饰键和一个主键')
  if (new Set(parts).size !== parts.length) throw new Error(`快捷键包含重复按键: ${value}`)
  const bad = parts.slice(0, -1).filter(part => !modifiers.has(part))
  if (bad.length) throw new Error(`组合键主键之前只能是 Ctrl/Alt/Shift/Meta: ${bad.join(', ')}`)
  const codes = parts.map(part => keycode(part, controller))
  return { primary: codes[codes.length - 1], modifiers: codes.slice(0, -1) }
}

/** Every spelling a pipeline may use for one hotkey field. They must be whole string values. */
export function hotkeyPlaceholders(field: string): Set<string> {
  return new Set([
    `{${field}}`, `{${field}}.primary`, `{${field}}.modifier1`, `{${field}}.modifier2`,
    `{${field}.primary}`, `{${field}.modifier1}`, `{${field}.modifier2}`,
  ])
}

export function hotkeyValues(field: string, resolved: Resolved): Map<string, number> {
  const values = new Map<string, number>([
    [`{${field}}`, resolved.primary], [`{${field}}.primary`, resolved.primary], [`{${field}.primary}`, resolved.primary],
  ])
  resolved.modifiers.forEach((code, index) => {
    values.set(`{${field}}.modifier${index + 1}`, code)
    values.set(`{${field}.modifier${index + 1}}`, code)
  })
  return values
}
