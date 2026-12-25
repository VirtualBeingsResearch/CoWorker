import { useId, useState } from 'react'
import { DataTable, TimelineFeed, type DataTableColumn } from '@coworker/ui/patterns'
import { Button } from '@coworker/ui/primitives'
import { useText } from '../text'
import { Demo } from '../ui'

type ModelRow = { id: string; model: string; calls: number; tokens: string; cache: string }

export function TablesSection() {
  const text = useText()
  const tableTitle = useId()
  const [entries, setEntries] = useState([
    {
      id: 'e1',
      time: '14:02',
      text: text('开始整理周报草稿', 'Started drafting the weekly report'),
    },
    {
      id: 'e2',
      time: '14:05',
      text: text('调用搜索工具查证数据', 'Called the search tool to verify figures'),
    },
    {
      id: 'e3',
      time: '14:09',
      text: text('等待人物确认行程', 'Waiting for the person to confirm the trip'),
    },
  ])

  const rows: ModelRow[] = [
    { id: 'm1', model: 'demo-model-large', calls: 42, tokens: '12.4k', cache: '71%' },
    { id: 'm2', model: 'demo-model-small', calls: 96, tokens: '6.1k', cache: '88%' },
    { id: 'm3', model: 'demo-model-reasoning', calls: 7, tokens: '3.9k', cache: '42%' },
  ]

  const columns: DataTableColumn<ModelRow>[] = [
    { id: 'model', header: text('模型', 'Model'), cell: (row) => row.model, rowHeader: true },
    { id: 'calls', header: text('调用', 'Calls'), cell: (row) => row.calls },
    {
      id: 'tokens',
      header: 'Token',
      sort: 'descending',
      cell: (row) => row.tokens,
      cellProps: (row) => ({ title: row.tokens }),
    },
    { id: 'cache', header: text('缓存', 'Cache'), cell: (row) => row.cache },
  ]

  const wideColumns: DataTableColumn<ModelRow>[] = [
    ...columns,
    { id: 'latency', header: text('延迟', 'Latency'), cell: () => '310ms' },
    { id: 'retry', header: text('重试', 'Retries'), cell: () => '0' },
    { id: 'region', header: text('区域', 'Region'), cell: () => 'cn-north' },
    { id: 'owner', header: text('负责人', 'Owner'), cell: () => text('照看者', 'Keeper') },
    { id: 'note', header: text('备注', 'Note'), cell: () => text('样例数据', 'Sample data') },
  ]

  function appendEntry() {
    const stamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    setEntries((current) => [
      ...current,
      {
        id: `e${current.length + 1}`,
        time: stamp,
        text: text('追加了新的日志条目', 'Appended a new log entry'),
      },
    ])
  }

  return (
    <>
      <Demo
        title={['DataTable', 'DataTable']}
        caption={[
          '行表头与排序标记由列声明；rows 为空时渲染空态；横向放不下时表格区域可键盘滚动。',
          'Row headers and sort markers come from column declarations; empty rows render the empty state; overflowing tables scroll with keyboard access.',
        ]}
      >
        <h3 id={tableTitle} className="demo-example-title">
          {text('模型用量', 'Model usage')}
        </h3>
        <DataTable<ModelRow>
          labelledBy={tableTitle}
          rows={rows}
          columns={columns}
          rowKey={(row) => row.id}
          empty={text('暂无模型调用', 'No model calls yet')}
        />
      </Demo>
      <Demo
        title={['横向溢出', 'Horizontal overflow']}
        caption={[
          '缩窄窗口试试键盘 Tab 进入表格区域后用方向键滚动。',
          'Narrow the window and try Tab into the table region, then scroll with arrow keys.',
        ]}
      >
        <DataTable<ModelRow>
          label={text('宽表样例')}
          className="demo-wide-table"
          rows={rows}
          columns={wideColumns}
          rowKey={(row) => row.id}
          empty={text('暂无数据', 'No data')}
        />
      </Demo>
      <Demo
        title={['TimelineFeed', 'TimelineFeed']}
        caption={[
          'role=log 的具名滚动区，新条目会被礼貌地播报。',
          'A named role=log scroll region; new entries are announced politely.',
        ]}
      >
        <TimelineFeed className="demo-feed">
          {entries.map((entry) => (
            <div key={entry.id} className="demo-feed-row">
              <time>{entry.time}</time>
              <span>{entry.text}</span>
            </div>
          ))}
        </TimelineFeed>
        <Button size="sm" onClick={appendEntry}>
          {text('追加条目', 'Append entry')}
        </Button>
      </Demo>
    </>
  )
}
