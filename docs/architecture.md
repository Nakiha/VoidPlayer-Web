# 架构与行为边界

可选临时 stdio 页面桥的宿主、授权与恢复边界见
[local-mcp-page-bridge.md](local-mcp-page-bridge.md)。桥只转发共享白名单到
已有页面 Agent/session facade；独立 HTTP 后台业务不依赖这个通道。

## 模块与宿主边界

`shared/` 保存浏览器与服务端共用的媒体解析、索引、分析计算和数据契约，按领域分目录。`src/` 拥有浏览器资源与交互；`server/` 拥有文件系统、数据库和 HTTP 服务。两类宿主都可引用共享层，不能互相引用；类型引用也遵守同一规则。

`npm run check:boundaries` 检查静态导入、类型引用、重新导出、字面量动态加载和 Worker URL，拒绝缺失入口及共享层的宿主依赖；浏览器测试脚本显式加载 `/src/` 或 `/shared/` 时，还检查文件和解构读取的运行时导出，覆盖混合模块拆分后的入口迁移。计算式模块加载仅允许已登记的 WASM/语言资源加载入口，共享层不允许计算式模块加载，包依赖仅准入可在两个宿主执行的 Mediabunny。`npm run check:shared` 在没有 DOM 类型的环境中编译共享层；边界负例和真实工程检查均进入 fast/source 与构建。

共享分析引擎通过 `AnalysisReader.indexCache` 使用可选的宿主缓存接口；浏览器 Worker 接入 IndexedDB，服务端使用自身已验证的索引。共享实现不创建浏览器存储、VideoFrame 或 Canvas。WebAssembly 的局部类型契约仅描述两个宿主共用的标准接口，不向工程安装 DOM 全局类型。构建指纹、前端来源摘要和发布源码包均包含 `shared/`。

分析名称按数据来源统一：`metadata` 指包元数据统计与曲线查询，`bitstream` 指需要深度解析的 NALU/GOP、参考关系和宏块/QP。共享计算、浏览器适配、会话协调和服务端分别保留各自宿主目录；图表与源画面覆盖层都归 UI。`src/` 顶层仅保留应用入口、构建信息、全局类型和样式，边界检查拒绝新增未归属的顶层代码模块。

`shared/analysis/quality/` 保存 [源平面 PSNR](source-plane-psnr.md)、[内部帧对执行体](source-frame-pair-psnr.md)和共享的有界原始帧解码器；`shared/wasm/frame.ts` / `shared/media/ffmpeg-color.ts` 保存宿主中立的帧 ABI 和色彩枚举映射。浏览器 Blob 适配在 `src/analysis/quality/`；媒体库文件、可信缓存证据、Node/Bun Worker 与一次性 HTTP 调用在 `server/analysis/quality/`，见 [服务端闭环](source-library-psnr.md)。不依赖 Session 或呈现器，不自动配对；持久单帧 PSNR 的事务提交/幂等、服务持有执行、物理退出围栏和独占恢复在同目录 `job-*` 适配，见 [任务 v1](source-psnr-jobs.md)。`quality.jobs` 仅声明该受限范围，#121 没有整体完成。

评分应用由 `server/quality-application.ts` 显式装配和恢复；媒体库只提供媒体/索引能力。任务中心使用读取投影和独立命令，执行器接收窄依赖。关闭先等待执行和父子协调，再释放存储。前端冻结提交、观察代次和完整证据装配的公共所有权见 [评分所有权契约](quality-ownership.md)。

## 会话与时间

`src/session.ts` 的 `ReviewSession` 是 UI 与页面 Agent 共用的浏览器会话入口。无宿主依赖的标注规则位于 `shared/review/`，HTTP 业务操作无需实例化浏览器会话。轨道为 A–H，时间单位是整数微秒，每个片源首个视频时间戳归零后再应用轨道偏移。

公共时长取偏移后各轨道结束时间的最大值。定位和播放对短轨道保留最后一帧。逐帧基于解码后的真实前后继 PTS，通过 `src/presentation/presenter.ts` 的公平步进规划避免跳过中间帧，不假设固定帧率。

