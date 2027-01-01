param(
  [ValidateSet("server", "worker")]
  [string]$Mode = "server",
  [string]$RepoUrl = "https://github.com/m00nchildin/agent-coordination-infra.git",
  [string]$Branch = "main",
  [string]$InstallDir = "$env:USERPROFILE\.agent-coordination-infra",
  [string]$ControlPlane = "ws://127.0.0.1:4600/v1/nodes/connect",
  [string]$NodeId = "win-$env:COMPUTERNAME",
  [string]$Token = "",
  [int]$MaxSlots = 4,
  [string]$HostAddr = "127.0.0.1",
  [int]$Port = 4600
)

$ErrorActionPreference = "Stop"

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  throw "git is required. Please install Git for Windows first."
}
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "Node.js 22+ is required. Please install Node.js 22 LTS first."
}

$nodeMajor = [int](node -p "process.versions.node.split('.')[0]")
if ($nodeMajor -lt 22) {
  $nodeVer = node -v
  throw "Node.js 22+ is required (found $nodeVer)."
}

if (Test-Path (Join-Path $InstallDir ".git")) {
  Write-Host "[bootstrap] Updating existing repo in $InstallDir ..."
  git -C $InstallDir fetch origin $Branch
  git -C $InstallDir checkout $Branch
  git -C $InstallDir pull --ff-only origin $Branch
} else {
  Write-Host "[bootstrap] Cloning $RepoUrl into $InstallDir ..."
  $parent = Split-Path -Parent $InstallDir
  if ($parent -and -not (Test-Path $parent)) {
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
  }
  git clone --branch $Branch --depth 1 $RepoUrl $InstallDir
}

Set-Location $InstallDir

if (Test-Path "package-lock.json") {
  Write-Host "[bootstrap] Installing dependencies (npm ci) ..."
  npm ci --no-audit --no-fund
} else {
  Write-Host "[bootstrap] Installing dependencies (npm install) ..."
  npm install --no-audit --no-fund
}

Write-Host "[bootstrap] Building TypeScript bundle ..."
npm run build

if ($Mode -eq "worker") {
  Write-Host "[bootstrap] Starting Remote Worker Daemon ($NodeId -> $ControlPlane) ..."
  $workerArgs = @(
    "dist/src/worker/daemon.js",
    "--control-plane", $ControlPlane,
    "--node-id", $NodeId,
    "--max-slots", "$MaxSlots"
  )
  if ($Token) {
    $workerArgs += @("--token", $Token)
  }
  & node @workerArgs
} else {
  Write-Host "[bootstrap] Starting Control Plane Server on http://${HostAddr}:${Port} ..."
  $env:COORD_HOST = $HostAddr
  $env:COORD_PORT = "$Port"
  if ($Token) {
    $env:COORD_API_TOKEN = $Token
  }
  & node dist/src/index.js
}
