/**
 * 公开查询：用数据定义一条 HTTPS GET，AI 回复按声明的参数调用。
 *
 * 地址在保存时固定，模型不能改主机，也不能把会话正文塞进请求。
 * 真正发出去时仍走 `readReplyPublicHttps`：只允许公网 HTTPS，内网和回环会被拒绝。
 *
 * 第一条内置数据是湖南高速 ETC。以后同类接口在「本地工具」里新建即可，不用改代码。
 */
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { isBlockedAttachmentHost } from './message-list-attachments.ts'
import { readReplyPublicHttps } from './reply-tools/public-http.ts'
import { replyToolError } from './reply-tools/types.ts'
import type { ReplyToolResult } from './reply-tools/types.ts'
import { withWritableDb } from './db-open.ts'
import { ensureToolConfigSchema, readToolConfig, upsertCustomTool } from './tool-config-store.ts'
import type { CustomToolRecord } from './tool-config-store.ts'
import { taskDbPath, taskStoreExists } from './task-db.ts'
import type { LocalToolHttpParam, LocalToolInput } from '../types-local-tools.ts'

const PARAM_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,40}$/
const RESULT_PATH_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*){0,3}$/
const PARAM_MAX = 8
const ENUM_MAX = 12
const LABEL_MAX = 80

export interface HttpLookupSpec {
  params: LocalToolHttpParam[]
  resultPath: string
  resultLabels: Record<string, string>
}

export interface HttpLookupTool {
  name: string
  title: string
  description: string
  url: string
  spec: HttpLookupSpec
}

/** 湖南高速 ETC 的调用名。种子只安装一次，删掉后不会自动加回来。 */
export const HUNAN_ETC_NAME = 'hunan_etc'

const HUNAN_ETC_COLORS: ReadonlyArray<readonly [string, string]> = [
  ['BLUE', '蓝牌'],
  ['YELLOW', '黄牌'],
  ['GRADIENT_GREEN', '渐变绿牌'],
  ['YELLOW_GREEN_DOUBLE_COLOR', '黄绿牌'],
  ['BLACK', '黑牌'],
  ['WHITE', '白牌'],
]

/** 把公开查询说明收成可存进 `answer` 列的 JSON。 */
export function serializeHttpSpec(spec: HttpLookupSpec): string {
  return JSON.stringify(spec)
}

/** 从 `answer` 列还原公开查询。坏 JSON 返回 null，调用时跳过而不是当成固定回答。 */
export function parseHttpSpec(raw: string): HttpLookupSpec | null {
  try {
    const value = JSON.parse(raw) as unknown
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
    const record = value as Record<string, unknown>
    if (!Array.isArray(record['params'])) return null
    const params: LocalToolHttpParam[] = []
    for (const item of record['params']) {
      if (typeof item !== 'object' || item === null) return null
      const row = item as Record<string, unknown>
      if (typeof row['name'] !== 'string' || typeof row['description'] !== 'string') return null
      const enumValues = Array.isArray(row['enumValues'])
        ? row['enumValues'].filter((entry): entry is string => typeof entry === 'string')
        : []
      const enumLabels = plainLabels(row['enumLabels'])
      params.push({
        name: row['name'],
        description: row['description'],
        required: row['required'] !== false,
        ...(enumValues.length > 0 ? { enumValues } : {}),
        ...(Object.keys(enumLabels).length > 0 ? { enumLabels } : {}),
      })
    }
    return {
      params,
      resultPath: typeof record['resultPath'] === 'string' ? record['resultPath'] : '',
      resultLabels: plainLabels(record['resultLabels']),
    }
  } catch {
    return null
  }
}

