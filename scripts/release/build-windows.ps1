# Runs in the Windows build VM (Windows 11 ARM64; scripts/release/release.sh starts it): builds,
# tests and packs win-x64 with an x64 Node (emulated) and Rust cross-compiling to x86_64.
# Sources come from the Mac's Downloads folder (Z:\Downloads in the VM), the packages go back there.
# Everything it builds or caches stays under C:\Build\LocalChat.
param(
  [Parameter(Mandatory)][string]$Source,   # e.g. Z:\Downloads\LocalChat-release\src
  [Parameter(Mandatory)][string]$Out,      # e.g. Z:\Downloads\LocalChat-release\win-x64
  [Parameter(Mandatory)][string]$Node,     # x64 Node, release.sh's NODE_VERSION: C:\Tools\node-v<version>-win-x64
  [Parameter(Mandatory)][string]$Vpk,      # release.sh's VPK_VERSION
  [string]$Rust = 'C:\Rust'               # rustup's machine-wide install (rustup\ and cargo\bin\)
)
$ErrorActionPreference = 'Stop'
$root = 'C:\Build\LocalChat'
$src = Join-Path $root 'src'

function Invoke-Checked([string]$cmd) {
  & cmd.exe /c $cmd
  if ($LASTEXITCODE -ne 0) { throw "failed ($LASTEXITCODE): $cmd" }
}

# Mirror the sources (build output and node_modules stay out of the mirror, so they survive it).
robocopy $Source $src /MIR /XD node_modules dist dist-app /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed ($LASTEXITCODE)" }

if (-not (Test-Path "$Node\node.exe")) { throw "Node not found at $Node" }
$env:PATH = "$Node;$Rust\cargo\bin;$root\bin;$root\tools;$env:PATH"
$env:RUSTUP_HOME = "$Rust\rustup"
$env:CARGO_HOME = "$root\cargo"
$env:CARGO_TARGET_DIR = "$root\target"
$env:CARGO_BUILD_TARGET = 'x86_64-pc-windows-msvc'
$env:npm_config_store_dir = "$root\pnpm-store"
$env:COREPACK_HOME = "$root\corepack"
$env:COREPACK_ENABLE_DOWNLOAD_PROMPT = '0'
$env:NUGET_PACKAGES = "$root\nuget"
$env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'

New-Item -ItemType Directory -Force "$root\bin", "$root\tools" | Out-Null
Invoke-Checked "corepack enable --install-directory `"$root\bin`" pnpm"
# update installs it when missing and moves it to $Vpk when the pin changed.
Invoke-Checked "dotnet tool update --tool-path `"$root\tools`" vpk --version $Vpk"

Set-Location $src
Invoke-Checked 'node -p "process.arch"'
Invoke-Checked 'pnpm install --frozen-lockfile'
Invoke-Checked 'cargo test --locked --manifest-path desktop\Cargo.toml'
Invoke-Checked 'node scripts\package-app.mjs --channel win-x64 --stage-only'
Invoke-Checked 'node scripts\smoke-sea.mjs dist-app\sea\localchat-server.exe dist\web'
Invoke-Checked 'node scripts\package-app.mjs --channel win-x64 --pack-only'

robocopy dist-app\releases\win-x64 $Out /MIR /XF 'assets.*.json' /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed ($LASTEXITCODE)" }
