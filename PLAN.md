# OmniHID 项目技术分析与实施计划（PLAN.md）

> **定位**：面向多品牌桌面外设的**混合架构（Hybrid Architecture）**统一控制中心——核心高频体验（电量聚合、DPI/回报率、基础改键、灯效同步）原生接管，长尾/复杂设备无缝回退至内置 WebHID 容器。

---

## 1. 产品定位与设计边界

### 1.1 核心目标（Goals）
1. **终结多驱割裂与后台臃肿**：替代同时常驻 G HUB、Synapse、iCUE 及多个浏览器标签页的碎片化体验。
2. **统一高频状态与控制**：系统托盘聚合显示所有无线外设的电量/充电状态/连接模式，提供统一极简的高频参数配置界面。
3. **零门槛长尾覆盖**：内置隔离的 WebHID 容器托管厂商官方网页驱动（迈从、ATK、达尔优、Wooting、Keychron、VIA 等），实现“插上即识别，一键直达对应配置页”。
4. **开放可扩展**：通过微内核 + 声明式设备描述 + 协议插件机制，将硬件适配成本从单人维护转化为社区协作。

### 1.2 明确的非目标（Non-Goals & 红线）
- **严禁早期接入固件升级（OTA / DFU / Bootloader）**：底层实现中必须显式屏蔽已知的 Bootloader VID/PID 或刷写指令，防止错误报文导致硬件变砖；固件升级统一外链引导至厂商官方工具。
- **不打包/反编译闭源客户端**：坚持净室（Clean-room）协议实现，或直接通过官方公开网页 URL 加载 WebHID 驱动，并清晰标注第三方独立工具身份。
- **不做重型宏脚本引擎与游戏反作弊高危 Hook**：不注入游戏进程、不编写内核级键鼠驱动（如模拟底层输入绕过反作弊），仅做外设板载内存（On-board Memory）配置读写与合法的应用焦点检测（用于自动切换板载 Profile）。

---

## 2. 技术栈深度对比与选型结论

混合架构有一个决定性的技术约束：**既需要底层原生 `hidapi` 免弹窗读写硬件、常驻托盘，又需要高兼容性的内置 WebHID 浏览器容器来运行各厂商网页驱动。**

### 2.1 三种主流方案对比

| 维度 | 方案 A：Tauri 2（Rust + WebView2） | 方案 B：Electron + 纯 Node HID | 方案 C：Electron + Rust 原生核心（NAPI-RS）【推荐】 |
| :--- | :--- | :--- | :--- |
| **原生 HID 控制** | 极强（Rust `hidapi` / `windows-rs`） | 中等（`node-hid` C++ 原生模块，ABI 编译易踩坑） | **极强**（Rust 编写核心协议与发现层，通过 `napi-rs` 零拷贝暴露给 Electron） |
| **内置 WebHID 兼容性** | **硬伤**：Windows 依赖 WebView2（Edge 内核），权限弹窗拦截 API 受限，部分厂商网页依赖完整 Chromium WebHID 行为，macOS WKWebView **根本不支持 WebHID** | **极强**：自带完整 Chromium，支持 `select-hid-device` 与 `setDevicePermissionHandler` 精准控制权限与静默匹配 | **极强**：完整 Chromium + 独立 `BrowserView` / `WebContentsView` 多标签沙箱 |
| **内存与体积** | 极优（安装包 ~10MB，托盘常驻 ~30MB） | 偏高（安装包 ~80MB，常驻 ~120-200MB） | 偏高，但可通过**常驻无窗模式（关闭主窗口时销毁渲染进程，仅保留主进程+Rust 托盘服务）**将常驻内存压至 ~45-70MB |
| **未来架构弹性** | 难以在 macOS/Linux 上支撑 WebHID 容器路线 | 重逻辑在 JS 侧，二进制报文解析与并发 I/O 维护成本略高 | **最佳**：Rust 核心（`omnihid-core`）与前端壳完全解耦，未来甚至可独立编译为 CLI/Daemon 或迁移到其他 UI 壳 |

### 2.2 最终选型结论

**采用方案 C：`Electron + Rust (napi-rs) + React / TypeScript`**