/** 校验界面提交的公开查询，成功时给出可落库的地址和说明。 */
export function validateHttpLookup(input: LocalToolInput): { ok: true; url: string; spec: HttpLookupSpec } | { ok: false; error: string } {
  const urlText = (typeof input.httpUrl === 'string' ? input.httpUrl : '').trim()
  let url: URL
  try {
    url = new URL(urlText)
  } catch {
    return { ok: false, error: '查询地址不是合法的 URL' }
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return { ok: false, error: '查询地址必须是不带账号、查询串和锚点的 HTTPS 地址' }
  }
  if (isBlockedAttachmentHost(url.hostname)) {
    return { ok: false, error: '查询地址不能指向本机或内网' }
  }
  const params = normalizeParams(input.httpParams)
  if (!params.ok) return params
  if (params.value.length === 0) return { ok: false, error: '至少要有一个查询参数' }
  if (params.value.length > PARAM_MAX) return { ok: false, error: `查询参数不超过 ${String(PARAM_MAX)} 个` }
  const names = new Set(params.value.map((item) => item.name))
  if (names.size !== params.value.length) return { ok: false, error: '查询参数名不能重复' }
  const resultPath = (typeof input.httpResultPath === 'string' ? input.httpResultPath : '').trim()
  if (resultPath !== '' && !RESULT_PATH_RE.test(resultPath)) {
    return { ok: false, error: '结果路径只能是用点分开的字段名，例如 data.result' }
  }
  const labels = normalizeLabels(input.httpResultLabels)
  if (!labels.ok) return labels
  return { ok: true, url: url.origin + url.pathname, spec: { params: params.value, resultPath, resultLabels: labels.value } }
}

/** 启用中的公开查询（会先确保湖南高速 ETC 已安装一次）。 */
export function loadEnabledHttpLookups(decryptedDir: string): HttpLookupTool[] {
  ensureHttpLookupSeeds(decryptedDir)
  const out: HttpLookupTool[] = []
  for (const record of readToolConfig(decryptedDir).custom) {
    if (!record.enabled || record.kind !== 'http') continue
    const tool = httpLookupFromRecord(record)
    if (tool !== null) out.push(tool)
  }
  return out
}

/** 第一次见到这个数据根时写入湖南高速 ETC。已经装过或用户删掉后不再写回。 */
export function ensureHttpLookupSeeds(decryptedDir: string): void {
  if (seedMarked(decryptedDir, HUNAN_ETC_NAME)) return
  const exists = readToolConfig(decryptedDir).custom.some((item) => item.name === HUNAN_ETC_NAME)
  if (!exists) upsertCustomTool(decryptedDir, hunanEtcRecord())
  markSeed(decryptedDir, HUNAN_ETC_NAME)
}

/** 模型看到的工具定义。参数名与接口查询串一致。 */
export function httpLookupSchema(tool: HttpLookupTool): ToolSchema {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const param of tool.spec.params) {
    const hint = enumHint(param)
    properties[param.name] = {
      type: 'string',
      minLength: 1,
      maxLength: 80,
      description: hint === '' ? param.description : `${param.description}。${hint}`,
      ...(param.enumValues !== undefined && param.enumValues.length > 0 ? { enum: [...param.enumValues] } : {}),
    }
    if (param.required) required.push(param.name)
  }
  return {
    name: tool.name,
    description: tool.description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
  }
}

/**
 * 执行一次公开查询。
 * @param read - 测试注入的读取函数；缺省走公网 HTTPS。
 */
export async function executeHttpLookup(
  tool: HttpLookupTool,
  args: unknown,
  signal: AbortSignal,
  read: typeof readReplyPublicHttps = readReplyPublicHttps,
): Promise<ReplyToolResult> {
  const checked = checkArgs(tool, args)
  if (!checked.ok) return replyToolError('invalid_tool_arguments')
  const url = new URL(tool.url)
  for (const [key, value] of Object.entries(checked.values)) url.searchParams.set(key, value)
  const response = await read(url.toString(), { signal })
  const body = parseBody(response.text)
  const value = tool.spec.resultPath === '' ? body : readPath(body, tool.spec.resultPath)
  const text = value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value)
  const label = labelOf(text, tool.spec.resultLabels)
  const info = siblingInfo(body, tool.spec.resultPath)
  return {
    ok: true,
    data: {
      value: text.slice(0, 200),
      ...(label === '' ? {} : { label }),
      ...(info === '' ? {} : { info: info.slice(0, 200) }),
      body: JSON.stringify(body).slice(0, 1500),
    },
    sources: [{ title: tool.title, url: tool.url, fetchedAt: new Date().toISOString() }],
  }
}