播放采用每轨独立解码和有界帧队列，公共时钟受解码覆盖范围约束。进度通过 `subscribeProgress` 在呈现 tick 更新；完整 UI 状态快照约每 100ms 更新。标注由会话内的 SessionAnnotations 管理，UI 只读复用冻结快照，修改单条时保留未改动标注的身份。页面 Agent 的 getState 和导出结果仍是独立副本。暂停、取消、替换和关闭必须释放待处理帧，禁止旧请求覆盖新状态。

## 解码与呈现

浏览器帧/源/文件元数据合同统一位于 `src/media/contract.ts`；`source.ts` 只负责打开实现与路由。
解码器、session 和 presenter 直接依赖合同，不能让具体后端反向依赖打开入口。
共享媒体时间/描述、源色彩与呈现事实分别由 `shared/media/types.ts`、`shared/color/color-info.ts`
和 `shared/presentation/presentation-info.ts` 拥有，review 只保留评审与多轨协调。

v0.3.0 将本地/远程入口统一为字节识别（`container-probe.ts`）、解码选择与失败阶段策略（`media-policy.ts`）、软件适配器选择（`software-media.ts`）和 reference 原始平面准入（`reference-source.ts`）。容器只负责解封装/索引差异，不再各写一套 reference 回退和上屏规则。Mediabunny 已支持的容器共用 WebCodecs 入口；新增格式不应复制解码偏好、色彩校验或呈现代码。

FFmpeg 容器回退原本就调用 `vp_index_build` 扫描包建立 PTS/时长索引；旧的 `indexState` 缺失不能解释成无索引。TS 的修复是保留关键包字节位置与 DTS，随机定位从目标前的 GOP 解码，避免用 PTS 定位越过目标后从起点重解码。只有 TS 的二分定位索引写入包偏移；其他容器保留自身索引语义。首次扫描仍随文件长度增长，损坏或时间戳异常文件仍可能回扫。

`MediaInfo` 现在区分 `indexKind`、`seekStrategy`、`seekAnchorCount`；本地故障日志记录实际定位耗时、解码帧数和起点重试次数。完整时间索引不等于所有容器都有严格有界的随机访问能力。

| 路径 | 入口 | 边界 |
| --- | --- | --- |
| WebCodecs | `src/media/source.ts` | Mediabunny 解封装，通过文件或 HTTP Range 读取；浏览器负责支持的编码组合 |
| MP4 压缩包 | `src/media/decoding/mp4-engine.ts`、`shared/media/codecs/hevc-timeline.ts`、`src/media/decoding/packet-media.ts`、`src/media/decoding/packet-worker.ts` | TS 读取包索引，按 GOP 读取压缩数据；缺失重排时间的 HEVC 可恢复显示序并继续 WebCodecs，其余包回退由 WASM 解码 |
| JS TS / Matroska | `shared/media/containers/`、`src/media/decoding/js-container-engine.ts` | 已准入组合由 JS 解析和索引，WebCodecs 或 packet WASM 解码；具体范围见 [JS 容器契约](js-container-migration.md) |
| FFmpeg 剩余容器 | `src/media/decoding/ffmpeg-media.ts`、`src/media/decoding/ffmpeg-worker.ts` | 仅保留 AVI、MPEG-PS、原始 MPEG video；本地 Blob AVIO、远程 Range AVIO，不在浏览器整文件下载或写入 MEMFS；Node 本地文件测试仍有 512 MiB 上限 |
| FLV | `src/media/decoding/flv-media.ts`、`src/media/decoding/flv-engine.ts`、`shared/media/containers/flv-demux.ts`、`src/media/decoding/flv-decoder.ts` | Worker 内分块/Range 解封装，WebCodecs 或 packet-only WASM 解码；不使用整文件 MEMFS |