- **后端硬件核心（`crates/omnihid-core`）**：使用 **Rust** 开发，负责 USB/HID/BLE 设备热插拔监听、多接口过滤、二进制协议状态机、冲突进程探测与原生设备读写。通过 `napi-rs` 编译为原生 Node Addon 供 Electron 主进程调用，彻底规避 `node-gyp` 环境灾难，同时保留内存安全与高性能。
- **桌面外壳与 WebHID 容器（`apps/desktop`）**：使用 **Electron**（基于 `WebContentsView`）提供跨平台一致的 Chromium WebHID 环境，并利用 Electron 的 Session API 实现：
  - 按厂商隔离 Cookie / LocalStorage；
  - 自动匹配对应设备的 WebHID 授权（消除重复弹窗）；
  - **通道租约交接（Transport Lease Handoff）**——打开某设备的 WebHID 页时，自动释放 Rust 侧对该设备 HID 句柄的占用，切回或关闭时自动收回。
- **UI 前端层**：**React 19 + TypeScript + Tailwind CSS + Zustand**，按 Capability HAL 动态渲染控制面板。
- **后台轻量化策略**：系统启动静默最小化至托盘时，**不创建主窗口 `BrowserWindow`**，仅运行轻量的 Electron Main Process + Rust Core + 原生托盘菜单；用户点击托盘打开设置或 WebHID 面板时按需拉起渲染进程，关闭即销毁，兼顾 WebHID 兼容性与低内存常驻。

---

## 3. 系统总体架构设计

系统采用**微内核 + 能力抽象层（HAL）+ 插件/声明式适配层**的四层解耦架构：

```mermaid
flowchart TB
    subgraph UI["4. 表现层 & WebHID 沙箱容器 (Electron Renderer / WebContentsView)"]
        Tray["系统托盘聚合器\n(全设备实时电量 / 快速切换)"]
        DynamicUI["动态能力配置界面\n(按 Capability JSON 自动渲染)"]
        WebHIDHub["内嵌 WebHID 容器\n(多厂商网页驱动标签页 + 自动授权)"]
    end

    subgraph CoreIPC["Electron Main Process (调度中心 / IPC / Transport Lease 管理器)"]
        LeaseMgr["通道租约管理器\n(Native ↔ WebHID 独占句柄切换)"]
        SessionMgr["WebHID Session 控制器\n(select-hid-device / 权限持久化)"]
        ProfileMgr["配置与场景联动引擎\n(本地缓存 / 进程焦点切换)"]
    end

    subgraph RustCore["Rust 原生核心 (omnihid-core via NAPI-RS)"]
        subgraph HAL["3. 统一能力抽象层 (Capability HAL) & 状态缓存"]
            StateMachine["设备状态机\n(Online / Sleeping / Conflict / Leased)"]
            CapSchema["统一能力模型\n(Battery / Mouse / Keyboard / Lighting)"]
        end

        subgraph Adapters["2. 协议适配层 (Protocol Adapters)"]
            StdAdapter["开源标准协议\n(QMK / VIA / VIAL)"]
            RevAdapter["成熟大厂协议\n(HID++ 2.0 / OpenRazer / libratbag)"]
            DeclAdapter["声明式驱动引擎\n(JSON/YAML 公版协议解释器)"]
        end

        subgraph Discovery["1. 设备发现与传输层 (Discovery & Transport)"]
            Hotplug["热插拔监听\n(Win32 WM_DEVICECHANGE / SetupAPI)"]
            HidTransport["HID 传输通道\n(hidapi 封装 / 读写队列 / 超时重试)"]
            ConflictDet["进程冲突探测器\n(检测 G HUB / Synapse / iCUE 占用)"]
        end
    end

    UI <--> CoreIPC
    CoreIPC <--> RustCore
    Discovery --> Adapters --> HAL
    LeaseMgr -.->|释放/接管句柄| HidTransport
    SessionMgr -.->|注入设备匹配| WebHIDHub
```

### 3.1 四层职责边界

