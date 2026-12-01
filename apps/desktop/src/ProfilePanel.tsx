import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { LogicalDevice, ProfileConfig, ProfileRule } from './types';

const message = (err: unknown) => err instanceof Error ? err.message : String(err);

export function ProfilePanel({ selected, devices }: { selected?: LogicalDevice; devices: LogicalDevice[] }) {
  const [config, setConfig] = useState<ProfileConfig | null>(null);
  const [loadError, setLoadError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [foreground, setForeground] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState<ProfileRule | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const listTitle = useRef<HTMLHeadingElement>(null);
  const api = window.omnihid;

  useEffect(() => {
    if (!api) return;
    let live = true;
    let seenForeground = false;
    const off = api.onForegroundApp((exe) => {
      seenForeground = true;
      setForeground(exe);
    });
    setLoadError('');
    api.getProfiles().then(({ config: stored, foregroundExe }) => {
      if (!live) return;
      setConfig(stored);
      if (!seenForeground) setForeground(foregroundExe);
    }).catch((err: unknown) => { if (live) setLoadError(message(err)); });
    return () => { live = false; off(); };
  }, [api, attempt]);

  useEffect(() => {
    if (deleting) dialog.current?.showModal();
  }, [deleting]);

  function dismissDeleteDialog() {
    // Clear this selection synchronously with the dismissal, not in the
    // delayed native close event (a different rule may already be open).
    dialog.current?.close();
    setDeleting(null);
  }

  const save = async (next: ProfileConfig, success: string) => {
    if (!api || !config || busy.current) return false;
    busy.current = true;
    setSaving(true);
    setNotice('');
    setError('');
    try {
      if (!(await api.saveProfiles(next)).ok) throw new Error('桌面应用没有确认写入');
      setConfig(next);
      setNotice(success);
      return true;
    } catch (err) {
      setError('未保存更改：' + message(err));
      return false;
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };

  if (!config) return (
    <section className="panel profile-state" aria-label="场景联动">
      <h2>{!api ? '场景联动需要桌面应用' : loadError ? '无法读取联动规则' : '正在读取联动规则…'}</h2>
      {!api ? <p>请在 OmniHID 桌面应用中连接设备，再为应用设置规则。</p>
        : loadError ? <>
          <p role="alert">{loadError}</p>
          <p>为避免覆盖已有规则，读取成功前不会写入设置。</p>
          <button className="btn" onClick={() => setAttempt((n) => n + 1)}>重新读取</button>
        </> : <p role="status">正在载入已保存的设置。</p>}
    </section>
  );

  return (
    <div className="profiles">
      <section className="panel profile-summary">
        <div>
          <div className="section-kicker">场景联动</div>
          <h2>随应用切换设备参数</h2>
          <p>当前前台进程：<code>{foreground ?? '暂未检测到'}</code></p>
        </div>
        <button type="button" role="switch" aria-checked={config.autoSwitchEnabled}
          aria-label="自动场景切换" className="btn profile-switch" disabled={saving}
          onClick={() => void save({ ...config, autoSwitchEnabled: !config.autoSwitchEnabled },
            config.autoSwitchEnabled ? '已关闭自动切换。规则已保留。' : '已开启自动切换。')}>
          <span className="switch-track" aria-hidden="true"><span /></span>
          {config.autoSwitchEnabled ? '已开启' : '已关闭'}
        </button>
      </section>

      <section className="panel">
        <h2>添加联动规则</h2>
        <RuleForm key={selected?.id ?? 'no-device'} device={selected} saving={saving} rules={config.rules}
          onAdd={(rule) => save({ ...config, rules: [...config.rules, rule] },
            `已添加“${rule.name}”。${config.autoSwitchEnabled ? '' : '自动切换尚未开启。'}`)} />
      </section>

      <div className="profile-feedback">
        <div role="alert">{error}</div>
        <div role="status">{saving ? '正在保存…' : notice}</div>
      </div>

      <section className="panel">
        <h2 ref={listTitle} tabIndex={-1}>已保存的规则 ({config.rules.length})</h2>
        {config.rules.length === 0
          ? <p>还没有规则。先选中支持写入的鼠标，再添加应用和设备参数。</p>
          : <ul className="profile-rules">{config.rules.map((rule) => (
            <li key={rule.id} className="rule-row">
              <div>
                <strong>{rule.name}</strong> · <code>{rule.exe}</code>{!rule.enabled && ' · 已停用'}
                <p>{devices.find((d) => d.id === rule.deviceId)?.name ?? rule.deviceId}
                  {rule.pollingRateHz !== undefined && ` · ${rule.pollingRateHz} Hz`}
                  {rule.dpi !== undefined && ` · ${rule.dpi} DPI`}</p>
              </div>
              <button type="button" className="btn" disabled={saving}
                aria-label={`删除规则：${rule.name}`} onClick={() => setDeleting(rule)}>删除</button>
            </li>
          ))}</ul>}
      </section>
      <dialog ref={dialog} className="profile-dialog" aria-labelledby="delete-rule-title"
        onCancel={(event) => {
          event.preventDefault();
          dismissDeleteDialog();
        }}>
        <h2 id="delete-rule-title">删除“{deleting?.name}”？</h2>
        <p>删除后将不再按此规则切换参数，其他规则不受影响。</p>
        <div className="dialog-actions">
          <button autoFocus className="btn" onClick={dismissDeleteDialog}>取消</button>
          <button className="btn danger" onClick={async () => {
            const rule = deleting;
            if (!rule) return;
            dismissDeleteDialog();
            if (await save({ ...config, rules: config.rules.filter((r) => r.id !== rule.id) },
              `已删除“${rule.name}”。`)) listTitle.current?.focus();
          }}>确认删除</button>
        </div>
      </dialog>
    </div>
  );
}

interface RuleFormProps {
  device?: LogicalDevice;
  saving: boolean;
  rules: ProfileRule[];
  onAdd: (rule: ProfileRule) => Promise<boolean>;
}

function RuleForm({ device, saving, rules, onAdd }: RuleFormProps) {
  const [name, setName] = useState('');
  const [exe, setExe] = useState('');
  const [rate, setRate] = useState('');
  const [dpi, setDpi] = useState('');
  const [error, setError] = useState('');
  const exeRef = useRef<HTMLInputElement>(null);
  const rateRef = useRef<HTMLSelectElement>(null);
  const dpiRef = useRef<HTMLInputElement>(null);
  const mouse = device?.capabilities.mouse;
  const eligible = !!device && !!mouse && device.protocol_hint?.startsWith('declarative:') &&
    (device.status === 'online' || device.status === 'sleeping');
  const rates = device?.writable_controls?.polling_rates_hz ?? [];
  const canDpi = device?.writable_controls?.dpi && !!mouse && mouse.dpi_min > 0 && mouse.dpi_min <= mouse.dpi_max && mouse.dpi_step > 0;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError('');
    if (!device || !eligible || saving) return;
    const process = exe.trim();
    if (!process || (process !== '*' && /[\\/*?]/.test(process))) {
      setError('填写单个进程名，不含路径。仅输入 * 表示默认规则。');
      exeRef.current?.focus();
      return;
    }
    if (rules.some((r) => r.enabled && (r.dpi !== undefined || r.pollingRateHz !== undefined) &&
      r.exe.trim().toLowerCase() === process.toLowerCase())) {
      setError('已有启用的同进程规则。请先删除旧规则，避免后加的规则不生效。');
      exeRef.current?.focus();
      return;
    }
    const hz = Number(rate), value = Number(dpi);
    if ((!rate && !dpi) || (rate && !rates.includes(hz))) {
      setError('至少选择一项设备支持的设置：回报率或 DPI。');
      (rates.length ? rateRef.current : dpiRef.current)?.focus();
      return;
    }
    if (dpi && (!canDpi || !mouse || !Number.isSafeInteger(value) || value < mouse.dpi_min ||
      value > mouse.dpi_max || (value - mouse.dpi_min) % mouse.dpi_step !== 0)) {
      setError('DPI 不符合当前设备的范围或步进。');
      dpiRef.current?.focus();
      return;
    }
    if (await onAdd({
      id: `rule-${crypto.randomUUID()}`, name: name.trim() || process, exe: process, deviceId: device.id,
      ...(rate ? { pollingRateHz: hz } : {}), ...(dpi ? { dpi: value } : {}), enabled: true,
    })) { setName(''); setExe(''); setRate(''); setDpi(''); }
  }

  if (!eligible || !mouse || (!rates.length && !canDpi)) return (
    <p>{device && !device.writable_controls ? '当前核心未提供可写设置，请更新 OmniHID 核心。现有规则仍可查看。' :
      device ? `“${device.name}”当前没有可用的规则写入设置。请选中支持写入的在线设备。` :
      '先连接并在左侧选中支持写入的鼠标，再添加规则。'}</p>
  );
  return (
    <form onSubmit={(e) => void submit(e)}>
      <p className="profile-target">目标设备：<strong>{device.name}</strong></p>
      <fieldset className="profile-fields" disabled={saving}>
        <label>应用进程<input className="input" ref={exeRef} value={exe} required placeholder="如 cs2.exe"
          aria-describedby="profile-exe-help" onChange={(e) => { setExe(e.target.value); setError(''); }} /></label>
        <label>规则名称（选填）<input className="input" value={name} placeholder="默认使用进程名"
          onChange={(e) => setName(e.target.value)} /></label>
        {rates.length > 0 && <label>回报率<select className="input" value={rate} ref={rateRef}
          onChange={(e) => { setRate(e.target.value); setError(''); }}>
          <option value="">保持不变</option>
          {rates.map((hz) => <option key={hz} value={hz}>{hz} Hz</option>)}
        </select></label>}
        {canDpi && <label>DPI 灵敏度<input ref={dpiRef} className="input" type="number" value={dpi}
          min={mouse.dpi_min} max={mouse.dpi_max} step={mouse.dpi_step} placeholder="保持不变"
          aria-describedby="profile-dpi-help" onChange={(e) => { setDpi(e.target.value); setError(''); }} /></label>}
      </fieldset>
      <p className="field-hint" id="profile-exe-help">只有明确填写 * 才会创建默认规则，匹配所有未单独配置的应用。</p>
      {canDpi && <p className="field-hint" id="profile-dpi-help">DPI 范围 {mouse.dpi_min}–{mouse.dpi_max}，步进 {mouse.dpi_step}。留空不会调整 DPI。</p>}
      <div role="alert" className="field-error">{error}</div>
      <button className="btn primary" type="submit" disabled={saving}>添加规则</button>
    </form>
  );
}