FLV 支持标准 AVC、legacy HEVC、private AV1/VVC，以及单轨 Enhanced FLV 的 avc1/hvc1/av01/vvc1。重复配置头可接受；支持从关键帧开始的同编码配置与分辨率切换，按配置段解码、drain 和定位，显示帧提交时才更新尺寸。中途更换编码种类、切换缺少关键帧、多轨 Enhanced FLV 和不支持的编码会返回诊断。它是可定位的文件播放器，不是 HTTP-FLV/RTMP 直播客户端。

普通 MP4 的 sample table 已给出包大小、时间戳和关键帧位置，因此读取索引不需要遍历 `mdat`。VVC 的 `vvcC` 配置由小范围 box 读取补充，包表、B 帧排序和 edit list 由 Mediabunny 的公开接口处理。分片 MP4 可能仍需遍历 fragment 头。FLV 缺少完整 sample table，由 TS 扫描 tag 头构建索引；64 KiB 预读可能覆盖部分载荷，小包密集文件仍可能读到大部分文件，但不会整文件驻留。

Range 压缩数据缓存每轨最多 8 MiB（MP4 解封装库另有最多 1 MiB 缓存）；MP4/FFmpeg 以 256 KiB 块读取，FLV 以 64 KiB 块读取。HTTP 必须返回精确的 206/Content-Range；忽略 Range、截断、响应过长及文件版本变化都报输入错误，不静默退回整文件下载。FFmpeg 同步 AVIO 通过 SharedArrayBuffer 与异步 fetch 桥接，需要 COOP/COEP 跨源隔离。TS/MKV 的 JS 首次索引也可能扫描大量包或载荷；更换容器实现不代表首扫零 I/O。

索引用于真实帧时间、关键帧定位、倒退逐帧和尾帧定位。当前已支持首帧就绪后开放轨道并在后台渐进索引。会话和 UI 区分已索引范围、暂定时长、index-wait 与 catching-up；跳转/加入轨道仅等待目标所需的前缀，未完成索引不等于不能播放。具体边界见 [渐进索引](progressive-indexing.md)。

WASM core 的源码、裁剪和构建位于独立 `VoidPlayer-FFmpeg-Build` 仓库的 `wasm` 分支。本仓库通过 `scripts/sync-wasm-core.sh` 消费产物，产物不进入 Git。FLV 和 MP4 压缩包路径复用已有 packet API，不需要修改 core。跨源隔离时优先尝试多线程 core，否则使用单线程；多轨共享线程预算。

换片准备期间仍保留旧源及其预算用于失败回滚。旧源释放后，软件源在下一次主动取帧时重新申请可用线程，按当前轨道数量和 CPU 余量恢复，不能把新源永久固定在换片重叠期间的低配额。增加预算与同源取帧串行；普通解码器的线程设置只影响新上下文，因此候选使用独立 pthread 池，并在命中原始目标帧后才替换旧解码器。压缩包路径保留同一 reader 和索引；FFmpeg 容器路径等待索引完整后，在候选 core 中导入原有记录、损坏前段边界和原始 ticks，不重建索引。失败释放新增预算并保留原解码器，输入错误仍传播；已释放源不能被迟到的预算回滚复活。单线程模式不升级，VVC 实验性在线增长继续走既有 tuner。每个片源 Worker 按带摘要的资源 URL 共享下载与编译结果，最多保留两个 Module，失败可重试。注入的二进制独立处理。实例、内存、上下文和线程池不跨解码器共享。

锁定的播放胶水没有导出 PThread。仅在浏览器解码 Worker 内，多线程实例存活期间由 `pthread-owner.ts` 托管子 Worker 构造器。同步预建的 em-pthread 归创建者，后续按胶水首条消息中的 wasmMemory 区分实例。上下文关闭、初始化失败、候选回滚或替换后立即终止对应子线程，最后一个实例释放后恢复宿主构造器。页面和单线程路径不安装此适配。升级上游胶水时用 `browser-playback-core-lifecycle-chromium` 验证构造、失败和销毁计数。关闭片源仍终止外层 Worker。