1. **设备发现与传输层（Discovery & Transport）**
   - 监听操作系统级 USB/HID/BLE 设备插拔事件（Windows 使用 `RegisterDeviceNotification` / SetupAPI 事件驱动，拒绝粗暴定时全量枚举）。
   - 维护设备逻辑树：识别**一拖多无线接收器**（如 Logitech Bolt / Unifying / Lightspeed）下的多个子设备索引（Device Index）。
   - 封装串行化的 HID 读写命令队列（Command Queue），避免多个 UI 请求同时向同一个 HID 端点发包导致报告错序。
2. **协议适配层（Protocol Adapters）**
   - 实现统一的 Rust Trait `ProtocolAdapter`，屏蔽不同厂商的 Report ID、报文长度（8/20/32/64 字节）、校验和算法与异步应答匹配规则。
   - 同时支持**编译期 Rust 适配器**（复杂状态机协议，如 HID++ 2.0）与**运行时声明式协议引擎**（JSON/YAML 描述寄存器与报文模板，覆盖大量公版国产外设）。
3. **统一能力抽象层（Capability HAL）与状态缓存**
   - 向上只暴露标准化的能力描述与读写接口，UI 永远不关心“这是罗技还是雷蛇”，只关心“该设备支持 `battery`、`dpi_stages`、`polling_rate`、`rapid_trigger`”。
   - 维护本地持久化快照缓存（SQLite / JSON），解决无线外设休眠无法拉取当前状态的问题。
4. **表现层与 WebHID 容器（UI & WebHID Hub）**
   - **原生模式**：支持原生协议的设备直接进入极简统一 UI。
   - **混合/回退模式**：暂未适配原生协议或仅有部分功能原生化的设备（如仅原生读取电量，但高级改键回退到网页驱动），可一键在内置标签页打开其官方 WebHID 网页，并自动完成底层句柄交接。

---

## 4. 核心技术难点与工程落地方案

### 4.1 难点一：多接口过滤与无线接收器子设备建模
一个现代无线鼠标/键盘插上电脑后，在 Windows 设备管理器里通常会同时暴露 **3~6 个 HID 接口**（标准键盘/鼠标输入、多媒体控制 Consumer Control、厂商自定义配置通道 Vendor-Defined）。

- **精准端点匹配规则**：
  设备匹配绝不能只看 `(VID, PID)`，必须建立四元组指纹：
  `(vid, pid, usage_page, usage)` + 可选的 `interface_number`（如 `usage_page >= 0xFF00` 为常见厂商自定义通道；VIA 键盘固定 `usage_page = 0xFF60, usage = 0x61`；罗技 HID++ 2.0 短/长报文分别对应特定 `usage_page = 0xFF00` 的 `usage = 0x01 / 0x02`）。
- **物理设备（Transport）与逻辑设备（LogicalDevice）分离**：
  - 有线设备：`1 Physical Transport -> 1 LogicalDevice`。
  - 2.4G 一拖多接收器（如 Bolt/Unifying）：`1 Physical Transport -> N LogicalDevices`（通过 `device_index` 1..6 区分）。
  - 双模/三模同一外设（有线 + 2.4G + 蓝牙同时或交替连接）：通过硬件序列号（Serial Number）或协议内读取的唯一硬件 ID（如 HID++ Unit ID / BLE MAC）做**逻辑合并（Device Deduplication）**，避免托盘里同一只鼠标因为插线充电而变成两个设备。

### 4.2 难点二：Windows HID 独占冲突与官方驱动共存
在 Windows 上，某些官方驱动或服务（如 `lghub_agent.exe`、`Razer Synapse Service`、`iCUE.exe`）会以独占方式打开 HID 接口，或虽然允许共享打开，但双方同时收发 Feature/Output Report 会导致回包被官方驱动抢走、配置被后台静默覆盖。