/** 记录 → 可执行的公开查询。说明坏了就返回 null。 */
export function httpLookupFromRecord(record: CustomToolRecord): HttpLookupTool | null {
  if (record.kind !== 'http') return null
  const spec = parseHttpSpec(record.answer)
  if (spec === null || record.target === '') return null
  return { name: record.name, title: record.title, description: record.description, url: record.target, spec }
}

function hunanEtcRecord(): CustomToolRecord {
  const colors = Object.fromEntries(HUNAN_ETC_COLORS)
  const spec: HttpLookupSpec = {
    params: [
      { name: 'vehiclePlate', description: '车牌号码，例如湘A12345，去掉空格', required: true },
      {
        name: 'vehiclePlateColor',
        description: '车牌颜色枚举',
        required: true,
        enumValues: HUNAN_ETC_COLORS.map(([value]) => value),
        enumLabels: colors,
      },
    ],
    resultPath: 'data.result',
    resultLabels: {
      '0': '可办理（具备开通ETC资格）',
      '1': '不可办理',
      '*': '未办理',
    },
  }
  return {
    name: HUNAN_ETC_NAME,
    title: '湖南高速ETC',
    description: '查询湖南高速 ETC 办理资格。用户要求湖南高速ETC结果，或发来车牌照片，或文字里有车牌和颜色时调用。从图片或文字读取车牌与颜色，没看到不要猜。按返回的 label 说明资格，并转述 info。',
    kind: 'http',
    target: 'https://etc.hnjt.com.cn/issue-v3/etc-issue-order/certify',
    fixed: {},
    answer: serializeHttpSpec(spec),
    expose: ['vehiclePlate', 'vehiclePlateColor'],
    enabled: true,
    updatedAt: Date.now(),
  }
}

function enumHint(param: LocalToolHttpParam): string {
  const values = param.enumValues ?? []
  if (values.length === 0) return ''
  return values.map((value) => {
    const label = param.enumLabels?.[value]
    return label === undefined || label === '' ? value : `${value} ${label}`
  }).join('；')
}

function normalizeParams(raw: LocalToolHttpParam[] | undefined): { ok: true; value: LocalToolHttpParam[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: true, value: [] }
  const value: LocalToolHttpParam[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) return { ok: false, error: '查询参数格式不对' }
    const name = (typeof item.name === 'string' ? item.name : '').trim()
    const description = (typeof item.description === 'string' ? item.description : '').trim()
    if (!PARAM_NAME_RE.test(name)) return { ok: false, error: `参数名「${name || '（空）'}」需为字母开头的英文` }
    if (description === '') return { ok: false, error: `参数「${name}」缺少说明` }
    if (description.length > 200) return { ok: false, error: `参数「${name}」的说明不超过 200 字` }
    const enums = normalizeEnum(item)
    if (!enums.ok) return enums
    value.push({
      name,
      description,
      required: item.required !== false,
      ...(enums.values.length > 0 ? { enumValues: enums.values, enumLabels: enums.labels } : {}),
    })
  }
  return { ok: true, value }
}

function normalizeEnum(item: LocalToolHttpParam): { ok: true; values: string[]; labels: Record<string, string> } | { ok: false; error: string } {
  const values = (item.enumValues ?? []).map((entry) => entry.trim()).filter((entry) => entry !== '')
  if (values.length > ENUM_MAX) return { ok: false, error: `参数「${item.name}」的可选值不超过 ${String(ENUM_MAX)} 个` }
  if (new Set(values).size !== values.length) return { ok: false, error: `参数「${item.name}」的可选值重复了` }
  const labels: Record<string, string> = {}
  for (const value of values) {
    if (value.length > 80) return { ok: false, error: `可选值「${value.slice(0, 20)}」过长` }
    const label = (item.enumLabels?.[value] ?? '').trim()
    if (label.length > LABEL_MAX) return { ok: false, error: `可选值「${value}」的说明过长` }
    if (label !== '') labels[value] = label
  }
  return { ok: true, values, labels }
}