`presenter.ts` 是上屏入口，解码器不直接绘制。视频呈现层只使用视口大小的 WebGPU 表面，`presentation-surface.ts` 仅保留几何合同；缺失 WebGPU 或呈现失败明确报错，不切换后端。必要的浏览器色彩转换使用 2D 中转后仍交给 WebGPU；缩小时 LINEAR、放大时 NEAREST。源帧 canvas 在像素工具和缩略图请求 presenter.captureFrame 时才生成。500× 缩放不会分配 500× 的显示缓冲。

HDR 显示目标为显式选择：合法高位深 PQ/HLG 平面可使用自有 HDR 转换；浏览器原生帧仅在 float16 Display-P3、无限 HDR headroom 和扩展 WebGPU 画布能力满足时使用浮点桥接，其余环境明确降级为 SDR 预览。截图与缩略图始终为 SDR。能力与验证边界见 [HDR 支持](hdr-support.md)。WASM ABI v2 交付原精度 YUV，由呈现层转换，兼容资源仍可使用 RGBA；浏览器色彩管理、真实显示扫描和不同设备性能需要分别验证，解码成功不是显示准确性的证明。实际资源、源标签与转换责任见 [色彩链路契约](color-pipeline.md)。

## 标注与界面

标注是源帧坐标下的矢量对象，可以延伸到画面外围的对应视口。`strokeWidth` 存 CSS 像素，缩放时保持屏幕线宽；绘图颜色属于内容，不随 UI 主题改变。

图层顺序为背景网格、视频、标注 SVG、浮动控件。SVG 使用独立的视口与 viewBox，不随中间位图缩放；只受轨道视口裁切。

UI 和 Agent 都通过 `session.updateMark` 修改对象，保留 ID 与帧锚点。标记外观只通过 ID 推导，不写入额外状态。`ui/annotation-thumbnails.ts` 是页面内存缓存，预览不触发额外定位或解码。

导出格式为 `voidplayer-web-review`，version 1，包含媒体信息、帧锚点、轨道对齐和标注。ID 不是文件内容哈希；替换片源保留原标注的来源关系。格式不保证兼容桌面播放器的导入器。

## 按需分析面板

`src/ui/analysis/panel.ts` 负责装配工具条、会话订阅和视图更新。独立模块分别拥有偏好迁移（`src/ui/analysis/preferences.ts`）、查询与缓存生命周期（`queries.ts`）、纯图表模型（`model.ts`）、悬停/冻结检查状态（`inspection-state.ts`）、指针与键盘生命周期（`gestures.ts`）、帧号查询和编辑（`status.ts`）、悬浮卡片 DOM（`card.ts`）以及图表覆盖层绘制（`chart-overlay.ts`）。源画面宏块/QP 覆盖层独立放在 `picture-overlay/`。面板按首次打开加载；输入、帧号编辑和样本定位仍共用 session facade，不形成第二套会话行为。

原生分析 Worker 在有界计算批次之间处理取消消息；同步包查询与协作式查询共用桶、滑窗与覆盖计算口径。取消只丢弃该请求的半成品，元数据包表和此前完整索引仍可供下一次查询使用。

## Agent 与服务

HTTP Agent 从 `/llms.txt`、`/agent.md` 和 `/api/agent` 逐层发现任务与运行时能力，入口文档内嵌于服务端，不依赖 `dist/`。`shared/service/agent.ts` 提供健康接口与发现接口共用的能力定义；尚未实现的指标/计算节点不会被声明为可用；可选 stdio MCP 桥只在其自托管页面宿主上启用，普通 HTTP 服务不因代码存在而声明连接就绪。详见 [HTTP Agent 与操作同步](agent-http.md)。

逐任务/操作 JSON 从 `/api/agent/tasks` 开始；`shared/service/agent-operations.ts` 与嵌入式操作 Markdown 共用描述和真实领域常量，真实 validator/router 继续负责准入。普通 HTTP 示例默认只读，对准备、规划、计算和候选分别显式授权；源/时钟/身份/幂等恢复边界见 [冷启动评分](agent-quality-workflow.md)，没有新的服务调度器或浏览器依赖。

