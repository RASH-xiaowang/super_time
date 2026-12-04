/**
 * 创建或编辑自建工具时的试运行。
 *
 * 用当前表单打一次，不保存。公开查询要手填参数；预设封装补上还没固定的参数；
 * 固定回答直接把那段文字显示出来。
 */
import { useState } from 'react'
import { apiPreviewLocalTool } from '../api.ts'
import type { LocalToolParam } from '@deepseek-ai/dsh-wechat-data/types'
import { parseHttpDraft, type HttpFormDraft } from './local-tool-http-fields.tsx'
import css from './local-tools.module.css'

type Kind = 'alias' | 'answer' | 'http'

export function LocalToolProbe(props: {
  kind: Kind
  answer: string
  target: string
  fixed: Record<string, string>
  http: HttpFormDraft
  aliasParams: readonly LocalToolParam[]
}): React.JSX.Element {
  const [samples, setSamples] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState('')
  const [failed, setFailed] = useState(false)
  const fields = probeFields(props)

  const run = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setResult('')
    setFailed(false)
    try {
      const http = props.kind === 'http' ? parseHttpDraft(props.http) : null
      if (http !== null && 'error' in http) {
        setFailed(true)
        setResult(http.error)
        return
      }
      const args: Record<string, string> = {}
      for (const field of fields) {
        const value = (samples[field.name] ?? '').trim()
        if (value !== '') args[field.name] = value
      }
      const preview = await apiPreviewLocalTool({
        kind: props.kind,
        target: props.target,
        fixed: props.fixed,
        answer: props.answer,
        args,
        ...(http !== null && !('error' in http) ? http : {}),
      })
      setFailed(!preview.ok)
      setResult(preview.ok ? (preview.text ?? '') : (preview.error ?? '试运行失败'))
    } catch (e) {
      setFailed(true)
      setResult(e instanceof Error ? e.message : '试运行失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={css.probe} data-guide="tool-probe">
      <span className={css.fieldLabel}>试运行</span>
      <span className={css.fieldHint}>不会保存。用下面的值打一次，看返回对不对。</span>
      {fields.map((field) => (
        <label className={css.field} key={field.name}>
          <span className={css.fieldLabel}>{field.name}{field.required ? ' *' : ''}</span>
          <input
            className={css.input}
            value={samples[field.name] ?? ''}
            placeholder={field.placeholder}
            aria-label={'试运行 ' + field.name}
            onChange={(event) => {
              setSamples((prev) => ({ ...prev, [field.name]: event.target.value }))
            }}
          />
        </label>
      ))}
      <button type="button" className={css.btn} onClick={() => { void run() }} disabled={busy}>
        {busy ? '测试中…' : '测试'}
      </button>
      {result !== '' && (
        <pre className={css.probeResult} data-failed={failed || undefined} role="status">{result}</pre>
      )}
    </div>
  )
}

function probeFields(props: {
  kind: Kind
  http: HttpFormDraft
  aliasParams: readonly LocalToolParam[]
  fixed: Record<string, string>
}): Array<{ name: string; required: boolean; placeholder: string }> {
  if (props.kind === 'http') {
    return props.http.httpParams
      .filter((row) => row.name.trim() !== '')
      .map((row) => ({
        name: row.name.trim(),
        required: row.required,
        placeholder: row.enums.trim().split('\n')[0]?.trim() || row.description || '这次查询用的值',
      }))
  }
  if (props.kind === 'alias') {
    return props.aliasParams
      .filter((param) => (props.fixed[param.name] ?? '').trim() === '')
      .map((param) => ({
        name: param.name,
        required: param.required,
        placeholder: param.note ?? '这次查询用的值',
      }))
  }
  return []
}
