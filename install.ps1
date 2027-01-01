# Windows PowerShell 5.1 or PowerShell 7
param(
    [ValidateSet('server', 'worker', 'install')]
    [string]$Mode = 'server',
    [string[]]$WorkerArgs = @(),
    [string]$InstallDir = $env:COORD_INSTALL_DIR
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:OS -ne 'Windows_NT' -or
    ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -and $env:PROCESSOR_ARCHITEW6432 -ne 'AMD64')) {
    throw 'This installer requires Windows x64.'
}
if (!$InstallDir) { $InstallDir = Join-Path $env:LOCALAPPDATA 'agent-coordination' }
$root = [IO.Directory]::CreateDirectory($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallDir)).FullName
$work = [IO.Directory]::CreateDirectory((Join-Path $root ('.install-' + [guid]::NewGuid()))).FullName
$repo = 'm00nchildin/agent-coordination-infra'

function Get-VerifiedArchive([string]$Url, [string]$File, [string]$Digest) {
    Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $File
    if ((Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -ne $Digest) {
        throw "SHA-256 mismatch for $File"
    }
}

function Publish-Directory([string]$Source, [string]$Destination) {
    try { [IO.Directory]::Move($Source, $Destination) }
    catch { if (![IO.Directory]::Exists($Destination)) { throw } }
}

try {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $runtime = Join-Path $root 'node22'
    $node = Join-Path $runtime 'node.exe'
    if (![IO.File]::Exists($node)) {
        $systemNode = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($systemNode -and (& $systemNode.Source -p "process.versions.node.split('.')[0] + '-' + process.arch") -eq '22-x64') {
            $node = $systemNode.Source
        } else {
            Write-Host 'Downloading private Node.js 22...'
            $dist = 'https://nodejs.org/dist/latest-v22.x'
            $manifest = Invoke-RestMethod -Uri "$dist/SHASUMS256.txt"
            if ($manifest -notmatch '(?m)^([a-f0-9]{64})\s+(node-v22\.\d+\.\d+-win-x64)\.zip\r?$') {
                throw 'Invalid Node.js manifest'
            }
            $hash = $Matches[1]
            $name = $Matches[2]
            $zip = Join-Path $work 'node.zip'
            Get-VerifiedArchive "$dist/$name.zip" $zip $hash
            $private = [IO.Directory]::CreateDirectory((Join-Path $work 'runtime')).FullName
            $archive = [IO.Compression.ZipFile]::OpenRead($zip)
            try {
                $entry = $archive.GetEntry("$name/node.exe")
                [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $private 'node.exe'))
            } finally { $archive.Dispose() }
            Publish-Directory $private $runtime
        }
    }

    $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/latest"
    $tag = $release.tag_name
    if ($tag -cnotmatch '^v\d+\.\d+\.\d+$') { throw 'Invalid release tag' }
    $name = 'agent-coordination-infra-' + $tag.Substring(1) + '-win32-x64-offline'
    $asset = $release.assets | Where-Object name -eq "$name.zip"
    if (!$asset -or $asset.digest -notmatch '^sha256:([a-f0-9]{64})$') {
        throw "Missing release or checksum: $name.zip"
    }
    $hash = $Matches[1]
    $target = Join-Path $root ("$tag-win32-x64-" + $hash.Substring(0, 12))
    if (![IO.Directory]::Exists($target)) {
        Write-Host "Installing $tag (win32-x64)..."
        $zip = Join-Path $work 'release.zip'
        Get-VerifiedArchive "https://github.com/$repo/releases/download/$tag/$name.zip" $zip $hash
        [IO.Compression.ZipFile]::ExtractToDirectory($zip, $work)
        $app = Join-Path $work $name
        Push-Location -LiteralPath $app
        try {
            & $node -e "require('typescript'); new (require('better-sqlite3'))(':memory:').close()"
            if ($LASTEXITCODE) { throw 'Native dependency check failed' }
            foreach ($entry in 'dist/src/index.js', 'dist/src/worker/daemon.js') {
                if (!(Test-Path -LiteralPath $entry -PathType Leaf)) { throw "Missing $entry" }
            }
        } finally { Pop-Location }
        Publish-Directory $app $target
    }
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force
}

Write-Host "Installed $tag in $target"
$server = Join-Path $target 'dist/src/index.js'
$worker = Join-Path $target 'dist/src/worker/daemon.js'
$database = Join-Path $root 'coordination.db'
if ($Mode -eq 'install') {
    Write-Host "Node: $node"
    Write-Host "Server: $server"
    Write-Host "Worker: $worker"
    return
}
if ($Mode -eq 'worker') {
    & $node $worker @WorkerArgs
} else {
    $previousDb = $env:COORD_DB_PATH
    try {
        if (!$previousDb) { $env:COORD_DB_PATH = $database }
        & $node $server
    } finally { $env:COORD_DB_PATH = $previousDb }
}
if ($LASTEXITCODE) { throw "Process exited with code $LASTEXITCODE" }
