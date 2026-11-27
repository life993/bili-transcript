# 项目开发与发布规则（bili-transcript / 视频文稿助手）

本文件为 `bili-transcript` 仓库的常驻项目规则，适用于本仓库内所有开发、测试、打包与发布协作。

## 1. 项目概览与架构边界

- **应用标识**：产品名「视频文稿助手」，`appId` 为 `com.azuo.bilitranscript`。版本升级时**禁止擅自变更 `appId` 或数据目录名**，确保用户已下载模型、历史文稿、多平台登录态与加密 API Key 无缝继承。
  - macOS 数据目录：`~/Library/Application Support/bili-transcript/`
  - Windows 数据目录：`%APPDATA%\bili-transcript\`
- **技术栈约束**：Electron 主进程（`electron/main.js` + `electron/lib/` + `electron/preload.js`）+ 零框架原生 HTML/CSS/JS（`renderer/`）+ 本地 `whisper.cpp` 与 `ffmpeg-static`。
  - **禁止**向 `renderer/` 引入前端打包工具或重型框架；保持原生零构建、轻量可维护。
  - 命令行工具（`scripts/cli.js`）与桌面端共用 `electron/lib/` 核心逻辑与同一数据目录。

## 2. Git 同步与双平台发布规范

### 2.1 双远程仓库与公开分发仓分工

| 仓库 / 远程名 | 平台与地址 | 定位与职责 |
| :--- | :--- | :--- |
| `origin` | Gitee（`git@gitee.com:zuo-pengcheng/bili-transcript.git`，私有） | **仅同步源码**，不上传安装包，不发布 Gitee Releases |
| `github` | GitHub（`git@github.com:life993/bili-transcript.git`，私有） | **同步源码 + 触发全自动云端构建**（不直接对外存放公开安装包） |
| 公开分发仓 | GitHub（`https://github.com/life993/bili-transcript-releases`，公开） | **仅存放正式 Release 安装包、`SHA256SUMS.txt` 与中文更新说明**，不含源码、无需本地配置 git remote |

### 2.2 日常同步与发版流程

- **日常源码同步**：验证通过并提交后，同步推送两个远程仓库的 `main` 分支：
  ```bash
  git push origin main && git push github main
  ```
- **新版本发布（全自动，无需手动操作公开仓）**：
  1. 同步更新 `package.json` 与 `package-lock.json` 的 `version`，通过测试并提交。
  2. 同步代码到双平台：`git push origin main && git push github main`。
  3. 创建带 `v` 前缀的注解标签，并**仅推送到 `github`（私有源码仓）**：
     ```bash
     git tag -a vX.Y.Z -m "Release vX.Y.Z"
     git push github vX.Y.Z
     ```
  4. `.github/workflows/release.yml` 已配置 `draft: false`、`macos-latest` 与 `humbletim/install-vulkan-sdk@v1.2`，推送 `v*` 标签后会自动完成双端测试、构建 macOS `.dmg` 与 Windows `.exe`/`.zip`、生成 `SHA256SUMS.txt`，并通过私有仓 Secret `RELEASE_REPO_TOKEN`（仅授权公开仓 `Contents: Read and write`）自动发布到公开分发仓 `life993/bili-transcript-releases`（客户端零配置免 Token 检查更新），**无需手动打包、网页上传或单独维护公开仓**。
  5. **CI 工作流防坑约束**：`publish-release` 任务中 `actions/checkout@v4` 必须排在 `Download all artifacts` 之前，防止 `checkout` 清空工作区导致产物目录与校验文件丢失。

### 2.3 禁止入库的文件

- 严禁将构建产物、安装包、二进制、模型与本地凭证提交到 Git（Gitee 与 GitHub 均有单文件 100 MB 硬限制）。
- `.gitignore` 必须保持忽略：`dist/`、`release/`、`node_modules/`、`build/whisper.cpp-src*`、`build/*.iconset/`、`resources/whisper/whisper-cli`、`resources/whisper/*.exe`、`resources/whisper/*.dll`、`*.bin`、`login-qr.png`。
- 静态构建资产 `build/icon.png`、`build/icon.ico`、`build/icon.icns`、`build/icon.svg`、`build/utf8.manifest` 需保留在仓库中供 CI 与打包脚本使用。

## 3. 安全与隐私红线

