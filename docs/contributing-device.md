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
3. 点击抽屉中的 **“保存草稿”**。保存成功后会显示完整路径；每次抓取单独保存在应用用户数据目录的 `drafts/` 下，不会覆盖旧草稿或自动加载为设备协议。
4. 检查并完善草稿中的设备信息、报文字节偏移及命令，将审核后的 YAML 以唯一设备 ID 放入 `device-db/devices/`；
5. 运行本地校验确保格式、安全规则和设备指纹均无冲突：
   ```powershell
   cargo run -p omnihid-cli -- validate-db
   ```

声明式文件只从 `device-db/devices/` 加载。[PAW3395 示例](examples/example-paw3395.yaml) 仅用于说明格式，不是经过验证的设备适配。不同文件即使 ID 不同，也不能声明有交集的匹配规则。VID、PID 必须匹配；省略 `usage_page` 或 `usage` 表示该字段不限。不要用连接方式或文件排列顺序来区分协议。如果同一设备的多个接口同时命中，运行时也不会自动挑选其中一个写入。

`3554:FA09 / FF02:0002` 之前同时被模板和 ATK 适配声明，且两份协议描述的可写设置不同。在能用可靠证据区分前，此接口不提供声明式原生控制；保留设备发现和已配置的 WebHID 入口。`373B:11D8 / FF02:0002` 的 ATK 规则不变。恢复其他匹配规则时，请附上能够唯一标识该适配的描述符及验证依据。

### Tier 1：复杂协议 Rust 原生适配器
对于需要多级 Feature Discovery 或复杂握手的协议（如 HID++ 2.0、QMK/VIA、OpenRazer），请在 `crates/omnihid-protocols/src/` 下实现 `ProtocolAdapter` Trait，并务必附带基于 `MockHidTransport` 的 Golden Packet 单元测试。

---

## PR 审核底线（必须遵守）
1. **严禁提交任何进入 Bootloader、DFU 或固件刷写（OTA/Flash/Erase ROM）的指令**；
2. 严禁复制厂商闭源客户端的反编译代码或二进制文件；
3. 提交 PR 前请确认 `cargo test --workspace` 与 `cargo run -p omnihid-cli -- validate-db` 全部通过。
