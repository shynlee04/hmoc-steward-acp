param(
  [string]$InstallDir = "",
  [string]$Project = "",
  [switch]$Configure,
  [switch]$Check,
  [switch]$Force,
  [string]$Repo = "",
  [string]$Branch = "",
  [switch]$Help
)

$ErrorActionPreference = "Stop"
$Pkg = "hmoc-steward-acp"
$IsScriptFile = -not [string]::IsNullOrWhiteSpace($PSCommandPath)

function Test-EnvFlag([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return $false }
  $v = $Value.Trim().ToLowerInvariant()
  return ($v -eq "1" -or $v -eq "true" -or $v -eq "yes")
}

function Test-TruthyCi([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return $false }
  $v = $Value.Trim().ToLowerInvariant()
  return ($v -ne "0" -and $v -ne "false")
}

function Stop-Install([string]$Message, [int]$ExitCode = 1) {
  [Console]::Error.WriteLine("[$Pkg] error: $Message")
  if ($IsScriptFile) {
    exit $ExitCode
  }
  throw "[$Pkg] $Message"
}

function Assert-NotOptionValue([string]$Name, [string]$Value) {
  if (-not [string]::IsNullOrWhiteSpace($Value) -and $Value.TrimStart().StartsWith("-")) {
    Stop-Install "$Name must not start with '-': $Value. opencode.json was not modified." 3
  }
}

