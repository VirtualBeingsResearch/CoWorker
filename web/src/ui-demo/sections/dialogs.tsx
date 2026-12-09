import { useRef, useState } from 'react';
import { Button, Input, Modal, Select } from '@coworker/ui/primitives';
import { ConfirmDialog } from '@coworker/ui/patterns';
import { useText } from '../text';
import { useToast } from '@coworker/ui/primitives';
import { Demo, Row } from '../ui';

export function DialogsSection() {
  const text = useText();
  const notify = useToast();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const firstField = useRef<HTMLInputElement>(null);

  function confirmRemove() {
    setBusy(true);
    setTimeout(() => {
      setBusy(false);
      setConfirming(false);
      notify({ message: text('已移除访问密钥', 'Access key removed') });
    }, 800);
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
                event.preventDefault();
                setOpen(false);
                notify({ message: text('设置已保存', 'Settings saved') });
              }}
            >
              <div className="demo-stage-col">
                <h3 className="demo-example-title">{text('示例设置', 'Example settings')}</h3>
                <label className="demo-field" htmlFor="demo-dialog-name">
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
        title={['ConfirmDialog', 'ConfirmDialog']}
        caption={[
          '默认聚焦取消按钮，busy 时禁用操作并忽略 Escape。',
          'Focuses the cancel button by default; while busy both actions are disabled and Escape is ignored.',
        ]}
      >
        <Button variant="danger" onClick={() => setConfirming(true)}>
          {text('移除访问密钥…', 'Remove access key…')}
        </Button>
        {confirming && (
          <ConfirmDialog
            title={text('移除这台设备的访问密钥？', 'Remove this device access key?')}
            confirmLabel={text('确认移除', 'Remove')}
            cancelLabel={text('先不改', 'Keep it')}
            busy={busy}
            onDismiss={() => setConfirming(false)}
            onConfirm={confirmRemove}
          >
            <p className="demo-caption">{text('移除后该设备需要重新配对。', 'The device must pair again afterwards.')}</p>
          </ConfirmDialog>
        )}
      </Demo>
    </>
  );
}
