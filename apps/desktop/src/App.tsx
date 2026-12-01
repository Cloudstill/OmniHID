import React, { useEffect, useRef, useState } from 'react';
import type {
  LogicalDevice,
  ProbeReport,
  SnifferPacket,
  WebHidFallback,
} from './types';
import { ProfilePanel } from './ProfilePanel';

function hex4(n: number): string {
  return `0x${n.toString(16).toUpperCase().padStart(4, '0')}`;
}

function hex2(n: number): string {
  return `0x${n.toString(16).toUpperCase().padStart(2, '0')}`;
}

function buildYamlDraftFromPackets(packets: SnifferPacket[]): string {
  const firstOut = packets.find((p) => p.direction === 'OUT');
  const firstIn = packets.find((p) => p.direction === 'IN');
  const vid = firstOut?.vid || firstIn?.vid || 0;
  const pid = firstOut?.pid || firstIn?.pid || 0;
  const name = firstOut?.deviceName || firstIn?.deviceName || 'Captured HID Device';
  const reqBytes = firstOut ? [firstOut.reportId, ...firstOut.bytes].map(hex2).join(', ') : '0x00';
  const prefix = firstIn ? [firstIn.reportId, ...firstIn.bytes.slice(0, 2)].map(hex2).join(', ') : '0x00';

  return `schema_version: 1
id: "captured-${vid.toString(16)}-${pid.toString(16)}"
name: "${name}"
vendor: "CapturedVendor"
category: "mouse"

match_rules:
  - vid: ${hex4(vid)}
    pid: ${hex4(pid)}

protocol:
  type: "declarative_hid_v1"
  report_id: ${hex2(firstOut?.reportId ?? 0)}
  report_size: ${Math.max((firstOut?.bytes.length ?? 16) + 1, 17)}
  commands:
    captured_query:
      request: [${reqBytes}]
      response:
        match_prefix: [${prefix}]
        fields: {}
`;
}