- **三层防御机制**：
  1. **只读嗅探优先 & 共享打开检测**：打开 HID 通道失败并返回 `ERROR_SHARING_VIOLATION (32)` 或 `ERROR_ACCESS_DENIED (5)` 时，将设备状态标记为 `CONFLICT_LOCKED`，而非静默崩溃。
  2. **已知冲突进程指纹库**：维护常见官方驱动后台进程映射表（如 `VID 0x046D -> lghub_agent.exe / logioptionsplus_agent.exe`、`VID 0x1532 -> Razer Synapse 3.exe / GameManagerService.exe`）。当读写超时或句柄打开失败时，精准提示用户：“检测到 Logitech G HUB 正在后台运行，可能导致指令冲突，建议先退出 G HUB”。
  3. **绝不擅自 `taskkill`**：仅提供引导说明或用户显式确认后的辅助关闭动作，同时支持将某设备标记为“由官方驱动接管（忽略模式）”。

### 4.3 难点三：无线外设休眠、唤醒与本地状态缓存机
无线鼠标/键盘在静置 1~5 分钟后进入深度休眠，此时接收器仍在线，但发送查询报文会返回超时或 `Resource Unavailable (HID++ Error 0x09)`。

- **设备有限状态机（FSM）**：
  ```
  [Disconnected] --(USB/BLE Plugged)--> [Probing]
  [Probing]      --(Handshake OK)-----> [Online]
  [Probing]      --(Timeout / No Resp)-> [Sleeping (Cached)]
  [Online]       --(Idle / Poll Miss)--> [Sleeping (Cached)]
  [Online/Sleep] --(Open WebHID Tab)---> [LeasedToWebHID]
  [Sleeping]     --(Passive Event / User Clicks Wake)--> [Online]
  ```
- **状态缓存与乐观 UI**：
  - 每次成功读写设备状态后，将完整 `DeviceSnapshot`（电量、上次更新时间、DPI 档位、回报率等）持久化至本地 SQLite。
  - 设备处于 `Sleeping` 时，托盘和界面**直接展示缓存状态**并附带柔和提示（如“休眠中 · 电量 78% · 12分钟前”），绝不阻塞界面或弹出报错。
  - **被动监听优先（Passive Listening）**：在协议允许的情况下（如 HID++ 电池变化广播、DPI 切换按键通知），后台异步监听 Input Report 即可更新状态，大幅降低主动轮询带来的耗电与唤醒干扰。
  - **离线配置暂存（Pending Write）**：如果用户在鼠标休眠时修改了参数，可提示“请晃动鼠标唤醒以应用设置”，一旦侦测到设备恢复在线立即自动下发。

### 4.4 难点四：原生核心与内置 WebHID 容器的无缝协作（通道租约交接）
这是**混合架构最核心的独创工程点**。如果 Rust 核心正打开着某款国产鼠标的 `0xFF00` 接口用于轮询电量，用户此时在 OmniHID 里点击“打开官方网页驱动”，Chromium 的 WebHID 可能会因为句柄争抢或报文互串导致网页驱动连接失败或读错数据。

- **通道租约交接机制（Transport Lease Handoff）**：
  1. 当用户打开设备 `D` 的内置 WebHID 标签页时，Electron 主进程向 `LeaseManager` 申请 `lease(device_id, owner="webhid")`。
  2. `LeaseManager` 通知 Rust 核心暂停对 `D` 的轮询并**彻底释放（Close）**对应的 `HidDevice` 句柄。
  3. Electron 的 `WebContentsView` 加载厂商网页驱动 URL，并监听 `session.on('select-hid-device')`：
     - 自动在候选设备列表中按 `(vid, pid)` 匹配当前设备 `D`，通过 `callback(matchedDeviceId)` **静默完成授权**（用户无需面对陌生的浏览器设备选择弹窗）。
     - 通过 `session.setDevicePermissionHandler` 仅对白名单域名授予对应 `VID/PID` 的权限，杜绝任意网页越权访问其他外设。
  4. 当用户关闭该 WebHID 标签页或切换回原生面板超过设定时间（如 5 秒）后，`LeaseManager` 回收租约，Rust 核心重新打开句柄并拉取一次最新配置同步本地缓存（确保用户在网页里改完的参数立刻反映在原生托盘/状态里）。

### 4.5 难点五：声明式协议引擎（应对大量国产公版外设）
市面上大量国产鼠标（原相 PAW3395/3950 + 博通/泰凌微/Nordic/星闪公版方案）与磁轴键盘（同源公版 WebHID 框架）的报文高度相似，往往仅在 `VID/PID`、寄存器地址偏移或枚举值上略有差异。

