# 贡献新外设适配指南（Contributing a Device）

OmniHID 采用**三级分层适配体系**，社区贡献者无需买全所有外设，也无需从零编写复杂驱动代码。

---

## 第一步：探测本机外设指纹

连接外设后，在项目根目录运行：

```powershell
cargo run -p omnihid-cli -- probe --all
```

记录目标设备的以下信息：
- `VID`（厂商 ID，如 `0x373B`）与 `PID`（产品 ID，如 `0x11D8`）
- 厂商自定义配置通道的 `UsagePage`（通常 `>= 0xFF00`）、`Usage`、接口号 `IF` 以及 `In/Out/Feat` 报文长度。

---

## 第二步：选择适配层级

### Tier 3：仅新增官方 WebHID 网页驱动入口（最简单，1 分钟完成）
如果该外设已有厂商官方网页驱动，直接编辑 `device-db/webhid-directory/vendors.json`，补充 `vids`、`url` 与 `allowed_origins` 即可。

### Tier 2：提交声明式 YAML 原生协议（电量 / 回报率 / DPI）
如果希望 OmniHID 原生接管托盘电量显示与高频参数控制：

1. 在 OmniHID 桌面端打开该设备的内置 WebHID 容器；
2. 点击顶部 **“开启报文抓包助手”**，在网页驱动里触发单变量操作（如刷新电量、切 1000Hz -> 4000Hz、改 DPI 800 -> 1600）；
3. 点击抽屉中的 **“保存到 device-db”** 生成草稿，按抓到的字节偏移完善 `read_battery` / `set_polling_rate` / `set_dpi`；
4. 运行本地校验确保格式与安全规则全部通过：
   ```powershell
   cargo run -p omnihid-cli -- validate-db
   ```

### Tier 1：复杂协议 Rust 原生适配器
对于需要多级 Feature Discovery 或复杂握手的协议（如 HID++ 2.0、QMK/VIA、OpenRazer），请在 `crates/omnihid-protocols/src/` 下实现 `ProtocolAdapter` Trait，并务必附带基于 `MockHidTransport` 的 Golden Packet 单元测试。

---

## PR 审核底线（必须遵守）
1. **严禁提交任何进入 Bootloader、DFU 或固件刷写（OTA/Flash/Erase ROM）的指令**；
2. 严禁复制厂商闭源客户端的反编译代码或二进制文件；
3. 提交 PR 前请确认 `cargo test --workspace` 与 `cargo run -p omnihid-cli -- validate-db` 全部通过。
