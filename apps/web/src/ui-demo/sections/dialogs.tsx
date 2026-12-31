import { dc } from '../demoStyles'
import { useRef, useState } from 'react'
import { Button, Field, Input, Modal, Select, useToast } from '@coworker/ui/primitives'
import {
  ConfirmAction,
  ConfirmDialog,
  Dialog,
  Drawer,
  Feedback,
  NoticeBanner,
  StepFlow,
  StepItem,
  useConfirm,
} from '@coworker/ui/patterns'
import { useText } from '../text'
import { Demo, Row } from '../ui'

export function DialogsSection() {
  const text = useText()
  const notify = useToast()
  const [open, setOpen] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [confirmPrimary, setConfirmPrimary] = useState(false)
  const [confirmTyping, setConfirmTyping] = useState(false)
  const [busy, setBusy] = useState(false)
  const [dialogSize, setDialogSize] = useState<'sm' | 'md' | 'lg' | null>(null)
  const [drawerSide, setDrawerSide] = useState<'end' | 'start' | null>(null)
  const firstField = useRef<HTMLInputElement>(null)
  const drawerName = useRef<HTMLInputElement>(null)
  const request = useConfirm()

  function confirmRemove() {
    setBusy(true)
    setTimeout(() => {
      setBusy(false)
      setConfirming(false)
      notify({ message: text('已移除访问密钥', 'Access key removed') })
    }, 800)
  }

  async function requestArchive() {
    const ok = await request({
      title: text('归档这个项目？', 'Archive this project?'),
      description: text(
        '归档后项目转为只读，可随时恢复。',
        'Archived projects become read-only and can be restored.',
      ),
      tone: 'primary',
      confirmLabel: text('归档', 'Archive'),
      // A failing async action keeps the dialog open with the error inline.
      onConfirm: async () => {
        await new Promise((resolve) => setTimeout(resolve, 600))
      },
    })
    if (ok) notify({ message: text('已归档', 'Archived') })
  }

  async function requestPublish() {
    const ok = await request({
      title: text('发布失败演示', 'Publish failure demo'),
      description: text(
        '模拟异步发布失败：错误内联显示后可以重试或取消。',
        'A failing async publish: the error shows inline, then retry or cancel.',
      ),
      tone: 'danger',
      confirmLabel: text('重试发布', 'Retry publish'),
      onConfirm: async () => {
        await new Promise((resolve) => setTimeout(resolve, 500))
        throw new Error(text('发布通道暂时不可用', 'The release channel is unavailable'))
      },
    })
    if (!ok) notify({ message: text('已取消发布', 'Publish cancelled') })
  }

  return (
    <>
      <Demo
        title={['Modal', 'Modal']}
        caption={[
          '挂载即打开，原生 top layer 管理焦点；dismissOnBackdrop 允许点击遮罩关闭；弹窗内的浮层挂进弹窗自身。',
          'Mounts open with native top-layer focus containment; dismissOnBackdrop closes on backdrop clicks; surfaces inside the dialog portal into the dialog itself.',
        ]}
      >
        <Button onClick={() => setOpen(true)}>{text('打开对话框', 'Open dialog')}</Button>
        {open && (
          <Modal
            aria-label={text('示例对话框')}
            initialFocus={firstField}
            dismissOnBackdrop
            onDismiss={() => setOpen(false)}
          >
            <form
              onSubmit={(event) => {
                event.preventDefault()
                setOpen(false)
                notify({ message: text('设置已保存', 'Settings saved') })
              }}
            >
              <div className={dc('demo-stage-col')}>
                <h3 className={dc('demo-example-title')}>{text('示例设置', 'Example settings')}</h3>
                <label className={dc('demo-field')} htmlFor="demo-dialog-name">
                  <span>{text('名称', 'Name')}</span>
                  <Input id="demo-dialog-name" ref={firstField} required />
                </label>
                <Select
                  name="demo-dialog-channel"
                  aria-label={text('对话框内的选择')}
                  defaultValue="chat"
                  options={[
                    { value: 'chat', label: text('聊天', 'Chat') },
                    { value: 'mail', label: text('邮件', 'Mail') },
                  ]}
                />
                <Row>
                  <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
                    {text('取消', 'Cancel')}
                  </Button>
                  <Button type="submit" variant="primary" size="sm">
                    {text('保存', 'Save')}
                  </Button>
                </Row>
              </div>
            </form>
          </Modal>
        )}
      </Demo>
      <Demo
        title={['Dialog', 'Dialog']}
        caption={[
          '标题 + 独立滚动正文 + 固定页脚的结构化弹窗；closeLabel 渲染右上角关闭按钮，busy 锁定全部退出路径。',
          'A structured surface with a fixed header, scrolling body and footer; closeLabel renders the corner button and busy locks every exit.',
        ]}
      >
        <Row>
          {(['sm', 'md', 'lg'] as const).map((size) => (
            <Button key={size} size="sm" onClick={() => setDialogSize(size)}>
              {text(`Dialog ${size}`, `Dialog ${size}`)}
            </Button>
          ))}
        </Row>
        {dialogSize && (
          <Dialog
            size={dialogSize}
            title={text('接入新通道', 'Connect a channel')}
            eyebrow={text('通道配置', 'Channel setup')}
            description={text(
              '正文可独立滚动，页脚固定在底部。',
              'The body scrolls on its own; the footer stays put.',
            )}
            closeLabel={text('关闭', 'Close')}
            footer={
              <>
                <Button variant="ghost" onClick={() => setDialogSize(null)}>
                  {text('取消', 'Cancel')}
                </Button>
                <Button variant="primary" onClick={() => setDialogSize(null)}>
                  {text('接入', 'Connect')}
                </Button>
              </>
            }
            onDismiss={() => setDialogSize(null)}
          >
            <div className={dc('demo-stage-col')}>
              <Field label={text('显示名称', 'Display name')} required>
                {(props) => (
                  <Input {...props} placeholder={text('例如 通知机器人', 'e.g. Notifier')} />
                )}
              </Field>
              <Select
                name="demo-dialog-kind"
                aria-label={text('通道类型', 'Channel kind')}
                defaultValue="im"
                options={[
                  { value: 'im', label: text('即时消息', 'Instant messaging') },
                  { value: 'mail', label: text('邮件', 'Mail') },
                  { value: 'webhook', label: 'Webhook' },
                ]}
              />
              {/* Tall filler so the body scrolls independently of the footer. */}
              <p className={dc('demo-caption')}>
                {text('滚动区域演示', 'Scroll region demo')} — Lorem ipsum dolor sit amet,
                consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore
                magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris
                nisi ut aliquip ex ea commodo consequat. Duis aute irure dolor in reprehenderit in
                voluptate velit esse cillum dolore eu fugiat nulla pariatur.
              </p>
            </div>
          </Dialog>
        )}
      </Demo>
      <Demo
        title={['Drawer', 'Drawer']}
        caption={[
          '贴边满高抽屉：side 选择贴附侧，移动端自动占满整宽；内部浮层挂进抽屉 dialog。',
          'A full-height side panel: side picks the edge, narrow viewports go full width; inner surfaces portal into the drawer dialog.',
        ]}
      >
        <Row>
          <Button size="sm" onClick={() => setDrawerSide('end')}>
            {text('右侧抽屉', 'End drawer')}
          </Button>
          <Button size="sm" onClick={() => setDrawerSide('start')}>
            {text('左侧抽屉', 'Start drawer')}
          </Button>
        </Row>
        {drawerSide && (
          <Drawer
            side={drawerSide}
            size="md"
            title={text('编辑通道', 'Edit channel')}
            eyebrow={text('抽屉表单', 'Drawer form')}
            description={text('抽屉底部可固定操作栏。', 'Drawers can pin an action footer.')}
            closeLabel={text('关闭', 'Close')}
            footer={
              <>
                <Button variant="ghost" onClick={() => setDrawerSide(null)}>
                  {text('取消', 'Cancel')}
                </Button>
                <Button variant="primary" onClick={() => setDrawerSide(null)}>
                  {text('应用', 'Apply')}
                </Button>
              </>
            }
            onDismiss={() => setDrawerSide(null)}
          >
            <div className={dc('demo-stage-col')}>
              <Field label={text('名称', 'Name')}>
                {(props) => (
                  <Input {...props} ref={drawerName} defaultValue={text('工作站', 'Workstation')} />
                )}
              </Field>
              <Select
                name="demo-drawer-priority"
                aria-label={text('优先级', 'Priority')}
                defaultValue="normal"
                options={[
                  { value: 'low', label: text('低', 'Low') },
                  { value: 'normal', label: text('普通', 'Normal') },
                  { value: 'high', label: text('高', 'High') },
                ]}
              />
              <NoticeBanner tone="info" role="note">
                {text(
                  '抽屉内嵌 Select 仍挂在抽屉自身。',
                  'Selects inside the drawer stay in the drawer.',
                )}
              </NoticeBanner>
            </div>
          </Drawer>
        )}
      </Demo>
      <Demo
        title={['ConfirmDialog', 'ConfirmDialog']}
        caption={[
          '默认聚焦取消按钮；tone 选择危险/主色；confirmInput 要求输入匹配词后才解锁确认，busy 时全部锁定。',
          'Focus starts on cancel; tone picks danger/primary; confirmInput gates the button behind a typed word and busy locks everything.',
        ]}
      >
        <Row>
          <Button variant="danger" onClick={() => setConfirming(true)}>
            {text('移除访问密钥…', 'Remove access key…')}
          </Button>
          <Button onClick={() => setConfirmPrimary(true)}>
            {text('主色确认…', 'Primary confirm…')}
          </Button>
          <Button variant="danger" onClick={() => setConfirmTyping(true)}>
            {text('输入词确认…', 'Typed confirmation…')}
          </Button>
        </Row>
        {confirming && (
          <ConfirmDialog
            title={text('移除这台设备的访问密钥？', 'Remove this device access key?')}
            confirmLabel={text('确认移除', 'Remove')}
            cancelLabel={text('先不改', 'Keep it')}
            busy={busy}
            onDismiss={() => setConfirming(false)}
            onConfirm={confirmRemove}
          >
            <p className={dc('demo-caption')}>
              {text('移除后该设备需要重新配对。', 'The device must pair again afterwards.')}
            </p>
          </ConfirmDialog>
        )}
        {confirmPrimary && (
          <ConfirmDialog
            title={text('发布到正式环境？', 'Publish to production?')}
            tone="primary"
            description={text(
              '发布后立即对所有协作者生效。',
              'Publishing takes effect for every collaborator at once.',
            )}
            confirmLabel={text('立即发布', 'Publish now')}
            cancelLabel={text('取消', 'Cancel')}
            onDismiss={() => setConfirmPrimary(false)}
            onConfirm={() => {
              setConfirmPrimary(false)
              notify({ message: text('已发布', 'Published') })
            }}
          />
        )}
        {confirmTyping && (
          <ConfirmDialog
            title={text('删除整个项目？', 'Delete the whole project?')}
            tone="danger"
            confirmLabel={text('永久删除', 'Delete forever')}
            cancelLabel={text('取消', 'Cancel')}
            confirmInput={{
              expected: text('删除项目', 'DELETE'),
              label: text('输入“删除项目”以确认', 'Type DELETE to confirm'),
              placeholder: text('删除项目', 'DELETE'),
            }}
            onDismiss={() => setConfirmTyping(false)}
            onConfirm={() => {
              setConfirmTyping(false)
              notify({ message: text('已删除（演示）', 'Deleted (demo)') })
            }}
          />
        )}
      </Demo>
      <Demo
        title={['useConfirm', 'useConfirm']}
        caption={[
          '命令式确认：异步 onConfirm 成功后自动关闭；失败则保持打开并内联显示错误，可重试或取消。',
          'Imperative confirmation: a successful async onConfirm closes; a failure keeps it open with the error inline for retry or cancel.',
        ]}
      >
        <Row>
          <Button size="sm" onClick={() => void requestArchive()}>
            {text('异步成功演示…', 'Async success demo…')}
          </Button>
          <Button size="sm" variant="danger" onClick={() => void requestPublish()}>
            {text('异步失败演示…', 'Async failure demo…')}
          </Button>
        </Row>
      </Demo>
      <Demo
        title={['ConfirmAction', 'ConfirmAction']}
        caption={[
          '用于行内二次确认；取消默认获得焦点，提交时禁用重复操作。',
          'Inline confirmation beside its trigger; the cancel action takes focus and the submit locks while disabled.',
        ]}
      >
        <ConfirmAction
          label={text('归档此房间', 'Archive this room')}
          question={text(
            '归档后将在列表中隐藏，继续吗？',
            'Archiving hides it from the list. Continue?',
          )}
          cancelLabel={text('取消', 'Cancel')}
          confirmLabel={text('归档', 'Archive')}
          action={() => undefined}
        />
        <Feedback text={text('已保存', 'Saved')} />
      </Demo>
      <Demo
        title={['StepFlow', 'StepFlow']}
        caption={[
          '有序步骤流；支持行内进度条（inline）与编号步骤卡（cards）两种形态及步骤状态。',
          'An ordered step flow supporting inline progress strips and numbered step cards with step statuses.',
        ]}
        flow="col"
      >
        <StepFlow variant="inline" label={text('发布步骤', 'Release steps')}>
          <StepItem status="done" marker="✓">
            {text('检查', 'Review')}
          </StepItem>
          <StepItem status="current" marker="●">
            {text('验证', 'Verify')}
          </StepItem>
          <StepItem status="pending" marker="3">
            {text('发布', 'Publish')}
          </StepItem>
        </StepFlow>
        <StepFlow variant="cards" label={text('配对步骤', 'Pairing steps')}>
          <StepItem>
            <h2>{text('导出本机码', 'Export local code')}</h2>
            <p>{text('复制到对端设备以建立连接。', 'Copy to the remote device to pair.')}</p>
          </StepItem>
          <StepItem>
            <h2>{text('导入对端码', 'Import remote code')}</h2>
            <p>
              {text(
                '粘贴对方提供的配对码完成双向确认。',
                'Paste the remote pairing code to complete setup.',
              )}
            </p>
          </StepItem>
        </StepFlow>
      </Demo>
      <Demo
        title={['NoticeBanner', 'NoticeBanner']}
        caption={[
          '页面与区块级状态横幅；支持信息、警告、危险、中性四种语义色调及尾随动作槽位。',
          'Page and section notice banners with semantic tones and an optional trailing action slot.',
        ]}
        flow="col"
      >
        <NoticeBanner tone="info" role="note">
          {text(
            '该空间正在以只读预览视图展示。',
            'This space is currently shown in read-only preview mode.',
          )}
        </NoticeBanner>
        <NoticeBanner tone="success" role="status">
          {text(
            '迁移完成，该空间已在新宿主节点上运行。',
            'Migration finished; the space now runs on its new host.',
          )}
        </NoticeBanner>
        <NoticeBanner
          tone="warning"
          role="status"
          title={text('主机即将退场', 'Host retiring soon')}
          actions={<Button size="sm">{text('查看迁移', 'Open migration')}</Button>}
        >
          <p>
            {text(
              '请在倒计时结束前将房间迁移至新的宿主节点。',
              'Move the room to a new host before the countdown ends.',
            )}
          </p>
        </NoticeBanner>
      </Demo>
    </>
  )
}
