$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$logPath = Join-Path $projectRoot ".desktop-launch.log"
$appUrl = "http://127.0.0.1:3000"
$serverProcess = $null
$startedServer = $false

function Write-LaunchLog([string]$message) {
  $stamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
  Add-Content -LiteralPath $logPath -Value "[$stamp] $message" -Encoding UTF8
}

try {
  Set-Location -LiteralPath $projectRoot
  Set-Content -LiteralPath $logPath -Value "Art Story Video Studio desktop launcher" -Encoding UTF8

  $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($nodeCommand) {
    $nodeExe = $nodeCommand.Source
  } else {
    $nodeExe = Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages") -Filter node.exe -Recurse -ErrorAction SilentlyContinue |
      Where-Object { $_.FullName -match "OpenJS\.NodeJS\.LTS" } |
      Select-Object -First 1 -ExpandProperty FullName
  }

  if (-not $nodeExe -or -not (Test-Path -LiteralPath $nodeExe)) {
    throw "Node.js LTS is missing. Install it with: winget install OpenJS.NodeJS.LTS"
  }

  $nodeDir = Split-Path -Parent $nodeExe
  $env:Path = "$nodeDir;$env:Path"
  $npmCmd = Join-Path $nodeDir "npm.cmd"
  if (-not (Test-Path -LiteralPath $npmCmd)) {
    throw "npm.cmd was not found next to Node.js."
  }

  if (-not (Test-Path -LiteralPath (Join-Path $projectRoot "node_modules"))) {
    Write-LaunchLog "Installing application dependencies..."
    $ErrorActionPreference = "Continue"
    & $npmCmd install --no-audit --no-fund
    $npmExitCode = $LASTEXITCODE
    $ErrorActionPreference = "Stop"
    if ($npmExitCode -ne 0) { throw "Dependency installation failed. See $logPath" }
  }

  Write-LaunchLog "Building application..."
  $ErrorActionPreference = "Continue"
  & $npmCmd run build
  $buildExitCode = $LASTEXITCODE
  $ErrorActionPreference = "Stop"
  if ($buildExitCode -ne 0) { throw "Application build failed. See $logPath" }

  $healthy = $false
  try {
    $identity = Invoke-RestMethod -Uri "$appUrl/desktop-ready" -TimeoutSec 2
    if ($identity -ne "art-story-video-studio:development") { throw "A different service is using port 3000." }
    $healthy = $true
    Write-LaunchLog "Reusing the server already running on port 3000."
  } catch {
    $serverProcess = Start-Process -FilePath $nodeExe -ArgumentList @("dist/server.js") -WorkingDirectory $projectRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $projectRoot ".desktop-server.out.log") -RedirectStandardError (Join-Path $projectRoot ".desktop-server.err.log")
    $startedServer = $true
    Write-LaunchLog "Started server process $($serverProcess.Id)."

    for ($attempt = 0; $attempt -lt 40; $attempt++) {
      Start-Sleep -Milliseconds 250
      try {
        $identity = Invoke-RestMethod -Uri "$appUrl/desktop-ready" -TimeoutSec 2
    if ($identity -ne "art-story-video-studio:development") { throw "A different service is using port 3000." }
        $healthy = $true
        break
      } catch {
        if ($serverProcess.HasExited) { break }
      }
    }
  }

  if (-not $healthy) {
    throw "The local server did not start. See .desktop-server.err.log"
  }

  $edgeCandidates = @(
    "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    "C:\Program Files\Microsoft\Edge\Application\msedge.exe"
  )
  $edgeExe = $edgeCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  if (-not $edgeExe) { throw "Microsoft Edge was not found." }

  $profileDir = Join-Path $projectRoot ".desktop-profile"
  Write-LaunchLog "Opening desktop window."
  $edgeProcess = Start-Process -FilePath $edgeExe -ArgumentList @("--app=$appUrl", "--start-maximized", "--user-data-dir=$profileDir", "--no-first-run") -PassThru
  $edgeProcess.WaitForExit()
} catch {
  Write-LaunchLog "ERROR: $($_.Exception.Message)"
  Add-Type -AssemblyName PresentationFramework
  [System.Windows.MessageBox]::Show($_.Exception.Message, "Art Story Video Studio", "OK", "Error") | Out-Null
} finally {
  if ($startedServer -and $serverProcess -and -not $serverProcess.HasExited) {
    Stop-Process -Id $serverProcess.Id -Force -ErrorAction SilentlyContinue
    Write-LaunchLog "Stopped local server."
  }
}