export function App() {
  const [report, setReport] = useState<ProbeReport | null>(null);
  const [directory, setDirectory] = useState<WebHidFallback[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showSystemHid, setShowSystemHid] = useState(false);
  const [activeTab, setActiveTab] = useState<'native' | 'webhid' | 'directory' | 'profiles'>('native');
  const [loading, setLoading] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [webHidLabel, setWebHidLabel] = useState<string | null>(null);
  const [dpiDraft, setDpiDraft] = useState<number>(1600);

  // WebHID packet sniffer state
  const [snifferOn, setSnifferOn] = useState(false);
  const [snifferDrawerOpen, setSnifferDrawerOpen] = useState(false);
  const [packets, setPackets] = useState<SnifferPacket[]>([]);
  const [savedDraftPath, setSavedDraftPath] = useState('');
  const [draftError, setDraftError] = useState('');
  const mixedDevices = packets.some((pkt) => pkt.vid !== packets[0].vid || pkt.pid !== packets[0].pid);

  const webHidHostRef = useRef<HTMLDivElement | null>(null);
  const webHidRequest = useRef(0);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 3200);
  };

  const refreshDevices = async (handshake = false) => {
    if (!window.omnihid) return;
    setLoading(true);
    try {
      await window.omnihid.probe(handshake);
    } catch (err) {
      showToast(`同步外设失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const unsubProbe = window.omnihid?.onProbeUpdated(setReport);
    void refreshDevices(true);
    window.omnihid?.getWebHidDirectory().then(setDirectory).catch(() => {});
    const unsubSniffer = window.omnihid?.onSnifferPacket((pkt) => {
      setPackets((prev) => [pkt, ...prev].slice(0, 120));
    });
    const unsubApplied = window.omnihid?.onProfileApplied((info) => {
      showToast(`已自动切换场景：${info.ruleName} (${info.exe})`);
    });
    return () => {
      unsubProbe?.();
      unsubSniffer?.();
      unsubApplied?.();
    };
  }, []);

  const syncWebHidBounds = () => {
    const rect = webHidHostRef.current?.getBoundingClientRect();
    if (!rect || !window.omnihid) return;
    void window.omnihid.resizeWebHidView({
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
    }).catch(() => {});
  };

  useEffect(() => {
    if (activeTab !== 'webhid') return;
    const raf = requestAnimationFrame(syncWebHidBounds);
    window.addEventListener('resize', syncWebHidBounds);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', syncWebHidBounds);
    };
  }, [activeTab, snifferDrawerOpen]);

  const allDevices = report?.logical_devices ?? [];
  const realDevices = allDevices.filter((d) => !d.is_system_or_virtual);
  const systemDevices = allDevices.filter((d) => d.is_system_or_virtual);
  const selected: LogicalDevice | undefined =
    allDevices.find((d) => d.id === selectedId) ?? realDevices[0] ?? allDevices[0];

  const mouse = selected?.capabilities.mouse;
  const writable = selected?.writable_controls;
  const ready = selected?.status === 'online' || selected?.status === 'sleeping';
  const supportedDpi = (value: number) => !!mouse && !!writable?.dpi && value >= mouse.dpi_min &&
    value <= mouse.dpi_max && mouse.dpi_step > 0 && (value - mouse.dpi_min) % mouse.dpi_step === 0;

  useEffect(() => {
    const current = selected?.snapshot.mouse?.current_dpi;
    setDpiDraft(current && supportedDpi(current) ? current : supportedDpi(1600) ? 1600 : mouse?.dpi_min ?? 0);
  }, [selected?.id, selected?.snapshot.mouse?.current_dpi, mouse?.dpi_min, mouse?.dpi_max, mouse?.dpi_step, writable?.dpi]);

  const handleOpenWebHid = (entry: {
    deviceId: string;
    label: string;
  }) => {
    const api = window.omnihid;
    if (!api) return;
    const request = ++webHidRequest.current;
    setActiveTab('webhid');
    setWebHidLabel(entry.label);
    requestAnimationFrame(async () => {
      if (request !== webHidRequest.current) return;
      try {
        const rect = webHidHostRef.current?.getBoundingClientRect();
        if (!rect) throw new Error('网页驱动容器未就绪');
        const result = await api.openWebHidView({
          deviceId: entry.deviceId,
          bounds: {
            x: rect.left,
            y: rect.top,
            width: rect.width,
            height: rect.height,
          },
        });
        if (!result.ok) throw new Error('网页驱动容器未打开');
      } catch (err) {
        if (request !== webHidRequest.current) return;
        setWebHidLabel(null);
        setActiveTab('native');
        showToast(`打开网页驱动失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });
  };

  const handleCloseWebHid = (nextTab: 'native' | 'directory' | 'profiles' = 'native') => {
    ++webHidRequest.current;
    setWebHidLabel(null);
    setActiveTab(nextTab);
    void window.omnihid?.closeWebHidView().catch((err: unknown) => {
      showToast(`关闭网页驱动失败：${err instanceof Error ? err.message : String(err)}`);
    });
  };

  const handleToggleSniffer = async () => {
    const next = !snifferOn;
    setSnifferOn(next);
    if (next) setSnifferDrawerOpen(true);
    await window.omnihid?.setSnifferEnabled(next);
    showToast(next ? 'WebHID 只读报文录制已开启' : 'WebHID 报文录制已暂停');
  };

  const handleSetPollingRate = async (deviceId: string, hz: number) => {
    if (!window.omnihid) return;
    try {
      await window.omnihid.setPollingRate(deviceId, hz);
      showToast(`回报率已下发：${hz} Hz`);
      void refreshDevices(false);
    } catch (err: any) {
      showToast(`设置失败：${err?.message ?? String(err)}`);
    }
  };

  const handleSetDpi = async (deviceId: string, dpi: number) => {
    if (!window.omnihid) return;
    setDpiDraft(dpi);
    try {
      await window.omnihid.setDpi(deviceId, dpi);
      showToast(`DPI 已下发：${dpi}`);
      void refreshDevices(false);
    } catch (err: any) {
      showToast(`DPI 设置失败：${err?.message ?? String(err)}`);
    }
  };

  const exportDraft = async (action: 'copy' | 'save') => {
    setDraftError('');
    if (!packets.length || mixedDevices) return;
    try {
      const yaml = buildYamlDraftFromPackets(packets);
      if (action === 'copy') {
        await navigator.clipboard.writeText(yaml);
        showToast('已复制 Declarative YAML 协议草稿到剪贴板');
      } else {
        const api = window.omnihid;
        if (!api) throw new Error('请使用桌面应用');
        const first = packets[0];
        const name = first ? `captured-${first.vid.toString(16)}-${first.pid.toString(16)}.yaml` : 'captured-draft.yaml';
        const res = await api.saveYamlDraft(name, yaml);
        if (!res.ok) throw new Error('未写入草稿');
        setSavedDraftPath(res.path);
        showToast('草稿已保存');
      }
    } catch (err) {
      setDraftError(`${action === 'copy' ? '复制' : '保存'}草稿失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const renderDeviceCard = (dev: LogicalDevice) => (
    <button
      key={dev.id}
      className={`device-card ${selected?.id === dev.id && activeTab === 'native' ? 'active' : ''}`}
      onClick={() => {
        if (activeTab === 'webhid') void handleCloseWebHid();
        setSelectedId(dev.id);
        setActiveTab('native');
      }}
    >
      <div className="device-card-top">
        <span className="device-name">{dev.name}</span>
        {dev.snapshot.battery && (
          <span className="badge ok">
            {dev.snapshot.battery.level_percent}%{dev.snapshot.battery.charging ? '⚡' : ''}
          </span>
        )}
      </div>
      <div className="device-meta">
        <span>{dev.vendor}</span>
        <span>•</span>
        <span>{dev.category}</span>
        {dev.status === 'sleeping' && <span className="badge">休眠</span>}
        {dev.conflict_warning && <span className="badge warn">冲突</span>}
      </div>
    </button>
  );

  return (
    <div className="layout">
      <aside className="sidebar">
        <div className="brand">
          <h1>OmniHID</h1>
          <span>Hybrid Hub v0.3</span>
        </div>

        <div className="sidebar-actions">
          <button
            className="btn primary"
            style={{ flex: 1 }}
            onClick={() => void refreshDevices(true)}
            disabled={loading}
          >
            {loading ? '同步中...' : '刷新同步'}
          </button>
          <button
            className={`btn ${activeTab === 'profiles' ? 'primary' : ''}`}
            aria-pressed={activeTab === 'profiles'}
            onClick={() => {
              if (activeTab === 'webhid') handleCloseWebHid('profiles');
              else setActiveTab('profiles');
            }}
          >
            场景联动
          </button>
          <button
            className={`btn ${activeTab === 'directory' ? 'primary' : ''}`}
            onClick={() => {
              if (activeTab === 'webhid') handleCloseWebHid('directory');
              else setActiveTab('directory');
            }}
          >
            WebHID
          </button>
        </div>

        <div className="device-list">
          <div className="section-label">我的外设 ({realDevices.length})</div>
          {realDevices.map(renderDeviceCard)}

          {systemDevices.length > 0 && (
            <>
              <button className="section-toggle" onClick={() => setShowSystemHid((v) => !v)}>
                {showSystemHid ? '▾' : '▸'} 系统 / 虚拟 HID ({systemDevices.length})
              </button>
              {showSystemHid && systemDevices.map(renderDeviceCard)}
            </>
          )}

          {allDevices.length === 0 && (
            <div style={{ padding: 14, color: 'var(--muted)', fontSize: 13 }}>
              {window.omnihid
                ? '未检测到外设，点击上方刷新。'
                : '浏览器预览模式：请在 Electron 中启动以连接原生 Rust HID 核心。'}
            </div>
          )}
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div>
            <strong>
              {activeTab === 'directory'
                ? 'Tier 3 官方 WebHID 网页驱动目录'
                : activeTab === 'profiles'
                  ? '场景联动 · 按前台进程自动切换外设配置'
                  : activeTab === 'webhid'
                    ? `内嵌 WebHID 容器 · ${webHidLabel ?? ''}`
                    : selected
                      ? `${selected.name} (${hex4(selected.vid)}:${hex4(selected.pid)})`
                      : '设备总览'}
            </strong>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {toast && <span role="status" className="toast-pill">{toast}</span>}
            {activeTab === 'webhid' && (
              <>
                <button
                  className={`btn ${snifferOn ? 'primary' : ''}`}
                  onClick={() => void handleToggleSniffer()}
                >
                  {snifferOn ? `● 抓包录制中 (${packets.length})` : '开启报文抓包助手'}
                </button>
                <button className="btn" onClick={() => setSnifferDrawerOpen((v) => !v)}>
                  {snifferDrawerOpen ? '收起抓包面板' : '展开抓包面板'}
                </button>
                <button className="btn" onClick={() => void handleCloseWebHid()}>
                  关闭并收回句柄
                </button>
              </>
            )}
            {activeTab === 'native' && selected?.webhid_fallback && (
              <button
                className="btn primary"
                onClick={() =>
                  void handleOpenWebHid({
                    deviceId: selected.id,
                    label: selected.webhid_fallback!.label,
                  })
                }
              >
                打开 {selected.webhid_fallback.label}
              </button>
            )}
          </div>
        </header>

        <section className="content">
          {report && report.active_conflicts.length > 0 && activeTab === 'native' && (
            <div className="conflict-banner">
              <strong>检测到官方驱动后台运行：</strong>
              {report.active_conflicts.map((c) => (
                <div key={c.driver_name} style={{ marginTop: 4 }}>
                  • {c.driver_name} ({c.running_processes.join(', ')}) — {c.advice}
                </div>
              ))}
            </div>
          )}

          {activeTab === 'webhid' && (
            <div className={`webhid-split ${snifferDrawerOpen ? 'with-drawer' : ''}`}>
              <div ref={webHidHostRef} className="webhid-host">
                正在通过通道租约交接（Transport Lease Handoff）挂载独立 WebHID 容器...
              </div>
              {snifferDrawerOpen && (
                <div className="sniffer-drawer">
                  <div className="sniffer-header">
                    <strong>WebHID 只读报文流 ({packets.length})</strong>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        className="btn"
                        disabled={packets.length === 0 || mixedDevices}
                        onClick={() => void exportDraft('copy')}
                      >
                        复制 YAML
                      </button>
                      <button
                        className="btn primary"
                        disabled={packets.length === 0 || mixedDevices}
                        onClick={() => void exportDraft('save')}
                      >
                        保存草稿
                      </button>
                      <button className="btn" onClick={() => { setPackets([]); setDraftError(''); }}>
                        清空
                      </button>
                    </div>
                  </div>
                  {mixedDevices && <div className="draft-note" role="alert">含有不同型号的报文，无法合成单个设备草稿。请清空后只录制一个设备。</div>}
                  {draftError && <div className="draft-note" role="alert">{draftError}</div>}
                  {savedDraftPath && <label className="draft-note">最近保存的草稿
                    <input className="input" readOnly value={savedDraftPath} onFocus={(e) => e.currentTarget.select()} />
                  </label>}
                  <div className="sniffer-list">
                    {packets.length === 0 ? (
                      <div style={{ padding: 12, color: 'var(--muted)' }}>
                        开启“抓包录制”后，在上方厂商网页中点击任意设置（如改回报率/DPI/查电量），这里会实时捕获完整十六进制报文。
                      </div>
                    ) : (
                      packets.map((p, i) => (
                        <div key={i} className="sniffer-row">
                          <span className={`dir-tag ${p.direction.toLowerCase()}`}>{p.direction}</span>
                          <span className="rid">RID {hex2(p.reportId)}</span>
                          <span className="hex-bytes">{p.hex}</span>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          <div hidden={activeTab !== 'profiles'}>
            <ProfilePanel selected={selected} devices={allDevices} />
          </div>

          {activeTab === 'directory' && (
            <div className="grid-2">
              {directory.map((entry) => (
                <div key={entry.id} className="panel">
                  <h2>{entry.label}</h2>
                  <p style={{ color: 'var(--muted)', margin: '0 0 12px' }}>
                    {entry.vendor} · {entry.url}
                  </p>
                  <button
                    className="btn primary"
                    onClick={() =>
                      void handleOpenWebHid({
                        deviceId: `dir-${entry.id}`,
                        label: entry.label,
                      })
                    }
                  >
                    预览网页驱动（不授权设备）
                  </button>
                </div>
              ))}
            </div>
          )}

          {activeTab === 'native' && selected && (
            <>
              <div className="grid-2">
                <div className="stat-box">
                  <div className="stat-label">适配层级 / 协议</div>
                  <div className="stat-val" style={{ fontSize: 16 }}>
                    {selected.adapter_tier} / {selected.protocol_hint ?? '未匹配'}
                  </div>
                </div>
                <div className="stat-box">
                  <div className="stat-label">设备状态 / 连接</div>
                  <div className="stat-val" style={{ fontSize: 16 }}>
                    {selected.status} ({selected.connection})
                  </div>
                </div>
                <div className="stat-box">
                  <div className="stat-label">电池电量</div>
                  <div className="stat-val">
                    {selected.snapshot.battery
                      ? `${selected.snapshot.battery.level_percent}%${selected.snapshot.battery.charging ? ' ⚡' : ''}`
                      : '—'}
                  </div>
                  {selected.snapshot.battery?.voltage_mv && (
                    <div className="stat-label">{selected.snapshot.battery.voltage_mv} mV</div>
                  )}
                </div>
                <div className="stat-box">
                  <div className="stat-label">当前参数</div>
                  <div className="stat-val" style={{ fontSize: 18 }}>
                    {selected.snapshot.mouse?.polling_rate_hz
                      ? `${selected.snapshot.mouse.polling_rate_hz} Hz`
                      : selected.snapshot.mouse?.current_dpi
                        ? `${selected.snapshot.mouse.current_dpi} DPI`
                        : selected.snapshot.keyboard?.layer_count
                          ? `${selected.snapshot.keyboard.layer_count} Layers`
                          : '—'}
                  </div>
                </div>
              </div>

              {selected.capabilities.mouse && (
                <div className="panel">
                  <h2>原生鼠标控制（Capability HAL）</h2>
                  {(!ready || !writable || (!writable.dpi && !writable.polling_rates_hz.length)) && (
                    <p className="native-readonly">{!ready ? '设备当前不可写，请检查连接或驱动占用状态。' :
                      !writable ? '当前核心未提供可写设置。请更新 OmniHID 核心后再调整参数。' : '此设备目前只支持读取状态，不会下发参数。'}</p>
                  )}
                  {ready && !!writable?.polling_rates_hz.length && (
                    <div style={{ marginBottom: 16 }}>
                      <div className="stat-label" style={{ marginBottom: 8 }}>
                        回报率（Polling Rate）
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                        {writable.polling_rates_hz.map((hz) => {
                          const active = selected.snapshot.mouse?.polling_rate_hz === hz;
                          return (
                            <button
                              key={hz}
                              className={`btn ${active ? 'primary' : ''}`}
                              onClick={() => void handleSetPollingRate(selected.id, hz)}
                            >
                              {hz} Hz
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {ready && writable?.dpi && <div>
                    <div className="stat-label" style={{ marginBottom: 8 }}>
                      DPI 灵敏度：<strong>{dpiDraft} DPI</strong>（范围 {selected.capabilities.mouse.dpi_min} – {selected.capabilities.mouse.dpi_max}）
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                      <input
                        type="range"
                        aria-label="DPI 灵敏度"
                        style={{ flex: 1, minWidth: 200 }}
                        min={selected.capabilities.mouse.dpi_min}
                        max={selected.capabilities.mouse.dpi_max}
                        step={selected.capabilities.mouse.dpi_step}
                        value={dpiDraft}
                        onChange={(e) => setDpiDraft(Number(e.target.value))}
                      />
                      <button className="btn primary" disabled={!supportedDpi(dpiDraft)} onClick={() => void handleSetDpi(selected.id, dpiDraft)}>
                        应用 DPI
                      </button>
                      {[400, 800, 1600, 3200].filter(supportedDpi).map((preset) => (
                        <button key={preset} className="btn" onClick={() => void handleSetDpi(selected.id, preset)}>
                          {preset}
                        </button>
                      ))}
                    </div>
                  </div>}
                </div>
              )}

              <div className="panel">
                <h2>HID 接口端点指纹 ({selected.endpoints.length})</h2>
                <table className="endpoint-table">
                  <thead>
                    <tr>
                      <th>VID:PID</th>
                      <th>UsagePage</th>
                      <th>Usage</th>
                      <th>IF</th>
                      <th>In / Out / Feat</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selected.endpoints.map((ep, idx) => (
                      <tr key={idx}>
                        <td>
                          {hex4(ep.vid)}:{hex4(ep.pid)}
                        </td>
                        <td>{hex4(ep.usage_page)}</td>
                        <td>{hex4(ep.usage)}</td>
                        <td>{ep.interface_number ?? '-'}</td>
                        <td>
                          {ep.input_report_len} / {ep.output_report_len} / {ep.feature_report_len}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>
      </main>
    </div>
  );
}