持久标注的校验、不可变锚点、版本冲突和作者/回复规则在 `shared/review/annotation-command.ts`。`server/annotations.ts` 在 SQLite 事务中写入对象、幂等回执和操作事件。GUI 通过游标读取变化；观看状态设置显示已观察片源版本的操作，但不自动载入、暂停或定位。事件历史有界，断线后可续读，过期或超前游标通过快照重建确认状态，保留本机草稿。当前事件流只覆盖标注，不代表未来评分任务的通用进度系统。

`src/agent.ts` 定义工具清单、参数校验和执行入口；`src/main.ts` 暴露 `window.voidPlayer`。工具包括会话与轨道操作、定位与步进、播放与基准、标注编辑与导出、媒体库及日志读取。以实际导出的工具 schema 为准，不在文档复制一份易过时的签名。工具入口用 `tool-input.ts` 校验这份 schema 声明的字段类型、枚举与边界；宿主未做预校验时也执行，状态和领域约束仍由同一 session facade 负责。`query_analysis` 的滑窗支持任意正整数微秒，与 UI/session 一致；面板下拉项只是常用预设，不是接口允许值全集。

支持 WebMCP 的浏览器会注册同一组工具；不支持时普通 UI 仍可用。浏览器文件必须由用户选择或提供已有 File 对象，不能通过页面任意读取本机路径。

`server/` 提供白名单媒体索引、Range、静态文件、健康检查、片源版本标注、无状态 URI 分享、操作事件和可选日志上传。默认绑定本机；配置、账号、可选本机定位能力和部署方式见 [部署说明](../deploy/README.md)。

日志报告沿用 `voidplayer-web-log` v1；用户填写的问题描述放在可选的 `report.description` 中，下载、复制和上传使用同一导出入口。空描述不生成该字段，描述上限为 5000 个字符。描述草稿按日志会话保留在当前页面内，不进入自动诊断事件或历史日志存储；只有用户点击上传才发送到服务器。

诊断通过 `log.ts` / `log-storage.ts` 本地保存，读取不会上传。上传只由用户操作触发。标注按片源版本自动同步到服务器 SQLite；观看状态只由 URI 表达，分享链接自包含且有 ABI，不写工作区或短链映射。本地文件重开依赖已授权句柄。用户名用于归属而非认证，服务面向可信内网，不提供安全多租户隔离。

## 输出帧、包时间线与元数据变更

- `frame-description.ts` 定义像素/显示几何、裁剪、长度、格式和色彩；
  `wasm-frame.ts` 核验 core 帧 ABI v2 的 160 字节描述，并只拷贝该输出帧的有效字节。
  WASM 源色彩、实际 YUV/RGBA 资源与呈现转换分开；HDR 预览和输出遵循 [色彩链路契约](color-pipeline.md)。
- `packet-timeline.ts` 是 MP4/FLV 的配置和显示游标。压缩包表用于找随机访问
  起点，实际 receive 输出决定显示 PTS；顺序读取到 drain 结束，不按包数量
  截断显示帧。定位保留一帧前瞻并返回目标时刻之前最近的实际帧。
- 多 stsd MP4 沿用保守的软件解码策略，由 JS 包表驱动 packet-fed WASM，完整保留配置切换；原生多配置的元数据与像素尚未完成验证。见 [回归证据](evidence/demux-removal/multi-stsd-regression.md)。
- MP4 的 stsd/stsc/ctts/样本偏移映射在 `mp4-config.ts` 中验证；公共解封装
  接口继续负责读取包和应用 edit list。分片 MP4 的 DTS/配置映射、容器独有
  裁剪等不满足包路径验证要求时明确拒绝，不重新打开 FFmpeg 容器解封装。
