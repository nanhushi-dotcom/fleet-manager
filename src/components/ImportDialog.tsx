import { useRef, useState, type ReactNode } from 'react'
import { describeError } from '../api/fleet'
import {
  dedupeImportRows,
  parseGrid,
  writeRows,
  type ImportIssue,
  type ImportResult,
  type WriteFailure,
} from '../lib/import'
import type { ImportSpec, ImportTemplate } from '../lib/import-specs'
import { buildTemplateWorkbook } from '../lib/import-specs'
import { downloadBytes } from '../lib/xlsx'
import { readFileAsArrayBuffer, readXlsxSheet } from '../lib/xlsx-read'
import { Modal, useToast } from './ui'

/**
 * 错误明细最多渲染这么多行。
 * 校验是逐格收集的，一个 2000 行的文件全错会产生几万条记录，
 * 全塞进 DOM 会把弹层卡死 —— 超出部分只报总数，让用户先去改文件。
 */
const MAX_RENDERED_ISSUES = 300

export type { ImportSpec }

type Stage<T> =
  | { kind: 'idle' }
  | { kind: 'busy'; text: string }
  | { kind: 'error'; message: string }
  | { kind: 'review'; fileName: string; result: ImportResult<T> }
  | {
      kind: 'result'
      ok: number
      failures: WriteFailure[]
      invalid: number
      /** 因「整行与已有数据相同」被跳过的条数 */
      dupExisting: number
      /** 因「同一份文件里重复」被跳过的条数 */
      dupWithinFile: number
    }

/**
 * 生成并下载导入模板。
 *
 * 抽成独立函数是因为页面上那个「下载模板 Excel」按钮也要用它 ——
 * 模板与导入的列定义必须来自同一份 spec，否则用户拿到的模板迟早会和校验规则对不上。
 */
export function downloadImportTemplate<T>(spec: ImportTemplate<T>): void {
  downloadBytes(`${spec.templateName}.xlsx`, buildTemplateWorkbook(spec))
}