- **分层适配策略**：
  - **Tier 1（Rust 原生插件）**：面向协议复杂、带多级 Feature Discovery 或加密握手的协议（如 Logitech HID++ 2.0、QMK/VIA/VIAL、OpenRazer）。
  - **Tier 2（声明式 JSON/YAML 设备描述）**：面向固定命令字 + 偏移量读写的公版方案。社区贡献者只需提交一个 `.yaml` 文件定义报文模板与字段编解码规则，无需写 Rust 代码或重新编译主程序。
  - **Tier 3（WebHID 目录条目）**：最轻量级贡献！只需提交 10 行 JSON（`vid`、`pid`、`name`、`webhid_url`、`vendor`），即可让一款全新外设立刻获得“热插拔自动识别 + 一键内嵌网页驱动”体验。
- **安全护栏（Static Validator）**：
  - 声明式配置引擎在加载任何社区 YAML 前执行 Schema 校验，禁止任何匹配已知 Bootloader/DFU Usage Page 或声明为固件擦写类别的指令。

---

## 5. 核心数据模型与仓库结构规划

### 5.1 统一能力抽象模型（Capability HAL Schema）

前端 UI 完全由后端下发的 `CapabilityManifest` 与 `DeviceSnapshot` 驱动，示例数据结构（TypeScript 表示，与 Rust `serde` 结构体严格对齐）：

```typescript
export type ConnectionMode = 'wired' | 'dongle_24g' | 'bluetooth';
export type DeviceStatus = 'online' | 'sleeping' | 'conflict_locked' | 'leased_webhid' | 'disconnected';

export interface DeviceInfo {
  id: string;                 // 稳定逻辑 ID (如 serial / hardware_uid)
  name: string;
  vendor: string;
  category: 'mouse' | 'keyboard' | 'headset' | 'receiver' | 'unknown';
  vid: number;
  pid: number;
  connection: ConnectionMode;
  status: DeviceStatus;
  adapterTier: 'native' | 'declarative' | 'webhid_only';
  webhidFallback?: {
    url: string;
    label: string;
    allowedOrigins: string[];
  };
  capabilities: CapabilityManifest;
  conflictProcess?: string;   // 如 "lghub_agent.exe"
}

export interface CapabilityManifest {
  battery?: { readable: boolean; hasChargingState: boolean; hasVoltage?: boolean };
  mouse?: {
    dpi: { min: number; max: number; step: number; maxStages: number; independentXY?: boolean };
    pollingRatesHz: number[];         // e.g. [125, 250, 500, 1000, 2000, 4000, 8000]
    lodMm?: number[];                 // e.g. [1, 2]
    debounceMs?: { min: number; max: number };
    buttonRemap?: { slots: number };
  };
  keyboard?: {
    protocol: 'via' | 'vial' | 'proprietary';
    layers: number;
    rapidTrigger?: { minMm: number; maxMm: number; stepMm: number };
  };
  lighting?: {
    zones: string[];
    modes: ('static' | 'breathing' | 'rainbow' | 'off')[];
  };
}
```

### 5.2 声明式设备描述示例（Tier 2 / Tier 3 YAML）

```yaml
# device-db/devices/example-mouse.yaml
schema_version: 1
id: "generic-paw3395-mouse"
name: "Example 3395 Wireless Mouse"
vendor: "ExampleVendor"
category: "mouse"

match:
  - vid: 0x1234
    pid: 0x5678
    connection: "dongle_24g"
    usage_page: 0xFF00
    usage: 0x01
  - vid: 0x1234
    pid: 0x5679
    connection: "wired"
    usage_page: 0xFF00
    usage: 0x01

webhid_fallback:
  label: "官方网页驱动"
  url: "https://driver.example.com/"
  allowed_origins:
    - "https://driver.example.com"

protocol:
  type: "declarative_hid_v1"
  report_size: 64
  checksum: "xor_last_byte"
  commands:
    read_battery:
      request:  [0x08, 0x04, 0x00]
      response:
        match_prefix: [0x08, 0x04]
        fields:
          level:    { offset: 4, type: "u8", clamp: [0, 100] }
          charging: { offset: 5, type: "bool" }
    set_polling_rate:
      enum_map: { 125: 0x08, 250: 0x04, 500: 0x02, 1000: 0x01 }
      request_template: [0x08, 0x07, "${value}"]
```

