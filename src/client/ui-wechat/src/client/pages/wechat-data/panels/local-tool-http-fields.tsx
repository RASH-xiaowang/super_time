/**
 * 「公开查询」表单。
 *
 * 一条接口 = 一个固定的 HTTPS 地址 + 若干查询参数。AI 回复只能填这些参数。
 * 湖南高速 ETC 是内置的第一条；这里的「填入示例」用来在删掉之后按同样的字段再建一条。
 */
import type { LocalToolHttpParam } from '@deepseek-ai/dsh-wechat-data/types'
import css from './local-tools.module.css'

export interface HttpParamDraft {
  name: string
  description: string
  required: boolean
  enums: string
}

export interface HttpFormDraft {
  httpUrl: string
  httpResultPath: string
  httpResultLabels: string
  httpParams: HttpParamDraft[]
}

const EMPTY_PARAM: HttpParamDraft = { name: '', description: '', required: true, enums: '' }

export const EMPTY_HTTP_FORM: HttpFormDraft = {
  httpUrl: '',
  httpResultPath: 'data.result',
  httpResultLabels: '',
  httpParams: [{ ...EMPTY_PARAM }],
}

/** 湖南高速 ETC 的表单草稿，与后端种子字段一致。 */
export function hunanEtcDraft(): HttpFormDraft {
  return {
    httpUrl: 'https://etc.hnjt.com.cn/issue-v3/etc-issue-order/certify',
    httpResultPath: 'data.result',
    httpResultLabels: '0 可办理（具备开通ETC资格）\n1 不可办理\n* 未办理',
    httpParams: [
      { name: 'vehiclePlate', description: '车牌号码，例如湘A12345，去掉空格', required: true, enums: '' },
      {
        name: 'vehiclePlateColor',
        description: '车牌颜色枚举',
        required: true,
        enums: 'BLUE 蓝牌\nYELLOW 黄牌\nGRADIENT_GREEN 渐变绿牌\nYELLOW_GREEN_DOUBLE_COLOR 黄绿牌\nBLACK 黑牌\nWHITE 白牌',
      },
    ],
  }
}

/** 从已保存的卡片还原草稿。 */
export function httpDraftFrom(item: {
  httpUrl?: string
  httpResultPath?: string
  httpResultLabels?: Record<string, string>
  httpParams?: readonly LocalToolHttpParam[]
}): HttpFormDraft {
  return {
    httpUrl: item.httpUrl ?? '',
    httpResultPath: item.httpResultPath ?? '',
    httpResultLabels: Object.entries(item.httpResultLabels ?? {}).map(([key, label]) => `${key} ${label}`).join('\n'),
    httpParams: (item.httpParams ?? []).map((param) => ({
      name: param.name,
      description: param.description,
      required: param.required,
      enums: (param.enumValues ?? []).map((value) => {
        const label = param.enumLabels?.[value]
        return label === undefined || label === '' ? value : `${value} ${label}`
      }).join('\n'),
    })),
  }
}

/** 把草稿收成保存入参。失败时返回可读原因。 */
export function parseHttpDraft(form: HttpFormDraft): {
  httpUrl: string
  httpParams: LocalToolHttpParam[]
  httpResultPath: string
  httpResultLabels: Record<string, string>
} | { error: string } {
  const httpParams: LocalToolHttpParam[] = []
  for (const row of form.httpParams) {
    if (row.name.trim() === '' && row.description.trim() === '') continue
    const parsed = parseEnumLines(row.enums)
    if ('error' in parsed) return parsed
    httpParams.push({
      name: row.name.trim(),
      description: row.description.trim(),
      required: row.required,
      ...(parsed.values.length > 0 ? { enumValues: parsed.values, enumLabels: parsed.labels } : {}),
    })
  }
  if (httpParams.length === 0) return { error: '至少要有一个查询参数' }
  const labels = parseLabelLines(form.httpResultLabels)
  if ('error' in labels) return labels
  return {
    httpUrl: form.httpUrl.trim(),
    httpParams,
    httpResultPath: form.httpResultPath.trim(),
    httpResultLabels: labels.value,
  }
}

