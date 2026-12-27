# 可执行的模块边界

`npm run check:boundaries` 检查源码依赖、Worker/资产地址、模块归属和浏览器 harness 导入；`test/contract/module-boundaries.test.mjs` 用隔离最小项目验证正例与负例。

- `src`、`server`、`shared` 的宿主边界包括类型、re-export、import type、require 和字面量动态 import。浏览器禁止 Node 内建模块，包含 `node:` 与裸内建名/子路径。
- `media`、`analysis`、`presentation`、`thumbnails`、`review`、`storage`、`logging` 和 `services` 不导入 session、UI、管理面板或应用入口。session 同样不导入界面或应用入口。缩略图只接收预算申请与内存压力回调。media 和 analysis 不依赖具体 presenter。analysis 只能引用媒体合同的类型，两套核心的资产 URL 由 `src/services/core-url.ts` 生成。
- 所有静态可解析的运行时 import、re-export、require、字面量动态 import 组成有向图，循环报告完整路径。整条声明标为 `import type`、`export type`、类型查询和 Worker/资产 URL 不参与运行时循环检查。行内 `import { type T }` 和 `export { type T }` 在 Node 去除类型后仍会加载目标模块，因此参与检查。计算型加载沿原来的逐文件登记，不能通过动态拼接绕过宿主检查。

编译用 TypeScript 7，依赖图、本地化和构建模式转换使用锁定的 `typescript-ast` 解析 API。解析器报告语法错误时立即终止并标注文件、行列和错误码。升级语法须同时通过两侧检查。

环境分别编译：`check:shared` 使用 ES2023 与标准 Web API 类型，`types: []`；边界检查按实际解析到的全局声明收紧到 `sharedWebGlobals` 白名单。URL、字节编码、Abort、计时、fetch、压缩流、ReadableStream、crypto、Blob 和 structuredClone 等可移植 API 可用；`VideoDecoderConfig` 仅为描述数据的类型。DOM 页面、Worker 宿主、存储和 codec 构造器不可用，局部同名变量不误报。Node 的 process/Buffer 等由独立编译拒绝。TS 解封装用标准 ReadableStream 按需传递已校验的字节块，文件和网络 IO 仍由调用方的 reader 提供。共享层不使用 FileReaderSync 等宿主专有的读取器。

`check:environments` 分别使用 `tsconfig.browser.json`（DOM + vite/client，无 Node 类型）和 `tsconfig.server.json`（ES2023 + Node，无页面 DOM）。整个项目另保留编译以覆盖测试。`erasableSyntaxOnly` 拒绝 Node strip-only 不支持的参数属性等语法，避免“tsc 通过但 Node 无法加载”。

浏览器 Worker 只实现浏览器消息协议。真实 Node WASM 回归由 `test/helpers/browser-worker-host.ts` / `browser-worker-entry.mjs` 提供 Worker 及消息宿主，测试显式安装或注入；生产目录不加载 Node 测试适配。RPC 对注入的事件发射器只使用窄结构端口，不导入 Node 类型。

解码侧通过 `media/policy/frame-resources.ts` 读取当前消费者需求。页面装配把 GPU 资源需求查询传入该端口，低层诊断自行装配；解码模块不观察具体 presenter 的模块全局状态。需求在每次拉帧时读取，浏览器色彩模式仍保留 native resource，平面 copyTo 仍在已有取帧背压内。

`shared/color/yuv-planes.ts` 拥有布局、校验、采样和可见 chroma 边界。YUV 颜色转换、HDR 参考转换与帧描述单向依赖该模块；`yuv-color.ts` 保留原导出兼容，不再与 HDR 转换形成运行时环。

工作区恢复跨统一 run 队列、配置 lease、源与轨道提交/回滚；分析面板的 queries、inspection 和 settled demand owner 统一在 abort 时释放订阅与观察器。不按文件长度拆 facade 或搬走闭包函数。

发布入口为 `src/admin/main.ts`；移动模块时须同步更新直接/动态导入、浏览器测试 hook、Worker 入口和资产 URL。

## 媒体基础合同的归属

