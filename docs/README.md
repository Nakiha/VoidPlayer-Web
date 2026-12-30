# 文档导航

先查当前行为契约，再按 [验证说明](testing.md) 选择测试。测试范围与命令以 [统一清单](../scripts/testing/manifest.json) 为准；历史结果不代表当前版本通过。

## 当前行为与开发入口

- [HTTP API](http-api.md)：媒体资产、版本化内容、显式构建命令及后端接口清单。

| 主题 | 文档 |
| --- | --- |
| 开发启动与仓库约束 | [项目首页](../README.md)、[AGENTS.md](../AGENTS.md) |
| 架构与失败边界 | [架构](architecture.md)、[失败隔离](failure-isolation.md)、[容器恢复](container-recovery.md) |
| 测试、CI 与报告 | [验证说明](testing.md)、[脚本索引](../scripts/README.md) |
| ChatGPT Sites 与纯静态分发 | [Sites 本地文件版](../deploy/sites.md) |
| 独立程序、HTTPS 与桌面安装 | [便携运行](../deploy/standalone.md)、[安装与离线使用](../deploy/web-app.md) |
| 服务端日志与上传报告 | [轮转、配额与保留](server-logging.md) |
| 用户、访客、状态分享与片源标注 | [身份与分享](identity-and-sharing.md)、[URI 状态与 ABI 分享](uri-state.md) |
| 媒体库与存储 | [媒体库索引](media-library-evolution.md)、[只读存储适配器接入](../examples/media-provider/README.md)、[存储位置](library-location.md)、[文件管理](library-file-management.md) |
| 索引、定位与时间戳 | [渐进索引](progressive-indexing.md)、[统一索引](unified-indexing.md)、[JS 容器与索引](js-container-migration.md)、[FLV 时间线](flv-timeline.md)、[MP4 Range 边界](mp4-range-boundaries.md)、[时间戳兼容](timestamp-compatibility.md) |
| 色彩与帧资源 | [色彩链路契约](color-pipeline.md)、[HDR 支持](hdr-support.md) |
| HTTP Agent 与可选页面宿主 | [HTTP 接口](agent-http.md)、[本机页面桥](local-mcp-page-bridge.md) |
| 默认静音与单轨出声 | [顺带音频边界](opportunistic-audio.md) |
| 外观与界面 | [主题约定](../src/themes/README.md)、[本地化维护](localization.md)、[图标资源](../design/README.md) |

## 专项验证与诊断

- [合成媒体库验收](generated-library-acceptance.md)：生成夹具、执行矩阵与恢复基准；不以合成吞吐替代真实网络存储。
- [Windows 色彩验证](windows-color-validation.md)：独立 FFmpeg 平面对照与明确的验收边界。
- [SDR 本地取证](sdr-color-evidence.md)：同片同 PTS 诊断、报告字段与隐私边界。
- [Edge 原生 YUV 复现](edge-native-yuv-repro.md)：独立合成复现、固定上游源码定位与未确认根因；可重跑，不代表当前浏览器已经通过或失败。

## 发布历史与原始证据

- [四轮仓库审计复核](audit-review.md)整理了升级影响、采用与保留的方案、故障验证和本机播放对照。

- [2.6.3](releases/2.6.3.md)、[2.6.2](releases/2.6.2.md)、[2.6.1](releases/2.6.1.md)、[2.6.0](releases/2.6.0.md)、[2.5.0](releases/2.5.0.md)、[2.4.5](releases/2.4.5.md)、[2.4.4](releases/2.4.4.md)、[2.4.3](releases/2.4.3.md)、[2.4.2](releases/2.4.2.md)、[2.4.1](releases/2.4.1.md)、[2.4.0](releases/2.4.0.md)、[2.4.0-rc.1](releases/2.4.0-rc.1.md)、[2.3.1](releases/2.3.1.md)、[2.3.0](releases/2.3.0.md)、[2.2.1](releases/2.2.1.md)、[2.2.0](releases/2.2.0.md)、[2.1.0](releases/2.1.0.md)、[2.0.0](releases/2.0.0.md)、[1.0.0](releases/1.0.0.md)、[0.7.0](releases/0.7.0.md)；全部发布说明按版本保留在 [releases/](releases/)，不随当前代码重写。
- [帧契约验收数据](frame-contract-acceptance.json)与 [evidence/](evidence/) 保留原始通过和失败产物。解释入口见 [本地化证据边界](localization.md#historical-evidence-and-limitations)、[HDR 验证](hdr-support.md#验证)、[测试证据边界](testing.md#历史证据的读取边界)。
- 不可丢失的旧色彩失败结论及固定版本来源集中在 [色彩证据边界](color-pipeline.md#历史负面证据的边界)。未提交的本地产物不能在当前 checkout 中复核。

已完成计划、过期审计、设计过程和重复阶段报告直接删除，不建归档副本；细节通过 Git 历史查询。当前约束并入负责该行为的文档，可重复执行的入口归入验证说明，不因整理而改变门限或把旧失败改写成通过。

- [紧凑格式与检索](code-format.md)、[可执行模块边界](module-boundaries.md)：紧凑样例、改动行卫生、宿主环境、领域依赖与循环门禁。
