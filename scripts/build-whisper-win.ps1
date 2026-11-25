#Requires -Version 5.1
<#
.SYNOPSIS
  在 Windows x64 上编译 whisper.cpp 命令行工具（whisper-cli.exe），并打包必需的 DLL 与 UTF-8 清单。

.DESCRIPTION
  - 默认自动检测 VULKAN_SDK：存在时开启 Vulkan 通用 GPU 加速（兼容 NVIDIA / AMD / Intel 显卡），
    同时启用 GGML_BACKEND_DL + GGML_CPU_ALL_VARIANTS，在无 Vulkan 驱动的老机器上自动无感回退至最佳 CPU 指令集；
  - 嵌入 build/utf8.manifest（ActiveCodePage=UTF-8），解决 Windows 中文用户名路径与中文 --prompt 乱码问题；
  - 自动复制同目录 ggml*.dll / whisper.dll 及 MSVC 运行时 DLL，确保纯净 Windows 电脑开箱即用。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/build-whisper-win.ps1
  powershell -ExecutionPolicy Bypass -File scripts/build-whisper-win.ps1 -Force -CpuOnly
#>

param(
  [switch]$Force,
  [switch]$CpuOnly,
  [string]$Version = 'v1.7.6'
)

$ErrorActionPreference = 'Stop'

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Src = Join-Path $Root 'build\whisper.cpp-src-win'
$BuildDir = Join-Path $Src 'build-win-x64'
$OutDir = Join-Path $Root 'resources\whisper'
$ManifestPath = Join-Path $Root 'build\utf8.manifest'
$TargetExe = Join-Path $OutDir 'whisper-cli.exe'

if ((Test-Path $TargetExe) -and (-not $Force)) {
  Write-Host "whisper-cli.exe 已存在：$TargetExe（加 -Force 可重新编译）"
  exit 0
}

function Require-Command([string]$Name, [string]$Hint) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "未找到必需工具 '$Name'。$Hint"
  }
}

Require-Command 'git' '请先安装 Git for Windows：winget install Git.Git'
Require-Command 'cmake' '请先安装 CMake：winget install Kitware.CMake'

New-Item -ItemType Directory -Force -Path (Join-Path $Root 'build') | Out-Null
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

if (-not (Test-Path (Join-Path $Src 'CMakeLists.txt'))) {
  Write-Host "克隆 whisper.cpp $Version ..."
  & git clone --depth 1 --branch $Version https://github.com/ggml-org/whisper.cpp.git $Src
  if ($LASTEXITCODE -ne 0) { throw 'git clone whisper.cpp 失败' }
}

if (Test-Path $BuildDir) {
  Remove-Item -Recurse -Force $BuildDir
}

$UseVulkan = $false
$VulkanInclude = $null
$VulkanLib = $null
$VulkanGlslc = $null
if (-not $CpuOnly) {
  if ($env:VULKAN_SDK -and (Test-Path $env:VULKAN_SDK)) {
    $VkRoot = (Resolve-Path $env:VULKAN_SDK).Path
    $VulkanInclude = Join-Path $VkRoot 'Include'
    $VulkanLib = Join-Path $VkRoot 'Lib\vulkan-1.lib'
    $VulkanGlslc = Join-Path $VkRoot 'Bin\glslc.exe'
    $HasHeader = Test-Path (Join-Path $VulkanInclude 'vulkan\vulkan.h')
    $HasLib = Test-Path $VulkanLib
    $HasGlslc = Test-Path $VulkanGlslc
    if (-not $HasGlslc) {
      $GlslcCmd = Get-Command 'glslc' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1
      if ($GlslcCmd) {
        $VulkanGlslc = $GlslcCmd
        $HasGlslc = $true
      }
    }
    if ($HasHeader -and $HasLib -and $HasGlslc) {
      $UseVulkan = $true
    } else {
      Write-Warning "检测到 VULKAN_SDK=$VkRoot 但组件不完整（header=$HasHeader, lib=$HasLib, glslc=$HasGlslc），将自动回退编译纯 CPU（多指令集动态分发）版。"
    }
  } else {
    Write-Warning '未检测到环境变量 VULKAN_SDK，将自动回退编译纯 CPU（多指令集动态分发）版。如需 GPU 加速，请先安装 LunarG Vulkan SDK。'
  }
}

$CmakeArgs = @(
  '-S', $Src,
  '-B', $BuildDir,
  '-A', 'x64',
  '-DGGML_NATIVE=OFF',
  '-DGGML_BACKEND_DL=ON',
  '-DGGML_CPU_ALL_VARIANTS=ON',
  '-DBUILD_SHARED_LIBS=ON',
  '-DWHISPER_BUILD_TESTS=OFF',
  '-DWHISPER_BUILD_EXAMPLES=ON',
  '-DCMAKE_C_FLAGS=/utf-8',
  '-DCMAKE_CXX_FLAGS=/utf-8'
)