`src/media/contract.ts` 是浏览器 `DecodedFrame`、`MediaSource`、`MediaMeta` 和
`MediaInfoChange` 的稳定入口；它只含类型/接口和纯类型依赖，不创建状态或资源，
也不依赖打开、解码、状态更新或 presenter 实现。具体后端创建/关闭自己的资源，
消费者显式 `close()` 帧和 `dispose()` 源，presenter 决定上屏与按需 capture。
像素帧可提供 `retain()`，每个句柄独立关闭，所有读者共享不可修改的像素；解码适配器在最后一个句柄关闭后
才回收缓冲。presenter 仅持有句柄，不控制解码器或缓冲池；未知所有权的帧保留复制兼容路径。
`source.ts` 继续拥有打开和失败阶段路由，原类型名只保留兼容转发；生产类型消费者
全部直达合同。media/analysis 不得反向引用打开入口，包含纯类型、动态加载与 URL。

合同中的模块导入/重导出必须使用整条 `import type` / `export type`。Node 24 原生
TypeScript 加载会保留行内 `import { type T }` / `export { type T }` 的模块求值，
不能仅凭导出绑定都是类型就认定合同不会执行依赖。该约束直接检查声明的 `isTypeOnly`，
不修改通用依赖边和循环分类。回归以会抛错的目标模块验证两种整条声明不加载目标、
两种行内声明被门禁拒绝且在原生 Node 加载时确实执行目标。

共享源色彩为 `shared/color/color-info.ts`，帧时间与基础媒体描述为
`shared/media/types.ts`，请求/实际呈现事实为 `shared/presentation/presentation-info.ts`。
`shared/review/model.ts` 保留 Slot/Mark、评审校验与多轨步进，历史媒体类型名只做纯类型兼容转发。
shared media/color 禁止引用 review，浏览器 media 禁止经 review/model 取得基础事实。

文件整体进入 MEMFS 的 512 MiB 上限归 `src/media/policy/fallback-budget.ts`，
只允许媒体实现引用；评审模型不再执行或转发解码预算。数值、准入条件、失败阶段、
后端选择和资源关闭顺序保持原语义。`.d.mts` 与普通源码一并迁移并检查。
这些主要是编译期依赖与职责的调整，不据此宣称运行时性能提升。

历史媒体合同迁移的逐文件数据见[验收记录](evidence/media-contract-ownership.json)；该记录不替代当前提交的验证。

## 片源和播放的所有权

`ReviewSession` 接收命令并决定当前意图的有效期，负责提交位置、音频、画面和故障状态。`session/playback-coordinator.ts` 按片源持有播放队列，负责跨轨时钟、覆盖范围、压力观测和线程调节。暂停保留未消费的帧，定位和移除片源会取消读取。监听器在开始播放通知中同步暂停时，过期命令不得启动队列。创建读取器同步失败与异步取帧失败走同一条逐轨隔离路径。

`media/source-view.ts` 的包装层明确转发事件、索引、音频与可选能力，解码器的公开方法保持原样。参考校验、首帧交接和会话记账各自管理未交付的帧。直接读帧在交付前记账，顺序读取由 `FrameQueue` 接收并记账。批量校验中途失败要释放整批帧，每个句柄只关闭一次。切换解码路径时外层读取器身份稳定，索引和诊断维持同一片源。

## Sites 构建隔离

`src/services/build-profile.ts` 的 localOnly 是构建期选择。开发服务器按 Vite 模式读取，Node 测试默认走完整版。
生产构建用 `scripts/testing/build-profile.mjs` 在解析动态导入前内联同一绑定，避免后续压缩阶段才移除条件分支，留下服务端专用的懒加载文件。
播放器和各 Worker 在生成 bundle 时检查实际有输出的模块。身份、媒体库、标注 HTTP 客户端、管理页、连接引导和页面桥等模块进入 Sites 时构建失败。
本地文件菜单与远程菜单分开装配。两种版本共享文件句柄、本机标注、UI 和解码流程。
静态浏览器回归仍独立检查启动、播放、离线重启以及工作区恢复全程不访问媒体 API。