- **唯一出站通道**：所有网络请求必须走 `electron/lib/safeFetch.js`（白名单域名、拦截内网/本机/保留地址、重定向逐跳复检、跨源重定向自动剥离 `Authorization` / `Proxy-Authorization` 并保留 `Range`、限制响应体上限）。
  - 地址安全校验必须作用在 URL `host` 上，**禁止基于 DNS 解析结果拦截**（避免误杀代理 fake-ip 网络环境）。
  - 新增支持平台、短链/CDN 或更新分发域名（如 `xhslink.cn`、`xhscdn.net`、`objects.githubusercontent.com`、`release-assets.githubusercontent.com`）时，必须同步维护 `electron/lib/config.js` 白名单。
- **凭证隔离与加密**：登录态通过 `electron/lib/cookieJar.js` 按域名严格隔离，不得随 CDN 或模型下载请求泄露；AI / TTS API Key 及可选的自定义私有仓 GitHub Token 须经系统 Keychain / Windows DPAPI 加密保存；**严禁将任何 GitHub Token 或发布密钥硬编码或提交入库**。
- **禁止引入 MD5 依赖**：受安全策略限制，B 站接口继续使用免 WBI 签名路径（`x/v2/dm/view`、`x/player/playurl`），不得在主链路强制引入 MD5。
- **渲染进程零 `innerHTML` 与最小桥接面**：
  - 渲染进程保持沙箱（`sandbox`）、上下文隔离（`contextIsolation`）与严格 CSP（禁止内联脚本/内联事件处理器及渲染层直连外网）。
  - 所有动态视图（含 AI Markdown 排版预览）必须使用安全 DOM API（`createElement` / `textContent`），**严禁使用 `innerHTML`**。
  - `electron/preload.js` 遵循最小暴露原则；新增或变更 `window.bili` 接口时，必须同步更新 `test/electron/smoke.js` 中的接口白名单断言。

## 4. 跨平台工程规范（macOS arm64 + Windows x64）

- **文件落盘与文件名清洗**：
  - 所有配置文件、历史记录、Cookie 与下载产物的原子写入及重命名，必须统一调用 `electron/lib/fsUtil.js`（`atomicWriteFile` / `atomicWriteFileSync` / `renameWithRetry`），以兼容 Windows 杀毒软件导致的瞬态 `EPERM` / `EBUSY` / `EACCES`。
  - 导出文件名必须经过 `electron/lib/util.js` 的 `sanitizeFilename()` 清洗（移除非法字符、尾部句点/空格，并规避 `CON`/`PRN`/`AUX`/`NUL`/`COM1~9`/`LPT1~9` 保留名）。
- **外部子进程（Whisper / FFmpeg）**：
  - 可执行文件路径统一经由 `electron/lib/store.js`（`getExeExt()` / `getFfmpegPath()` / `getWhisperPath()`）解析，不得硬编码无后缀路径。
  - 所有子进程调用必须启用 `windowsHide: true`（杜绝 Windows 黑框闪烁），并兼容 `\r\n` 输出换行。
  - 调用 `whisper-cli` 时，模型/音频/输出路径统一 `path.resolve()`，且子进程 `cwd` 指向 `whisper-cli` 所在目录，保证 Windows 动态加载 `ggml-vulkan.dll` / `ggml-cpu-*.dll`。
  - 必须保留 GPU（Metal / Vulkan / CUDA）初始化或推理异常时自动回退纯 CPU（`-ng`）的容错逻辑。
  - Windows 原生构建 `whisper-cli.exe` 须通过 `scripts/build-whisper-win.ps1` 注入 `build/utf8.manifest`（确保中文路径与热词不乱码）。
- **打包隔离**：`package.json` 保持 `mac.extraResources` 与 `win.extraResources` 独立配置，防止跨平台混入冗余二进制；Windows 安装包须在 Windows 原生环境或 GitHub Actions 中构建，不可复用 macOS 的 `node_modules`。
- **窗口与快捷键平台适配**：
  - `preload.js` 同步暴露 `window.bili.platform`，首帧向 `body` 写入 `platform-<platform>` 类名，避免顶栏闪烁。
  - Windows 主窗口保持 `titleBarStyle: 'hidden'` + `titleBarOverlay`（随深浅主题切换实时同步按钮配色）+ `autoHideMenuBar: true`，右侧抽屉从 `top: 48px` 滑出避免被窗口控制按钮遮挡；非 macOS 通过 `localizeShortcuts()` 将 `⌘` / `⇧⌘` 转为 `Ctrl+` / `Ctrl+Shift+`。