### 5.3 推荐 Monorepo 目录结构

```text
OmniHID/
├── crates/
│   ├── omnihid-core/          # Rust 核心库：热插拔监听、HID 传输队列、设备状态机、HAL
│   ├── omnihid-protocols/     # Tier 1 协议适配器 (hidpp20, qmk_via, openrazer_compat, declarative)
│   ├── omnihid-napi/          # NAPI-RS 绑定层，供 Electron 主进程调用
│   └── omnihid-cli/           # 开发者命令行调试工具 (枚举接口、嗅探/抓包、回放测试报文)
├── device-db/
│   ├── schemas/               # JSON Schema (CI 自动校验社区提交的设备文件)
│   ├── conflicts.json         # 常见官方驱动冲突进程表
│   ├── webhid-directory/      # Tier 3 厂商网页驱动目录 (迈从/ATK/Keychron/Wooting/VIA 等)
│   └── devices/               # Tier 2 声明式设备协议 YAML 库
├── apps/
│   └── desktop/               # Electron + React + TypeScript 桌面应用
│       ├── electron/          # Main process: 托盘聚合、LeaseManager、WebHID Session 管控
│       └── src/               # Renderer: 动态能力面板、设备总览、WebHID 多标签容器
├── docs/
│   ├── protocol-reversing.md  # 协议逆向指南 (Wireshark USBPcap & WebHID Hook)
│   └── contributing-device.md # 社区新增外设 PR 模板
└── PLAN.md
```

---

## 6. 务实的分阶段 MVP 落地路线图

### 阶段 0：工程脚手架与诊断工具（3~4 天）
- **目标**：先不写华丽 UI，打通“Rust 核心 <-> Windows HID 硬件 <-> Electron 通信”的最小闭环。
- **关键交付物**：
  1. 初始化 Cargo Workspace + pnpm Monorepo（`omnihid-core`、`omnihid-napi`、`omnihid-cli`、`apps/desktop`）。
  2. 完成 `omnihid-cli probe` 命令：列出本机所有外设的 `VID/PID/UsagePage/Usage/Interface/Path/Serial`，并验证 Windows 下 `WM_DEVICECHANGE` 热插拔事件监听。
  3. 确定你桌面现有的 **2~3 件主力靶机外设**（例如 1 只主流无线鼠标 + 1 把 VIA/国产键盘），用 `omnihid-cli` 抓出它们的准确接口指纹。

### 阶段 1：MVP 原生闭环——电量托盘 + 基础参数读写（1~2 周）
- **目标**：让 OmniHID 真正替代掉你桌面上至少 1~2 个厂商驱动，进入**自己每天都会开着自用（Dogfooding）**的状态。
- **关键交付物**：
  1. 实现核心传输层（串行命令队列 + 超时重试）与 `Online / Sleeping / Conflict` 状态机 + 本地快照缓存。
  2. 接入首批高性价比原生协议：
     - 若靶机含罗技鼠标：实现 **HID++ 2.0 基础子集**（Root/FeatureSet 枚举 + `0x1000/0x1004` Unified Battery + `0x2201` Adjustable DPI + `0x8060/0x8061` Report Rate）。
     - 若靶机含 QMK/VIA 键盘：实现 **VIA 协议基础子集**（`0xFF60/0x61` 通道读取版本、当前层与基础键码/背光）。
     - 若靶机含国产公版鼠标：先抓包完成对应协议的原语读写。
  3. **系统托盘聚合器**：托盘图标 Hover / 菜单实时展示所有已连接外设的电量与充电图标，低电量（如 <15%）系统通知提醒。
  4. **极简原生设置页**：按 Capability HAL 动态渲染 DPI 滑块/档位、回报率切换与冲突检测提示。
  5. **无窗低内存常驻模式**：关闭主窗口自动销毁渲染进程，后台仅留 Rust 核心 + 托盘服务。