if ($UseVulkan) {
  Write-Host "配置 CMake：Vulkan 通用 GPU（$env:VULKAN_SDK）+ CPU 多指令集动态后端..."
  $CmakeArgs += @(
    '-DGGML_VULKAN=ON',
    "-DVulkan_INCLUDE_DIR=$VulkanInclude",
    "-DVulkan_LIBRARY=$VulkanLib",
    "-DVulkan_GLSLC_EXECUTABLE=$VulkanGlslc"
  )
} else {
  Write-Host '配置 CMake：纯 CPU 多指令集动态后端...'
  $CmakeArgs += '-DGGML_VULKAN=OFF'
}

& cmake @CmakeArgs
if ($LASTEXITCODE -ne 0) { throw 'CMake 配置失败，请确认已安装 Visual Studio（含“使用 C++ 的桌面开发”工作负载）' }

Write-Host '开始编译 whisper-cli（Release x64）...'
& cmake --build $BuildDir --config Release --target whisper-cli --parallel
if ($LASTEXITCODE -ne 0) { throw 'whisper-cli 编译失败' }

$BinRelease = Join-Path $BuildDir 'bin\Release'
if (-not (Test-Path (Join-Path $BinRelease 'whisper-cli.exe'))) {
  $FoundExe = Get-ChildItem -Path $BuildDir -Filter 'whisper-cli.exe' -Recurse | Select-Object -First 1
  if (-not $FoundExe) { throw '未在编译目录中找到 whisper-cli.exe' }
  $BinRelease = $FoundExe.DirectoryName
}

# 清理旧的 Windows 产物（保留可能并存的 macOS 无后缀二进制）
Get-ChildItem -Path $OutDir -Include '*.exe', '*.dll' -File -ErrorAction SilentlyContinue | Remove-Item -Force

Copy-Item -Path (Join-Path $BinRelease 'whisper-cli.exe') -Destination $TargetExe -Force
Get-ChildItem -Path $BinRelease -Filter '*.dll' -File | ForEach-Object {
  Copy-Item -Path $_.FullName -Destination (Join-Path $OutDir $_.Name) -Force
}

# 同时搜索 build 目录中其他子目录可能输出的 ggml-*.dll / whisper.dll
Get-ChildItem -Path $BuildDir -Filter '*.dll' -Recurse -File | Where-Object {
  $_.FullName -match '\\Release\\'
} | ForEach-Object {
  $Dest = Join-Path $OutDir $_.Name
  if (-not (Test-Path $Dest)) {
    Copy-Item -Path $_.FullName -Destination $Dest -Force
  }
}

# 嵌入 UTF-8 ActiveCodePage 清单，解决中文路径与中文 --prompt 乱码
if (Test-Path $ManifestPath) {
  $MtExe = (Get-Command 'mt.exe' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1)
  if (-not $MtExe) {
    $MtCandidate = Get-ChildItem -Path 'C:\Program Files (x86)\Windows Kits\10\bin\*\x64\mt.exe' -ErrorAction SilentlyContinue |
      Sort-Object FullName -Descending | Select-Object -First 1
    if ($MtCandidate) { $MtExe = $MtCandidate.FullName }
  }
  if ($MtExe) {
    Write-Host "嵌入 UTF-8 清单：$ManifestPath"
    & $MtExe -nologo -manifest $ManifestPath "-outputresource:$TargetExe;1"
    if ($LASTEXITCODE -ne 0) { throw 'mt.exe 嵌入 UTF-8 清单失败' }
  } else {
    Write-Warning '未找到 Windows SDK mt.exe，跳过 UTF-8 清单嵌入（请确认安装 Windows 10/11 SDK 以避免中文路径乱码）。'
  }
}

# 收集 MSVC 运行库 DLL，避免纯净 Windows 电脑提示缺少 VCRUNTIME140.dll
$CrtDllNames = @('vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll')
$CrtDir = $null
$VsWhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (Test-Path $VsWhere) {
  $VsPath = (& $VsWhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath | Select-Object -First 1)
  if ($VsPath) {
    $CrtCandidate = Get-ChildItem -Path (Join-Path $VsPath 'VC\Redist\MSVC\*\x64\Microsoft.VC*.CRT') -Directory -ErrorAction SilentlyContinue |
      Sort-Object FullName -Descending | Select-Object -First 1
    if ($CrtCandidate) { $CrtDir = $CrtCandidate.FullName }
  }
}
if (-not $CrtDir) { $CrtDir = Join-Path $env:SystemRoot 'System32' }

foreach ($Dll in $CrtDllNames) {
  $SrcDll = Join-Path $CrtDir $Dll
  if (Test-Path $SrcDll) {
    Copy-Item -Path $SrcDll -Destination (Join-Path $OutDir $Dll) -Force
  }
}

# 快速自检：验证可执行文件与必需参数正常响应
Write-Host '执行 whisper-cli.exe 自检...'
$HelpOut = (& $TargetExe --help 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0 -or $HelpOut -notmatch '-ojf' -or $HelpOut -notmatch '-ng') {
  throw "whisper-cli.exe 自检异常（exit=$LASTEXITCODE）"
}

$PackedFiles = (Get-ChildItem -Path $OutDir -Include '*.exe', '*.dll' -File | Select-Object -ExpandProperty Name) -join ', '
Write-Host "[OK] 完成：$TargetExe"
Write-Host "[OK] 已就绪资源：$PackedFiles"