- **应用内自动更新（`electron/lib/updater.js`）**：
  - 默认更新源固定为公开分发仓 `life993/bili-transcript-releases`；`store.loadSettings()` 须保持旧默认仓库 `life993/bili-transcript` 无感迁移，且检查/下载遇旧 Token `401`/`403`/`404` 自动回退匿名公开请求。
  - 保持零重型依赖的自研更新架构，**禁止引入 `electron-updater`**（无 Apple Developer ID 正式签名时 Squirrel.Mac 必然校验失败）。
  - 跨平台路径逻辑必须按目标平台显式使用 `path.posix`（`darwin`）与 `path.win32`（`win32`）；单元测试涉及平台资产匹配时必须显式传入 `platform` 与 `arch`。
  - 外部更新助手脚本所有路径一律通过环境变量传递（Windows `.ps1` 写入 UTF-8 BOM），保留 `SHA256SUMS.txt` 校验、原子备份失败回滚，以及开发态/只读卷/无写权限降级打开安装包逻辑。

## 5. AI 整理引擎与多平台提取约定

- **模型思考参数自适应与降级（`electron/lib/ai.js`）**：
  - 对强制思考系列（如 `GLM-5.3` / `GLM-5.4`）**严禁传递 `thinking: { type: 'disabled' }`**（会触发 HTTP 400），极速模式下使用 `reasoning_effort: 'low'`；对支持关闭思考的模型（GLM-4.5~5.2、Qwen 等）极速模式禁用思考。
  - 必须保留两层容错：遇扩展参数 HTTP 400 自动剥离参数无感重试一次；遇并发限流 HTTP 429 自动退避并降级串行重试。
  - `thinking_delta` / `reasoning_content` 思考流必须与正文流分离上报，**绝不混入正文或导出结果**。
  - 长文稿可分块模板保持细切块 + 云端受控并发有序流式拼接；本机 Ollama 端点强制保持 1 路串行。
- **多平台提取与历史持久化**：
  - `electron/lib/history.js` 在 `bvid`/`aid` 为空（抖音、小红书、本地音视频）时须按唯一标识/链接生成键，防止不同文稿互相覆盖，并保留历史 AI 整理结果自动缓存。
  - 结果页原声音频下载（`electron/lib/audioDownload.js`）优先选取高音质音轨并在 M4A 完整导出时优先无损重封装，任务结束于 `finally` 中彻底清理临时文件；对小红书纯图文笔记自动隐藏下载入口。

## 6. UI 视觉与交互规范（「纸与墨」双主题）

- **风格统一**：严格延续「纸与墨」浅色暖纸 / 深色暗墨双主题体系，尊重 `prefers-reduced-motion`，避免引入割裂的彩色伪 Tab 或多余实体按钮。
- **核心布局约束**：
  - 首页采用一体式聚合命令条（集成平台识别徽标、清空、无框「选项」浮层与主提交按钮）+ 等权 4 列来源能力卡（窄屏自动 2×2），两者左右边线保持对齐。
  - 工作台支持可拖拽左右分栏与专注阅读模式（`⇧⌘F` / `Ctrl+Shift+F`）；吸底导出栏保持单行不折行，右侧聚合原声音频下载浮层与内联进度胶囊。
  - 全局轻提示 `#toast` 使用原生 `popover="manual"` 顶层机制，确保在 `<dialog>` 模态弹窗打开时不被遮挡。
  - 流式文本渲染使用 `requestAnimationFrame` 合并刷新与智能贴底（用户上滑阅读时不抢滚动条）。

## 7. 变更验证与测试门禁

- **所有代码改动**：提交前必须执行并全量通过单元测试（无需联网，macOS / Windows 通用）：
  ```bash
  npm test
  ```
- **涉及主进程、预加载桥接、安全策略、IPC 或核心界面交互的变更**：需额外执行 Electron 真实运行时冒烟测试（需联网）：
  ```bash
  npm run test:electron
  ```
- **涉及打包配置、图标或静态资源的变更**：需确认 `test/sources.test.js` 通过且图标/清单资产完整。
- **验证纪律**：禁止跳过失败测试，禁止在未实际运行对应命令时宣称测试通过；重要 UI 变更建议在深浅双主题下核验对齐、遮挡与对比度。
