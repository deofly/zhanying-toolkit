# @zhanying/browser-agent

供 Node.js / Electron 主进程使用的本机只读观察插件。支持 CommonJS、ESM 和 TypeScript。使用 Node.js 24 进行构建和测试。

## 接入

宿主负责登录与业务授权、项目归属校验、可信公钥和策略配置。只允许经鉴权的主进程调用 SDK。切勿把插件实例、原始页面、CDP 调试地址或浏览器目录暴露给渲染层和模型。

```ts
import { createBrowserAgent, type AgentOptions, type SignedSiteCollectorRecipe } from '@zhanying/browser-agent'

async function observe(options: AgentOptions, recipe: SignedSiteCollectorRecipe, sessionId: string, key: string) {
  const agent = createBrowserAgent(options)
  try {
    await agent.loadSignedRecipe(recipe)
    const openUrl = recipe.collectors[key]?.entryUrl
    if (!openUrl) throw new Error('采集入口未配置')
    const session = await agent.ensureSession(sessionId, { platform: recipe.platform, openUrl })
    if (session.authState !== 'logged_in') return session
    return await agent.collectOnce(sessionId, key)
  } finally {
    await agent.dispose()
  }
}
```

长驻宿主应保存插件实例，用户退出或切换授权时调用 `dispose()`。使用 `onEvent` 监听授权、验证码、配方拒载和筛选审计事件。登录失效或需要验证时停止自动采集，用户本人完成验证后调用 `getAuthState()`，确认已恢复后由宿主重新启用观察。单次操作接受 AbortSignal，持续观察通过 `WatcherHandle.stop()` 清理。

- `dataRoot` 必须是宿主独占的绝对路径。会话标识只接受字母、数字、下划线和连字符。不同权限范围使用不同的稳定、不含个人信息的标识。每个会话独占 `profiles/<sessionId>` 和随机回环 CDP 端口。先关闭浏览器再执行 `promoteSession` 的原子目录重命名，或由 `destroySession` 删除本地数据。独立的 `destroyProfile` 仅用于已关闭且具有匹配归属标记的目录。
- `publicKeys` 是由宿主构建或受信任配置固定的 Ed25519 PEM 公钥映射。禁止从下发的配方自行导入公钥。调用 `loadSignedRecipe` 对每份缓存和远端配方重新验签。校验失败会抛出 AgentError。运行期间拒绝降版与同版异文。新增域名时会关闭原窗口，宿主应重新调用 `ensureSession` 以安装新权限。
- `minIntervalMs` 必填，和签名的 `host.minIntervalMs` 同时提供时采用较长间隔。单会话队列串行执行，关闭、取消、权限变化后的迟到结果会被丢弃。
- `executablePath` 可由受信任的宿主显式指定。未指定时探测本机 Chrome/Edge，找不到时可通过 `resolveBundledBrowser` 返回由宿主校验的固定版本 Chrome for Testing。禁止使用真实用户的默认 Profile。打包 Electron 时保留依赖的 `dist/extension` 资源。
- MV3 扩展只向经过随机凭据和来源校验的本地通道发送页面变化信号。某些标准浏览器不允许自动加载本机扩展，`extensionConnected` 会显示实际状态。此时仍有 CDP 的隔离世界变化探测。需要完整双通道时选择支持扩展的 Chrome for Testing。

## 最小化与重启恢复（0.1.3 起）

同一 Profile 重启时会重新生成本次专用的扩展子目录，使用当前已授权的域名和本地通道。关闭浏览器时清理生成的扩展，保留该项目自己的浏览器数据。不要依赖固定的解压扩展 ID。

后台标签和最小化窗口的页面变化信号不依赖下一帧绘制。核对登录期间发生的多次变化会合并复查。命中验证页后自动暂停，切到需要本人处理的标签。浏览器进程被系统完全挂起时，仍需等待进程恢复。

## 保留前台页面（0.1.1 起）

使用 `browserAgentCapabilities.preserveCurrentPage` 确认 SDK 已支持此选项。主页面需要持续保留时，向其他采集任务显式传入 `collectOnce(sessionId, key, { preserveCurrentPage: true }, signal)`，持续任务在 `WatcherConfig` 中指定同名字段。带签名入口或时段 URL 的任务将使用同一 Profile 内的独立后台标签，沿用原来的单会话队列和域名、方法限制。后台标签按会话复用，创建失败时直接返回错误。没有固定目的地址的采集器仍读取受管主页面。未传该选项的调用保持原有行为。

任一受管标签出现验证或掉线都会暂停该会话观察并聚焦需要本人处理的标签。验证完成后核对 `getAuthState()`，仅在返回 `logged_in` 时重新开启观察。配方更新会回收旧后台标签，正在等待人工验证的标签保留并重新核验。授权域名变化时关闭整个旧浏览器，须重新建立会话。关闭、销毁、草稿转正均由宿主统一处理，请勿绕过队列创建第二份 Profile。

## 登录恢复与热更新（0.1.2 起）