### 阶段 2：混合架构成型——内置 WebHID 容器与通道租约交接（1~2 周）
- **目标**：瞬间把支持的外设覆盖率从 3 款扩大到市面上几十上百款支持 WebHID 的热门国产/客制化外设。
- **关键交付物**：
  1. 实现 `WebContentsView` 多标签 WebHID 容器，支持按厂商独立 Session 隔离。
  2. 实现 `LeaseManager`（通道租约交接）：打开某设备网页驱动时自动释放 Rust HID 句柄，关闭时收回并同步最新状态。
  3. 实现 `select-hid-device` 自动静默匹配与域名-VID/PID 白名单权限管控。
  4. 预置首批 **Tier 3 WebHID 目录**（覆盖迈从 MCHOSE、ATK/VGN、达尔优、雷柏、Keychron Launcher、VIA、VIAL、Wooting/Wootility 等常见官方公开网页驱动入口），插上即在首页出现设备卡片，一键打开。

### 阶段 3：声明式协议引擎与社区生态基建（2~3 周）
- **目标**：把“写代码适配外设”变成“写 YAML 配置适配外设”，为开源社区贡献铺路。
- **关键交付物**：
  1. 在 `omnihid-protocols` 中实现 `declarative_hid_v1` 解释器，支持常见定长报文、大小端整型、位掩码、简单校验和（XOR / Sum8 / CRC16）。
  2. 提供内置 **WebHID 报文调试器（抓包助手模式）**：在内置 WebHID 容器中可选开启只读 `HIDDevice.prototype.sendReport / oninputreport` 日志录制，帮助开发者与高级用户 5 分钟分析出国产公版网页驱动的报文格式，直接生成 YAML 草稿！
  3. 建立 `device-db` 的 JSON Schema 与 GitHub Actions 自动校验（含 Bootloader/DFU 危险指令拦截检查）。
  4. 补充实用日常功能：按前台激活进程（`.exe`）自动切换外设板载 Profile（如进入游戏切 4000Hz + 游戏 DPI，回桌面切 1000Hz 省电）。

### 阶段 4：长期演进（后续迭代）
- 蓝牙 BLE GATT 电量与基础状态读取（Windows `WinRT` / `btleplug`），覆盖无 2.4G 接收器的纯蓝牙耳机与键盘。
- 跨品牌极简灯效同步（基于 Capability HAL 抽象统一颜色/呼吸/休眠熄灯）。
- 跨平台扩展（macOS IOKit 权限与 Linux `udev` 规则自动生成）。

---

## 7. 逆向工程与自动化测试保障

为了避免“改一行代码测不了 10 个硬件”的维护噩梦，从第一天就建立虚拟测试基建：

1. **Mock Transport（虚拟硬件回放测试）**
   - `omnihid-core` 的传输层抽象为 `trait HidTransport { fn write(&mut self, data: &[u8]) -> Result<()>; fn read_timeout(&mut self, buf: &mut [u8], ms: u32) -> Result<usize>; }`。
   - 所有协议适配器单元测试均通过 `MockHidTransport` 注入录制好的真实硬件请求/响应报文对（Golden Packet Fixtures），确保 CI 无真机也能 100% 回归验证协议解析逻辑。
2. **两套标准逆向工作流**
   - **有官方网页驱动的设备（效率最高）**：直接利用 OmniHID 阶段 3 的 WebHID Hook 或 Chrome DevTools 断点拦截 `sendReport` / `sendFeatureReport` / `inputreport`，半小时内即可还原全部寄存器定义。
   - **纯本地驱动的设备**：使用 Wireshark + USBPcap 过滤指定设备地址，单变量操作（例如只把 DPI 从 800 改到 1600）做报文 Diff 对比，并优先查阅开源社区已有文档（Solaar、libratbag、OpenRazer、OpenRGB、QMK）避免重复造轮子。
3. **安全发布底线**
   - 严禁未经校验的模糊测试（Fuzzing）直接发往真实外设的未知 `UsagePage` 或 `Feature Report`。
   - 所有社区 PR 必须附带“仅影响运行态/板载常规参数，不触碰 Bootloader”的报文抓包说明。