function normalizeLabels(raw: Record<string, string> | undefined): { ok: true; value: Record<string, string> } | { ok: false; error: string } {
  const value: Record<string, string> = {}
  if (raw === undefined) return { ok: true, value }
  const entries = Object.entries(raw)
  if (entries.length > ENUM_MAX) return { ok: false, error: '结果说明不超过 12 条' }
  for (const [key, label] of entries) {
    const name = key.trim()
    const text = (typeof label === 'string' ? label : '').trim()
    if (name === '' || name.length > 40 || text === '' || text.length > LABEL_MAX) {
      return { ok: false, error: '结果说明的取值和中文都要填写，且不能过长' }
    }
    value[name] = text
  }
  return { ok: true, value }
}

function checkArgs(tool: HttpLookupTool, args: unknown): { ok: true; values: Record<string, string> } | { ok: false } {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return { ok: false }
  const record = args as Record<string, unknown>
  const allowed = new Set(tool.spec.params.map((item) => item.name))
  if (Object.keys(record).some((key) => !allowed.has(key))) return { ok: false }
  const values: Record<string, string> = {}
  for (const param of tool.spec.params) {
    const raw = record[param.name]
    if (raw === undefined || raw === '') {
      if (param.required) return { ok: false }
      continue
    }
    if (typeof raw !== 'string') return { ok: false }
    const text = raw.trim()
    if (text === '' || text.length > 80) return { ok: false }
    if (param.enumValues !== undefined && param.enumValues.length > 0 && !param.enumValues.includes(text)) return { ok: false }
    values[param.name] = text
  }
  return { ok: true, values }
}

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return { text: text.slice(0, 1500) }
  }
}

function readPath(body: unknown, path: string): unknown {
  let current = body
  for (const part of path.split('.')) {
    if (part === '__proto__' || part === 'constructor' || part === 'prototype') return undefined
    if (typeof current !== 'object' || current === null || Array.isArray(current)) return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function siblingInfo(body: unknown, path: string): string {
  if (path === '' || !path.includes('.')) return ''
  const parent = readPath(body, path.slice(0, path.lastIndexOf('.')))
  if (typeof parent !== 'object' || parent === null || Array.isArray(parent)) return ''
  const info = (parent as Record<string, unknown>)['info']
  return typeof info === 'string' ? info : ''
}

function labelOf(value: string, labels: Record<string, string>): string {
  if (value !== '' && labels[value] !== undefined) return labels[value]
  return labels['*'] ?? ''
}

function plainLabels(raw: unknown): Record<string, string> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string' && key.trim() !== '') out[key] = value
  }
  return out
}

function seedMarked(decryptedDir: string, name: string): boolean {
  if (!taskStoreExists(decryptedDir)) return false
  try {
    return withWritableDb(taskDbPath(decryptedDir), (db) => {
      ensureSeedTable(db)
      const row = db.prepare('SELECT name FROM tool_http_seed WHERE name = ?').get(name) as { name?: string } | undefined
      return row?.name === name
    })
  } catch {
    return false
  }
}

function markSeed(decryptedDir: string, name: string): void {
  mkdirSync(dirname(taskDbPath(decryptedDir)), { recursive: true })
  withWritableDb(taskDbPath(decryptedDir), (db) => {
    ensureToolConfigSchema(db)
    ensureSeedTable(db)
    db.prepare('INSERT INTO tool_http_seed (name, state) VALUES (?, ?) ON CONFLICT(name) DO NOTHING').run(name, 'installed')
  })
}

function ensureSeedTable(db: { exec: (sql: string) => void }): void {
  db.exec(`CREATE TABLE IF NOT EXISTS tool_http_seed (
    name TEXT PRIMARY KEY,
    state TEXT NOT NULL
  )`)
}