- 宿主可提供 `resolveCachedBrowser(): Promise<string | undefined>`，仅读取并校验本机已有的托管浏览器。先查本机安装，再查缓存，只有显式建立会话时才可能调用 `resolveBundledBrowser` 下载。状态查询不触发安装。
- 已签名的业务 GET 路径在当前主文档收到 HTTP 401 时，暂停该会话观察。无关资源、子框架或未获准域名的响应不触发该判断。用户完成登录后核对页面和授权状态。同一端点重新成功或完整导航后会重新判定登录。未启用观察期间不读取响应正文。
- SDK 识别明确的扫码登录提示和登录失效文案。站点特有文案可在 `authDetection.loginTextRegex` 增加 RE2 表达式。请对登录页、帮助文本和已登录工作页分别验证。
- 允许域名集合不变时，切换已验签的新版配方会直接替换只读提取规则，保留请求拦截器并清除旧投影。更改域名集合需要重开会话。
- 页面结构检查汇总已获授权的主标签和后台标签字段名，不返回地址、请求头或值。授权开始前已完成的响应不会补读。若样本为空，先核对登录，再在受管页面手动刷新或运行已获准的同步操作。

## 签发和采集范围

服务端先调用 `validateRecipe(input)`，再对 `Buffer.from(canonicalRecipe(input), 'utf8')` 进行 Ed25519 签名。规范化仅去除对象顶层的 `signature`，递归按对象键排序并保持数组顺序。签名结构为 `{alg:'Ed25519', keyId, sig}`，其中 `sig` 为标准 Base64。类型定义由 `@zhanying/browser-agent/contracts` 导出。

- 只接受完整 HTTPS 域名，不接受 IP、通配符、用户信息和非标准端口。主动导航限定在签名的 `authDetection.startUrl`、`entryUrl` 或 `periodUrls`。观察期间仅放行白名单 GET，监听已批准站点的 XHR、Fetch 和 WSS JSON。手动登录时停止自动观察，解除请求拦截供用户完成登录。
- `observation.minSuccessRate` 由配方提供，取值范围为 0 至 1。对 `network_and_dom_and_video` 还须配置 `observation.vision` 的最小视频宽高、最大输出宽、JPEG 质量和 64 位汉明距离阈值。缺配置时拒绝加载。只有显式请求 `wantFrame` 才返回裁剪帧。无合格视频且未配置安全区域时返回诊断，绝不回退为整页截图。
- `networkMatchers` 支持 GET 和 WS，`urlPattern` 匹配不含查询参数的路径。JSONPath 子集支持对象成员和非负数组下标。缺失字段由已声明的选择器、正文和无障碍文本尝试补齐，未获取到则返回 null。首次加载后不主动刷新页面，只有签名 `refreshOnCollect: true` 才会重载指定入口。
- 日期优先采用签名的 `periodUrls`。无对应 URL 时，`readOnlyFilterNav` 只读取显式选择器、精确标签和 `aria-controls` 对应的已加载只读标签面板，记录审计并执行节流。依赖点击执行未知页面处理器的控件会被拒绝。页面和脚本均不能通过 SDK 模拟点击、提交表单或重放写请求。
- `readOnlySandboxScript` 在独立 QuickJS WebAssembly 环境执行，限制内存、栈和执行时间，最大 800ms。入口接收冻结的 `reader.fields`、`reader.querySelector` 和 `reader.querySelectorAll`，仅可查询签名 `selectors` 声明的文本副本。必须声明 `outputFields`。不提供浏览器对象、存储、网络、Node.js 或宿主函数。
- `frameChanged` 只表示图像差分，宿主还需结合新增弹幕和讲解商品变化判断是否调用模型。`offline` 只表示命中明确下播信号。视频暂停只能作为弱信号，由宿主负责宽限期、持久化和复盘。

## MCP

从 `@zhanying/browser-agent/mcp` 引入 `serveMcp(agent, { sessionId, authorize })` 可为已建立的会话提供标准输入输出 JSON-RPC 通道。宿主必须在授权函数中复核会话和工具权限，传输层在调用前和返回结果前分别核验。可用工具为 `browser_session_status`、`browser_collect_structured`、`browser_capture_video_roi`、`browser_accessibility_snapshot`、`browser_network_capture_sample`。调试工具仅输出角色层级和脱敏字段结构。从 0.1.2 起，两种采集工具都支持布尔参数 `preserveCurrentPage`。宿主可在 `serveMcp` 或 `createMcpHandler` 的作用域设置 `preserveCurrentPage: true`，防止工具参数关闭主页面保护。调用返回句柄的 `close()` 关闭通道。

## 验证与发包

在仓库根目录执行 `pnpm typecheck && pnpm build && pnpm test`。另运行 `pnpm --filter @zhanying/browser-agent smoke:chrome` 使用本机真实浏览器和本地协议样本，临时 Profile 在退出时清除。设定 `BROWSER_AGENT_REQUIRE_MV3=1` 会要求同一 Profile 三次冷启动都成功连接扩展。可通过环境变量 `BROWSER_AGENT_EXECUTABLE` 指定 Chrome for Testing 的可执行文件。该验收不涉及真实平台登录、授权、字段口径或稳定性。

打包使用 `pnpm --dir packages/browser-agent pack --pack-destination ../../release-assets`。发布流水线使用 `browser-agent-v<version>` 标签和 `zhanying-browser-agent-<version>.tgz` 资产名。