- AVC 原生能力判断包括 SPS 的隔行和重排约束，不能只依赖 isConfigSupported。
  带内参数集切换先完成旧配置输出，防止预读配置改变旧画面。普通兼容流仍优先
  WebCodecs；无重排约束/隔行使用保守的软件路径。
- `media-state.ts` 是元数据修改入口，递增 metadataRevision 并产生变更快照。
  后台索引只修改索引/时长；当前帧描述仅由 session 成功展示后记录。UI 使用
  版本刷新，Agent 仍读取同一个 session；日志在同一变更入口记录有界字段差异。
  Worker 失败附带请求 ID 和最近 16 次操作（不含压缩包或像素内容）。

载入状态仅由原有徽章和详情表现，包括后台索引进度圈。viewport 不显示加载占位，不因待载入片源提前展开空轨道或修改当前文件名；首帧交给 presenter 并提交真实轨道后才直接更新画面与布局。添加片源只使用空轨道，已占用轨道在打开源前和首帧提交前均拒绝覆盖；普通添加入口不提供替换弹窗或回退到当前轨道。轨道标题拖动只改变显示顺序。新增期间保留已有画面和布局。渐进工作区恢复只展示已就绪轨道；已有会话的工作区替换仍整体提交。

最近打开首屏不等待本机工作区检查点；显式 URI 状态直接进入播放器并恢复片源。

Viewport fit uses the area unobscured by the actual header and transport bounds,
with a small edge clearance. This is a fitting/centering constraint, not a crop:
the presentation stage stays full size and zoomed/panned video can still appear
beneath translucent chrome. Grid bottom headings and the transport's intersection
with each cell are measured rather than assumed to occupy every track's bottom.
Uniform pixel density uses the most restrictive fitted track, so portrait and
landscape sources both fit. The resulting center displacement is shared by video,
annotation geometry, pixel grids and recovery calculations. Focus mode preserves
this fitted geometry while hiding chrome, avoiding a content jump on visibility
changes; actual overlay-size changes trigger fitting through ResizeObserver.

Focus mode keeps the offscreen recovery action available. It remains conditional
on the existing visibility threshold, recenters without changing magnification,
and does not exit focus mode.

## v0.3.0 资源与恢复边界

- HTTP 帧索引只准入一个任务（包括接收正文和发送 GET 响应），繁忙返回 503/Retry-After；没有大正文等待队列。`frame-index-worker.ts` 独占重工作：JSON 解析、校验、派生构造、序列化和索引 SQLite IO。最终提交前主线程重新 resolve 文件，Worker 在写事务内重查媒体版本/ready/root-active 和清理 epoch。GET 由 Worker 读取已序列化文档，传输 UTF-8 字节，主线程不构建包对象数组。其他小型管理/扫描 SQLite 操作仍在主线程；SQLite 写锁竞争仍是后续观测项。
- 无显式数据库路径的嵌入式/测试媒体库使用独立临时 SQLite 文件，使 Worker 与主线程共享同一数据库；close 先停止 Worker，再删除临时目录。正式便携数据目录保持不变。
- `SessionResources` 默认 256 MiB 协调应用拥有的帧、待解码预留、读回和派生任务。所有队列共享预算；每轨保留必需后继帧的前进能力，超额显式计入 `overBudgetBytes`。减少预取/取消派生任务优先，不改变位深、精度或评审逐帧语义。诊断不声称覆盖解码器内部、WASM 堆或 GPU 总显存。
- 本地 JPEG 缓存为独立数据库，32 MiB / 512 条 LRU，升级迁移旧记录并淘汰。Object URL 的闲置缓存为 8 MiB / 128 条；可见图片持有独立引用，离开视口或 DOM 后释放，旧 URL 替换后等最后引用释放再 revoke。本地键包含 stream + recipe。
- URI ABI 1 固定片源版本、比较条件、视口、分析面板和媒体库导航状态。分享用固定字典/元组及最短压缩编码；标注独立同步，未知 ABI/codec 或不可用片源明确失败。见 [URI 状态](uri-state.md)。
