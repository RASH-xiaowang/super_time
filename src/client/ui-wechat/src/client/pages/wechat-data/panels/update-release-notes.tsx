/**
 * 设置里「软件更新」的更新说明。只渲染解析后的标题和条目，不插入原始 HTML。
 */
import type { JSX } from 'react'
import { parseReleaseNotes } from './update-release-notes.ts'
import css from './update-release-notes.module.css'

export function UpdateReleaseNotes({ notes }: { notes: string }): JSX.Element | null {
  const view = parseReleaseNotes(notes)
  if (view.sections.length === 0 && view.notes.length === 0) return null
  return (
    <div className={css.notes} aria-label="更新说明">
      {view.sections.map((section) => (
        <section key={section.title} className={css.section}>
          {section.title !== '' ? <h3 className={css.title}>{section.title}</h3> : null}
          {section.items.length > 0 ? (
            <ul className={css.list}>
              {section.items.map((item) => (
                <li key={item} className={css.item}>{item}</li>
              ))}
            </ul>
          ) : null}
        </section>
      ))}
      {view.notes.length > 0 ? (
        <div className={css.meta}>
          {view.notes.map((note) => (
            <p key={note} className={css.metaLine}>{note}</p>
          ))}
        </div>
      ) : null}
    </div>
  )
}