export function ImportDialog<T>({
  spec,
  onClose,
  onDone,
}: {
  spec: ImportSpec<T>
  onClose: () => void
  onDone: () => void
}) {
  const toast = useToast()
  const inputRef = useRef<HTMLInputElement>(null)
  const [stage, setStage] = useState<Stage<T>>({ kind: 'idle' })

  const downloadTemplate = () => {
    downloadImportTemplate(spec)
    toast.push('模板已下载，请按「填表说明」工作表填写', 'ok')
  }

  const pick = async (file: File) => {
    if (!/\.xlsx$/i.test(file.name)) {
      setStage({
        kind: 'error',
        message: /\.xls$/i.test(file.name)
          ? `不支持 .xls 旧格式（${file.name}）。请在 Excel / WPS 里「另存为」→ 选「Excel 工作簿 (*.xlsx)」后再导入。`
          : `只能导入 .xlsx 文件，当前选的是「${file.name}」。`,
      })
      return
    }

    setStage({ kind: 'busy', text: '正在读取并校验文件…' })
    try {
      const buffer = await readFileAsArrayBuffer(file)
      const sheet = await readXlsxSheet(buffer)
      const result = parseGrid(sheet.rows, spec.columns, spec.finalize)

      if (result.headerRowIndex < 0) {
        setStage({
          kind: 'error',
          message:
            `在「${sheet.name}」工作表的前 20 行里找不到表头。\n` +
            `需要包含这些列：${spec.columns.map((col) => col.header).join('、')}。\n` +
            '请先用「下载模板 Excel」取得标准模板，把数据填在模板里再导入。',
        })
        return
      }
      if (result.missingRequired.length > 0) {
        setStage({
          kind: 'error',
          message:
            `缺少必填列：${result.missingRequired.join('、')}。\n` +
            '请核对表头文字是否与模板一致（顺序可以不同，但列名必须一致）。',
        })
        return
      }
      if (result.total === 0) {
        setStage({ kind: 'error', message: `「${sheet.name}」工作表里只有表头，没有可导入的数据行。` })
        return
      }
      if (result.overLimit) {
        setStage({
          kind: 'error',
          message: `本次共有 ${result.total} 行，超过单次导入上限。请拆分成多个文件分批导入。`,
        })
        return
      }

      setStage({ kind: 'review', fileName: file.name, result })
    } catch (err) {
      setStage({ kind: 'error', message: describeError(err) })
    } finally {
      // 清空 input，否则连续选同一个文件不会触发 change
      if (inputRef.current) inputRef.current.value = ''
    }
  }

  /**
   * 写入。**写之前先跳过整行完全相同的重复数据**（文件内重复 + 系统里已有）。
   *
   * 「系统里已有」必须现拉一次全量：列表页手上那份可能只加载了一部分
   * （维保页默认只看最近 12 个月），拿它比对会把更早的重复行当成新数据写进去。
   * 拉不到就降级 —— 只做文件内去重，不因为这一步失败挡住整个导入。
   */
  const confirm = async (result: ImportResult<T>) => {
    setStage({ kind: 'busy', text: '正在核对重复数据…' })
    try {
      let existing: unknown[] = []
      if (spec.existing) {
        try {
          existing = await spec.existing()
        } catch (err) {
          console.warn('[导入] 取已有数据失败，本次只做文件内去重：', describeError(err))
        }
      }
      const deduped = dedupeImportRows(result.rows, spec.columns, existing, spec.finalize)
      const dupExisting = deduped.existingCount
      const dupWithinFile = deduped.withinFileCount

      if (deduped.rows.length === 0) {
        setStage({
          kind: 'result',
          ok: 0,
          failures: [],
          invalid: result.issues.length,
          dupExisting,
          dupWithinFile,
        })
        return
      }

      setStage({ kind: 'busy', text: `正在写入 ${deduped.rows.length} 条数据…` })
      const report = await writeRows(
        deduped.rows,
        { bulk: spec.bulk, single: spec.single },
        describeError,
      )
      setStage({
        kind: 'result',
        ok: report.ok,
        failures: report.failures,
        invalid: result.issues.length,
        dupExisting,
        dupWithinFile,
      })
      if (report.ok > 0) onDone()
    } catch (err) {
      setStage({ kind: 'error', message: describeError(err) })
    }
  }

  const title = `批量导入${spec.label}`

  /* -------------------------------------------------------------- idle / busy / error */

  if (stage.kind === 'idle' || stage.kind === 'error') {
    return (
      <ImportShell
        title={title}
        onClose={onClose}
        footer={
          <>
            <button className="btn ghost" onClick={onClose}>
              取消
            </button>
            <button className="btn" onClick={() => inputRef.current?.click()}>
              选择 Excel 文件
            </button>
          </>
        }
      >
          {stage.kind === 'error' ? (
            <div className="notice error" style={{ whiteSpace: 'pre-wrap' }}>
              {stage.message}
            </div>
          ) : (
            <div className="notice info">
              请先用
              <strong>「下载模板 Excel」</strong>
              取得标准模板，按「填表说明」工作表填好后上传。导入前会先整体校验，
              <strong>任何一格不合格都会全部列出、且不会写入任何数据</strong>。
            </div>
          )}
          <div className="import-pick">
            <span className="cell-sub">
              支持的格式：.xlsx（Excel 2007 及以上 / WPS 默认格式）
            </span>
            <button className="btn ghost sm" onClick={downloadTemplate}>
              下载模板 Excel
            </button>
          </div>
          <input
            ref={inputRef}
            type="file"
            accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            style={{ display: 'none' }}
            onChange={(event) => {
              const file = event.target.files?.[0]
              if (file) void pick(file)
            }}
          />
        </ImportShell>
    )
  }

  if (stage.kind === 'busy') {
    return (
      <ImportShell
        title={title}
        onClose={onClose}
        footer={
          <button className="btn ghost" disabled>
            请稍候…
          </button>
        }
      >
        <div className="import-busy">
          <div className="spinner" />
          <span>{stage.text}</span>
        </div>
      </ImportShell>
    )
  }

  /* -------------------------------------------------------------- review */

  if (stage.kind === 'review') {
    const { result, fileName } = stage
    const ok = result.rows.length
    const bad = result.issues.length

    return (
      <ImportShell
        title={title}
        wide
        onClose={onClose}
        footer={
          <>
            <button className="btn ghost" onClick={onClose}>
              取消
            </button>
            <button className="btn" disabled={ok === 0} onClick={() => void confirm(result)}>
              {bad > 0 ? `仅导入校验通过的 ${ok} 条（跳过 ${bad} 条错误）` : `确认导入 ${ok} 条`}
            </button>
          </>
        }
      >
        <div className="import-summary">
          <div>
            文件：<strong>{fileName}</strong>
          </div>
          <div>
            共解析 <strong>{result.total}</strong> 行数据，校验通过 <strong>{ok}</strong> 条
            {bad > 0 ? (
              <>
                ，<span style={{ color: 'var(--danger-fg)' }}>错误 {bad} 处</span>
              </>
            ) : null}
            {result.skipped > 0 ? `，跳过空行 ${result.skipped} 行` : ''}
          </div>
          {result.missingOptional.length > 0 ? (
            <div className="cell-sub">
              文件中没有这些选填列，将按空值处理：{result.missingOptional.join('、')}
            </div>
          ) : null}
          <div className="cell-sub">
            写入时会<strong>自动跳过整行完全相同的数据</strong>：系统里已有的一律不再写入，
            同一份文件里重复的只保留第一条。判定口径是<strong>整行每个字段都一致</strong>，
            只要有一列不同就算作新记录。
          </div>
        </div>

        {bad === 0 ? (
          <div className="notice ok">全部校验通过，可以导入。</div>
        ) : (
          <>
            <div className="notice error">
              以下单元格不合格。<strong>错误行不会写入</strong>，请修正后重新上传，
              或只导入通过的部分。
            </div>
            <IssueTable issues={result.issues} />
          </>
        )}
      </ImportShell>
    )
  }

  /* -------------------------------------------------------------- result */

  const { ok, failures, invalid, dupExisting, dupWithinFile } = stage
  const dupTotal = dupExisting + dupWithinFile
  return (
    <ImportShell
      title={title}
      wide={failures.length > 0}
      onClose={onClose}
      footer={
        <button className="btn" onClick={onClose}>
          完成
        </button>
      }
    >
      <div className="import-summary">
        <div>
          成功写入 <strong>{ok}</strong> 条
          {dupTotal > 0 ? `，跳过重复 ${dupTotal} 条` : ''}
          {invalid > 0 ? `，因校验不通过跳过 ${invalid} 处` : ''}
          {failures.length > 0 ? `，写入失败 ${failures.length} 条` : ''}。
        </div>
        {dupTotal > 0 ? (
          <div className="cell-sub">
            跳过的重复里，{dupExisting} 条是<strong>系统里已经有</strong>的
            {dupWithinFile > 0 ? `，${dupWithinFile} 条是同一份文件里重复的` : ''}。
            判定口径是整行每个字段都相同 —— 只要有一列不同就会正常写入。
          </div>
        ) : null}
      </div>
      {ok > 0 ? <div className="notice ok">数据已更新，列表已刷新。</div> : null}
      {ok === 0 && dupTotal > 0 && failures.length === 0 ? (
        <div className="notice info">
          这些数据系统里已经全部有了（或文件内重复），本次<strong>没有写入任何新记录</strong>。
        </div>
      ) : null}
      {failures.length > 0 ? (
        <>
          <div className="notice error">
            下面这些行在写入数据库时被拒绝（多是重复数据或权限限制）：
          </div>
          <div className="issue-list">
            <table>
              <thead>
                <tr>
                  <th style={{ width: 80 }}>行号</th>
                  <th>失败原因</th>
                </tr>
              </thead>
              <tbody>
                {failures.map((item) => (
                  <tr key={item.excelRow}>
                    <td>第 {item.excelRow} 行</td>
                    <td>{item.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
    </ImportShell>
  )
}

/* ---------------------------------------------------------------- 内部小组件 */

/** 统一的弹层外壳：把 Modal 的调用集中在一处，省得各分支重复 modal-mask 结构 */
function ImportShell({
  title,
  children,
  footer,
  wide,
  onClose,
}: {
  title: string
  children: ReactNode
  footer: ReactNode
  wide?: boolean
  onClose: () => void
}) {
  // 直接复用 ui 的 Modal，保持全站弹层外观一致
  return (
    <Modal title={title} onClose={onClose} footer={footer} wide={wide}>
      {children}
    </Modal>
  )
}

function IssueTable({ issues }: { issues: ImportIssue[] }) {
  const shown = issues.slice(0, MAX_RENDERED_ISSUES)
  return (
    <>
      <div className="issue-list">
        <table>
          <thead>
            <tr>
              <th style={{ width: 72 }}>行号</th>
              <th style={{ width: 130 }}>列</th>
              <th style={{ width: 180 }}>原值</th>
              <th>原因</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((issue, i) => (
              <tr key={`${issue.row}-${issue.header}-${i}`}>
                <td>第 {issue.row} 行</td>
                <td>{issue.header}</td>
                <td className="cell-sub">{issue.raw}</td>
                <td>{issue.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {issues.length > MAX_RENDERED_ISSUES ? (
        <div className="cell-sub" style={{ marginTop: 8 }}>
          仅显示前 {MAX_RENDERED_ISSUES} 条，共 {issues.length} 处错误。
        </div>
      ) : null}
    </>
  )
}
