# OmniHID

**面向多品牌桌面外设的混合架构统一控制中心（Hybrid Unified Peripheral Control Hub）**

终结桌面同时挂着 G HUB、Synapse、iCUE、Armoury Crate 外加一堆浏览器网页驱动的割裂体验：
- **核心高频功能原生接管**：统一系统托盘电量聚合、低电量桌面提醒、DPI/回报率原生控制、按前台进程自动切换外设配置、官方驱动冲突探测。
- **长尾/复杂设备无缝回退内置 WebHID 容器**：通过独立隔离的 `WebContentsView` 一键打开厂商官方网页驱动，仅从已发现设备入口向匹配的 `VID/PID`（有序列号时同时匹配序列号）和允许来源授予权限，目录入口仅预览；支持原生与网页驱动之间的**通道租约交接（Transport Lease Handoff）**，以及内置**只读 WebHID 报文抓包助手**。

---

## 核心架构

详见完整架构与路线图文档：[PLAN.md](./PLAN.md)

| 层级 | 目录 | 技术栈与职责 |
| :--- | :--- | :--- |
| **Rust 原生核心** | `crates/omnihid-core` | 纯 Rust Win32 SetupAPI/HID 枚举、多接口去重、`WM_DEVICECHANGE` 热插拔监听、官方驱动冲突探测、无注入前台进程检测、状态机与本地快照缓存 |
| **协议与声明式引擎** | `crates/omnihid-protocols` | Tier 1 原生适配器（QMK/VIA、Logitech HID++ 2.0）+ Tier 2 YAML 声明式协议引擎（内置 DFU/Bootloader 危险指令拦截） |
| **命令行工具 & 桥接** | `crates/omnihid-cli` | `probe`、`watch`、`watch-app`、`set-polling`、`set-dpi`、`conflicts`、`validate-db` |
| **设备知识库** | `device-db/` | 官方驱动冲突进程库、Tier 3 WebHID 官方网页驱动目录、Tier 2 声明式设备 YAML |
| **混合桌面端** | `apps/desktop` | Electron + React + TypeScript：无窗低内存托盘常驻、动态能力控制面板、场景联动规则、内置 WebHID 容器与只读报文抓包抽屉 |

---

## 快速开始（Windows）

### 前置依赖
- Rust (`cargo` / `rustc` MSVC toolchain)
- Node.js 22+ & `pnpm`

### 1. 编译与运行 Rust 硬件探测
```powershell
cargo test --locked --workspace
cargo build --release --locked -p omnihid-cli
cargo run --release --locked -p omnihid-cli -- validate-db
# 已连接受支持的设备时，再运行：
# cargo run --release --locked -p omnihid-cli -- probe --handshake
```

### 2. 安装并启动桌面端
```powershell
pnpm install
# 若在 Node.js v24 下遇到 Electron 解压不完整，运行修复脚本：
# .\scripts\fix-electron-install.ps1

pnpm --filter @omnihid/desktop start
```

---

## 安全与法律红线
- **严禁 OTA / DFU / 固件刷写**：`validate-db` 与声明式引擎均静态阻断包含 Bootloader / 固件擦写语义的指令，防止硬件变砖。
- **不使用进程注入或输入 Hook**：前台进程联动仅调用标准 Win32 只读元数据 API（`GetForegroundWindow` + `QueryFullProcessImageNameW`），这不构成对第三方反作弊系统兼容性的保证。
- **净室协议实现**：不打包或反编译任何厂商闭源客户端二进制文件。

发布前请完成 [Windows 与外设验收清单](./docs/release-checklist.md)。CI 通过不等于已通过真机或安装包验收。

## 贡献新外设适配
无需从头写 Rust 代码，按设备协议复杂度选择 Tier 3（10 行 JSON）或 Tier 2（YAML 描述）即可提交适配，详见：[docs/contributing-device.md](./docs/contributing-device.md)。