if ($Help) {
  @"
Install and build hmoc-steward-acp from GitHub, then wire it into OpenCode V2.

Usage:
  irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex
  .\scripts\install.ps1 [-InstallDir <path>] [-Project <dir>] [-Configure] [-Check] [-Force] [-Repo <url>] [-Branch <name>]

Environment fallbacks for 'irm ... | iex':
  `$env:HMOC_INSTALL_DIR  Checkout directory (default: %LOCALAPPDATA%\hmoc-steward-acp)
  `$env:HMOC_PROJECT_DIR  Project directory to wire project-scoped opencode.json
  `$env:HMOC_CONFIGURE=1  Run interactive guided configuration after building
  `$env:HMOC_CHECK=1      Run read-only prerequisite/Harness check without editing opencode.json
  `$env:HMOC_FORCE=1      Forward --force when no active Harness CLI is detected
  `$env:HMOC_REPO         Git repository URL or local path
  `$env:HMOC_BRANCH       Git branch or ref (default: main)
"@ | Write-Output
  return
}

$ResolvedHome = if (-not [string]::IsNullOrWhiteSpace($HOME)) {
  $HOME
} elseif (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
  $env:USERPROFILE
} else {
  ""
}

function Expand-HomeToken([string]$Value, [string]$Label) {
  if ($Value -eq "~" -or $Value.StartsWith("~\") -or $Value.StartsWith("~/")) {
    if ([string]::IsNullOrWhiteSpace($ResolvedHome)) {
      Stop-Install "HOME or USERPROFILE must be set when $Label starts with '~'. opencode.json was not modified." 1
    }
    if ($Value -eq "~") {
      return $ResolvedHome
    }
    return Join-Path $ResolvedHome $Value.Substring(2)
  }
  return $Value
}

if ([string]::IsNullOrWhiteSpace($InstallDir)) {
  if (-not [string]::IsNullOrWhiteSpace($env:HMOC_INSTALL_DIR)) {
    $InstallDir = $env:HMOC_INSTALL_DIR
  } elseif (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    $InstallDir = Join-Path $env:LOCALAPPDATA "hmoc-steward-acp"
  } elseif (-not [string]::IsNullOrWhiteSpace($env:XDG_DATA_HOME)) {
    $InstallDir = Join-Path $env:XDG_DATA_HOME "hmoc-steward-acp"
  } elseif (-not [string]::IsNullOrWhiteSpace($ResolvedHome)) {
    $InstallDir = Join-Path (Join-Path (Join-Path $ResolvedHome ".local") "share") "hmoc-steward-acp"
  } else {
    Stop-Install "LOCALAPPDATA, XDG_DATA_HOME, HOME, or USERPROFILE must be set (or pass -InstallDir <path>). opencode.json was not modified." 1
  }
}

$ProjectDir = $Project
if ([string]::IsNullOrWhiteSpace($ProjectDir) -and -not [string]::IsNullOrWhiteSpace($env:HMOC_PROJECT_DIR)) {
  $ProjectDir = $env:HMOC_PROJECT_DIR
}

$RepoExplicit = $true
if ([string]::IsNullOrWhiteSpace($Repo)) {
  if (-not [string]::IsNullOrWhiteSpace($env:HMOC_REPO)) {
    $Repo = $env:HMOC_REPO
  } else {
    $Repo = "https://github.com/shynlee04/hmoc-steward-acp.git"
    $RepoExplicit = $false
  }
}

if ([string]::IsNullOrWhiteSpace($Branch)) {
  if (-not [string]::IsNullOrWhiteSpace($env:HMOC_BRANCH)) {
    $Branch = $env:HMOC_BRANCH
  } else {
    $Branch = "main"
  }
}

Assert-NotOptionValue "InstallDir" $InstallDir
Assert-NotOptionValue "Repo" $Repo
Assert-NotOptionValue "Branch" $Branch
Assert-NotOptionValue "Project" $ProjectDir

$InstallDir = Expand-HomeToken $InstallDir "InstallDir"
$BaseDir = (Get-Location).ProviderPath
$InstallDir = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($BaseDir, $InstallDir))
if (-not [string]::IsNullOrWhiteSpace($ProjectDir)) {
  $ProjectDir = Expand-HomeToken $ProjectDir "Project"
}

$UseConfigure = $Configure.IsPresent -or (Test-EnvFlag $env:HMOC_CONFIGURE)
$UseCheck = $Check.IsPresent -or (Test-EnvFlag $env:HMOC_CHECK)
$UseForce = $Force.IsPresent -or (Test-EnvFlag $env:HMOC_FORCE)

if ($UseConfigure -and $UseCheck) {
  Stop-Install "-Configure and -Check are mutually exclusive. opencode.json was not modified." 3
}

$MissingTools = @()
foreach ($Tool in @("git", "bun", "node")) {
  if (-not (Get-Command $Tool -ErrorAction SilentlyContinue)) {
    $MissingTools += $Tool
  }
}
if ($MissingTools.Count -gt 0) {
  $List = $MissingTools -join ", "
  Stop-Install "Missing required prerequisite(s): $List. Install git, bun (https://bun.sh), and Node.js >= 20 (https://nodejs.org), then re-run. opencode.json was not modified." 1
}

if (Test-Path -LiteralPath $InstallDir) {
  if (-not (Test-Path -LiteralPath $InstallDir -PathType Container)) {
    Stop-Install "Existing path is not a directory: $InstallDir. Refusing to overwrite user files. opencode.json was not modified." 1
  }
  $GitMarker = Join-Path $InstallDir ".git"
  if (-not (Test-Path -LiteralPath $GitMarker)) {
    Stop-Install "Existing directory is not a git repository: $InstallDir. Refusing to overwrite user files. Pick another path with -InstallDir. opencode.json was not modified." 1
  }
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & git -C $InstallDir rev-parse --is-inside-work-tree 2>&1 | Out-Null
    $RevParseExit = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
  }
  if ($RevParseExit -ne 0) {
    Stop-Install "Existing directory failed git repository check: $InstallDir. opencode.json was not modified." 1
  }
  $StatusLines = & git -C $InstallDir status --porcelain
  if ($LASTEXITCODE -ne 0 -or -not [string]::IsNullOrWhiteSpace(($StatusLines -join ""))) {
    Stop-Install "Existing checkout has a dirty working tree: $InstallDir. Clean or stash changes (or pass a fresh -InstallDir). opencode.json was not modified." 1
  }
  $FetchTarget = "origin"
  if ($RepoExplicit) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
      $OriginUrl = (& git -C $InstallDir remote get-url origin 2>$null) -join ""
      $OriginExit = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $prevEap
    }
    if ($OriginExit -ne 0 -or $OriginUrl.Trim() -ne $Repo) {
      $FetchTarget = $Repo
    }
  }
  Write-Host "[$Pkg] Updating existing checkout in $InstallDir..."
  & git -C $InstallDir fetch --depth 1 -- $FetchTarget $Branch
  if ($LASTEXITCODE -ne 0) {
    Stop-Install "git fetch failed for branch '$Branch' from '$FetchTarget'. Stopped without rewiring: opencode.json was not modified." 1
  }
  & git -C $InstallDir checkout -B $Branch FETCH_HEAD
  if ($LASTEXITCODE -ne 0) {
    Stop-Install "git checkout failed for branch '$Branch' in $InstallDir. Stopped without rewiring: opencode.json was not modified." 1
  }
} else {
  $ParentDir = Split-Path -Parent $InstallDir
  if (-not [string]::IsNullOrWhiteSpace($ParentDir) -and -not (Test-Path -LiteralPath $ParentDir)) {
    New-Item -ItemType Directory -Force -Path $ParentDir | Out-Null
  }
  Write-Host "[$Pkg] Cloning $Repo ($Branch) into $InstallDir..."
  & git clone --depth 1 --branch $Branch -- $Repo $InstallDir
  if ($LASTEXITCODE -ne 0) {
    Stop-Install "git clone failed for $Repo ($Branch). Stopped without rewiring: opencode.json was not modified." 1
  }
}

$InstallDir = (Resolve-Path -LiteralPath $InstallDir).Path

Write-Host "[$Pkg] Installing dependencies and building TUI bundle..."
Push-Location -LiteralPath $InstallDir
try {
  & bun install --frozen-lockfile
  if ($LASTEXITCODE -ne 0) {
    Stop-Install "bun install --frozen-lockfile failed in $InstallDir. Stopped without rewiring: opencode.json was not modified." 1
  }
  & bun scripts/build-npm.ts
  if ($LASTEXITCODE -ne 0) {
    Stop-Install "bun scripts/build-npm.ts failed in $InstallDir. Stopped without rewiring: opencode.json was not modified." 1
  }
} finally {
  Pop-Location
}

$TuiBundle = Join-Path (Join-Path $InstallDir "dist") "tui.js"
if (-not (Test-Path -LiteralPath $TuiBundle -PathType Leaf)) {
  Stop-Install "Build completed without producing $TuiBundle. Stopped without rewiring: opencode.json was not modified." 1
}

$InstallerBin = Join-Path (Join-Path $InstallDir "bin") "hmoc-steward-acp.mjs"
if (-not (Test-Path -LiteralPath $InstallerBin -PathType Leaf)) {
  Stop-Install "Installer entry missing at $InstallerBin. Stopped without rewiring: opencode.json was not modified." 1
}

if ($UseCheck) {
  $NodeArgs = @($InstallerBin, "--check")
  if (-not [string]::IsNullOrWhiteSpace($ProjectDir)) {
    $NodeArgs += @("--project", $ProjectDir)
  }
  if ($UseForce) {
    $NodeArgs += "--force"
  }
  & node @NodeArgs
  if ($LASTEXITCODE -ne 0) {
    if ($IsScriptFile) {
      exit $LASTEXITCODE
    }
    throw "[$Pkg] installer exited with code $LASTEXITCODE"
  }
  return
}

$NodeArgs = @($InstallerBin, "--spec", $InstallDir)
if (-not [string]::IsNullOrWhiteSpace($ProjectDir)) {
  $NodeArgs += @("--project", $ProjectDir)
}
if ($UseForce) {
  $NodeArgs += "--force"
}
if ($UseConfigure) {
  $NodeArgs += "--configure"
  if ((Test-TruthyCi $env:CI) -or [Console]::IsInputRedirected -or [Console]::IsOutputRedirected) {
    $Hint = "node `"$InstallerBin`" --spec `"$InstallDir`""
    if (-not [string]::IsNullOrWhiteSpace($ProjectDir)) {
      $Hint = "$Hint --project `"$ProjectDir`""
    }
    if ($UseForce) {
      $Hint = "$Hint --force"
    }
    $Hint = "$Hint --configure"
    Stop-Install "--configure requires an interactive terminal (non-TTY or CI detected). Run: $Hint" 3
  }
}

& node @NodeArgs
if ($LASTEXITCODE -ne 0) {
  if ($IsScriptFile) {
    exit $LASTEXITCODE
  }
  throw "[$Pkg] installer exited with code $LASTEXITCODE"
}
