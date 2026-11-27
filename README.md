# B站文稿助手

粘贴 B 站视频链接，一键把视频里说的话整理成文稿，导出 Word / Markdown / 纯文本 / 字幕文件。

- **有字幕的视频**：几秒内完成，直接用 B 站的字幕整理（不需要登录）。
- **没有字幕的视频**：在本机把语音识别成文字，不上传音频。
- **多 P 视频**：列出分 P 让你选。
- 导出的 Word 默认是 14 磅大字、1.5 倍行距，适合打印或发给长辈阅读。

## 安装与打开

### macOS（Apple 芯片，macOS 13+）

1. 打开 `视频文稿助手-<版本>-arm64.dmg`，把「视频文稿助手」拖进「应用程序」。
2. 第一次打开：在「应用程序」里**右键点击它 → 打开 → 再点“打开”**。
   应用没有经过苹果签名和公证，直接双击会被系统拦下，右键打开只需要做一次。
3. 如果右键打开仍被拦（较新的 macOS 对未公证应用更严格）：打开「系统设置 → 隐私与安全性」，
   在“安全性”下面会看到“已阻止使用…”，点旁边的**「仍要打开」**。

### Windows（Windows 10 / 11，64 位）

提供两种包体：
- **标准安装版**（`视频文稿助手 Setup <版本>.exe`）：中文安装向导，可自选安装目录并自动创建桌面快捷方式。
- **绿色便携版**（`视频文稿助手-<版本>-win.zip`）：解压到任意目录，双击 `视频文稿助手.exe` 即可运行。

> **首次运行提示（SmartScreen）**：未购买 Windows 代码签名证书前，双击安装程序或首次打开时系统可能弹出蓝色「Windows 已保护你的电脑」提示。点击**「更多信息」→「仍要运行」**即可放行（仅首次需要）。

Windows 版语音识别内置 **Vulkan 通用 GPU 加速 + 多指令集 CPU 动态后端**：支持 NVIDIA / AMD / Intel 显卡自动加速，并在老旧驱动或无独显环境下自动无感回退纯 CPU 运行。

### 应用内自动更新

- `v2.4.1+` 起默认通过公开分发源自动检查更新，**无需配置任何 Token**，支持断点续传下载、SHA-256 完整性校验以及 macOS / Windows 一键重启原地替换升级。
- 升级过程不会改动数据目录，已下载的语音模型、历史文稿、登录态与 API Key 均 100% 保留；菜单栏与「设置 → 语音与导出 → 版本与自动更新」中也可随时手动检查。

## 使用

1. 复制 B 站视频链接（完整链接、手机 App 的分享文本、`b23.tv` 短链都行，也可以直接输入 BV 号）。
2. 粘贴到输入框，按 **Enter** 或点「提取文稿」。
3. 整理好的文稿会显示在下方，**可以直接修改**。两种视图：
   - **通顺文稿**：合并成句子和段落，适合阅读。
   - **带时间戳**：每句前面标 `[分:秒]`，方便对照视频。
4. 点「Word 文档」「Markdown」「纯文本」或「字幕 SRT」导出，默认保存到「下载」文件夹。

几个细节：

- 「字号」同时改变这里的显示大小和导出 Word 的字号。
- 字幕是自动生成的，标点由工具按语音停顿推断，个别断句可能不合适，导出前可以改。
- 字幕明显不准时，勾选「忽略字幕，重新识别语音」，改由本机重新识别。
- 「复制全文」复制当前视图里的文字。

## 设置

点右上角「设置」：

- **没有字幕时，自动识别语音**：默认开启。关闭后，没有字幕的视频会直接提示，不做识别。
- **识别模型**：
  - **更准确版**（默认）：中文错字少，约 574 MB。首次使用会自动下载。
  - **快速版**：体积小、速度快，中文准确率一般，约 190 MB。

识别速度与视频长度和电脑性能有关，纯 CPU 运行。作为参考，5 分钟的视频大约 1 分钟。

## 登录（可选）

大部分视频**不需要登录**。遇到必须登录才能观看的视频时，点右上角「扫码登录」，用手机 B 站 App 扫一扫。

登录信息只保存在这台电脑上，只用于向 B 站接口表明身份。点「退出」即可清除。

## 数据保存在哪里