/**
 * 地址、参数和结果说明。
 * @param props - 当前草稿与回写。
 * @returns 表单片段。
 */
export function HttpLookupFields({ draft, onChange, onUseExample }: {
  draft: HttpFormDraft
  onChange: (next: HttpFormDraft) => void
  onUseExample?: () => void
}): React.JSX.Element {
  const setParam = (index: number, patch: Partial<HttpParamDraft>): void => {
    const httpParams = draft.httpParams.map((row, i) => i === index ? { ...row, ...patch } : row)
    onChange({ ...draft, httpParams })
  }
  return (
    <>
      <div className={css.field}>
        <span className={css.fieldLabel}>查询地址（只填到路径，参数写在下面）</span>
        <input
          className={css.input}
          value={draft.httpUrl}
          placeholder="https://example.com/lookup"
          aria-label="查询地址"
          onChange={(e) => { onChange({ ...draft, httpUrl: e.target.value }) }}
        />
        <button type="button" className={css.btn} onClick={() => { if (onUseExample) onUseExample(); else onChange(hunanEtcDraft()) }}>
          填入湖南高速 ETC
        </button>
      </div>
      {draft.httpParams.map((row, index) => (
        <div className={css.field} key={index}>
          <span className={css.fieldLabel}>参数 {String(index + 1)}</span>
          <input className={css.input} value={row.name} placeholder="参数名，如 vehiclePlate" aria-label={`参数${String(index + 1)}名称`} onChange={(e) => { setParam(index, { name: e.target.value }) }} />
          <input className={css.input} value={row.description} placeholder="给模型看的说明" aria-label={`参数${String(index + 1)}说明`} onChange={(e) => { setParam(index, { description: e.target.value }) }} />
          <textarea className={css.textarea} rows={3} value={row.enums} placeholder={'可选值，每行一个：BLUE 蓝牌\n留空表示不限制'} aria-label={`参数${String(index + 1)}可选值`} onChange={(e) => { setParam(index, { enums: e.target.value }) }} />
          <label className={css.fieldHint}>
            <input type="checkbox" checked={row.required} aria-label={`参数${String(index + 1)}必填`} onChange={(e) => { setParam(index, { required: e.target.checked }) }} />
            {' '}必填
          </label>
        </div>
      ))}
      <button
        type="button"
        className={css.btn}
        onClick={() => { onChange({ ...draft, httpParams: [...draft.httpParams, { ...EMPTY_PARAM }] }) }}
      >添加参数</button>
      <label className={css.field}>
        <span className={css.fieldLabel}>结果字段（JSON 路径，可留空）</span>
        <input className={css.input} value={draft.httpResultPath} placeholder="data.result" aria-label="结果字段" onChange={(e) => { onChange({ ...draft, httpResultPath: e.target.value }) }} />
      </label>
      <label className={css.field}>
        <span className={css.fieldLabel}>结果含义（每行：值 空格 中文；* 表示其余）</span>
        <textarea className={css.textarea} rows={3} value={draft.httpResultLabels} placeholder={'0 可办理\n1 不可办理\n* 未办理'} aria-label="结果含义" onChange={(e) => { onChange({ ...draft, httpResultLabels: e.target.value }) }} />
      </label>
    </>
  )
}

function parseEnumLines(text: string): { values: string[]; labels: Record<string, string> } | { error: string } {
  const values: string[] = []
  const labels: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const space = trimmed.indexOf(' ')
    const value = (space < 0 ? trimmed : trimmed.slice(0, space)).trim()
    const label = space < 0 ? '' : trimmed.slice(space + 1).trim()
    if (value === '') return { error: '可选值不能为空' }
    values.push(value)
    if (label !== '') labels[value] = label
  }
  return { values, labels }
}

function parseLabelLines(text: string): { value: Record<string, string> } | { error: string } {
  const value: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const space = trimmed.indexOf(' ')
    if (space <= 0) return { error: '结果含义每行要写成「值 空格 中文」' }
    const key = trimmed.slice(0, space).trim()
    const label = trimmed.slice(space + 1).trim()
    if (key === '' || label === '') return { error: '结果含义的取值和中文都要填写' }
    value[key] = label
  }
  return { value }
}