- **macOS**：`~/Library/Application Support/bili-transcript/`
- **Windows**：`%APPDATA%\bili-transcript\`（通常为 `C:\Users\<用户名>\AppData\Roaming\bili-transcript\`）

目录内容：
- `cookies.json`：B 站登录信息
- `settings.json`：应用与 AI 配置（API Key 通过系统 Keychain / Windows DPAPI 加密）
- `history.json`：最近提取的历史文稿与草稿
- `models/`：语音识别模型（每个几百 MB）
- `updates/`：应用内下载的更新包缓存（升级后启动会自动清理旧包）

删除这个目录等于恢复出厂状态。

## 已知限制

- 只支持普通视频（含多 P）、抖音、小红书及本地音视频文件；B 站番剧、课程、直播、收藏夹暂不支持。
- 请求过于频繁时平台可能临时拦截，等几分钟再试即可。工具内部已经限制了请求间隔，正常使用不会触发。
- 本地识别的质量取决于视频的录音清晰度，专业词汇、人名可通过「热词词表」或 AI 纠错提升准确率。
- 系统要求：macOS 13+（Apple 芯片）或 Windows 10 / 11（64 位）。

## 给开发者

### 项目结构

```
electron/
  main.js          Electron 主进程：窗口、IPC、任务调度
  preload.js       界面与主进程之间的桥接（只暴露列出的方法）
  lib/
    safeFetch.js   所有出站请求的唯一通道：地址校验、重定向逐跳复检、Cookie 隔离
    cookieJar.js   按域名隔离的 Cookie 罐
    client.js      B 站接口客户端：限速、错误翻译、预热
    auth.js        扫码登录
    video.js       链接解析、视频信息、字幕、音频流
    transcript.js  字幕 → 通顺文稿（标点规则用人工校对稿标定）
    asr.js         本地语音识别：模型下载、解码、调用 whisper.cpp
    exporter.js    md / txt / docx / srt
    extract.js     一次提取的完整流程
    updater.js     应用内更新检查、断点续传下载、SHA-256 校验与跨平台原地替换
renderer/          界面（原生 HTML/CSS/JS，无框架）
scripts/           命令行、构建脚本、调试工具
test/              自动化测试
```

### 常用命令

```bash
npm install                 # 安装依赖
npm start                   # 开发模式运行
npm test                    # 单元测试（不联网，macOS / Windows 通用）
npm run test:electron       # Electron 层冒烟测试：后台驱动真实界面走完提取、导出、设置、登录二维码（需要联网）
npm run build:icons         # 重新生成 build/icon.png / icon.ico / icon.icns
npm run build:whisper       # macOS 编译语音识别程序（需要 Xcode 命令行工具）
npm run pack                # macOS 打包出 .app（dist/mac-arm64/）
npm run dist                # macOS 打包出 .dmg
```

Windows 本地构建（需安装 Git、CMake、Visual Studio 2022 含 C++ 桌面开发组件；可选安装 LunarG Vulkan SDK 以启用 GPU 加速）：

```powershell
npm install                 # 自动拉取 Windows 版 Electron 与 ffmpeg.exe
npm run build:whisper:win   # 编译 whisper-cli.exe（Vulkan + CPU 动态后端 + UTF-8 清单）
npm run pack:win            # 打包出绿色免安装目录（dist/win-unpacked/）
npm run dist:win            # 打包出 NSIS 安装程序（.exe）与便携版（.zip）
```

如需强制编译纯 CPU 版（跳过 Vulkan）：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/build-whisper-win.ps1 -Force -CpuOnly
```

`npm start` 和 `npm run test:electron` 依赖开发依赖里的 Electron 运行时。如果 `npm install` 没有把它装上
（新版 npm 默认不执行依赖的安装脚本），执行一次 `npx install-electron` 即可。

命令行工具（和桌面应用共用同一套逻辑与数据目录）：

```bash
npm run cli -- extract <链接> [--page N] [--out 目录] [--force-whisper] [--no-whisper]
npm run cli -- doctor [链接]       # 环境自检：依赖、登录状态、该视频的字幕和音频情况
npm run cli -- models              # 查看模型下载状态
```

### 为什么不走需要签名的接口

B 站的新版接口（`x/player/wbi/*`）要求请求带 WBI 签名，而签名协议**强制使用 MD5**。
本机的 Mimosa 安全策略把 MD5 判定为弱加密算法，拦截了这部分代码，所以工具改用了
不需要签名的等效接口：`x/v2/dm/view` 取字幕、`x/player/playurl` 取音频。
实测这两个接口在未登录状态下也能返回自动生成的字幕和音频流。

如果以后需要启用 WBI 路径，在 `createClient({ signer })` 里传入签名函数即可，核心流程已经支持。

### 安全设计

- **出站请求只有一个通道**（`safeFetch`）：只允许 http/https、只允许白名单域名、拒绝本机/内网/保留地址、
  重定向逐跳复检、响应体有大小上限。
  地址校验做在 URL 的 host 上而不是 DNS 解析结果上——部分网络环境（代理的 fake-ip 模式）会把所有域名
  解析成保留网段，按解析结果判断会误伤全部正常请求。
- **Cookie 按域名隔离**：登录凭证只会发给 `*.bilibili.com`，不会带到 CDN 或模型下载站点；不接受给公共后缀种 Cookie。
- **界面与系统隔离**：渲染进程开启沙箱和上下文隔离，内容安全策略禁止内联脚本和任何网络请求；
  不允许打开新窗口，链接只放行 B 站自己的 https 页面。
- **模型完整性**：下载后核对文件大小和 SHA-256。

### 调试工具

```bash
npm run inspect -- <链接> [--save 样本.json]    # 打印字幕的原始时间轴
npm run analyze -- <字幕样本.json> <人工校对稿.md> --errors
                                                # 用校对稿评估自动标点的准确率
```
