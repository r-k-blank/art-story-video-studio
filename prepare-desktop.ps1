$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
  $nodeExe = Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages") -Filter node.exe -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match "OpenJS\.NodeJS\.LTS" } |
    Select-Object -First 1 -ExpandProperty FullName
} else {
  $nodeExe = $nodeCommand.Source
}
if (-not $nodeExe) { throw "Node.js LTS was not found." }

$nodeDir = Split-Path -Parent $nodeExe
$env:Path = "$nodeDir;$env:USERPROFILE\.cargo\bin;$env:Path"
$npmCmd = Join-Path $nodeDir "npm.cmd"
& $npmCmd run build:desktop-server
if ($LASTEXITCODE -ne 0) { throw "Desktop server build failed." }

$binaryDir = Join-Path $projectRoot "src-tauri\binaries"
$resourceEngineDir = Join-Path $projectRoot "src-tauri\resources\engine"
New-Item -ItemType Directory -Force -Path $binaryDir, $resourceEngineDir | Out-Null
Copy-Item -LiteralPath $nodeExe -Destination (Join-Path $binaryDir "node-x86_64-pc-windows-msvc.exe") -Force

$venvPython = Join-Path $projectRoot ".venv311\Scripts\python.exe"
if (-not (Test-Path -LiteralPath $venvPython)) {
  throw "Local media engine is missing. Run setup-engine.ps1 first."
}
$pyInstaller = Join-Path $projectRoot ".venv311\Scripts\pyinstaller.exe"
if (-not (Test-Path -LiteralPath $pyInstaller)) {
  & $venvPython -m pip install "pyinstaller>=6,<7"
  if ($LASTEXITCODE -ne 0) { throw "Could not install PyInstaller." }
}

$engineExe = Join-Path $projectRoot "engine-dist\art-engine.exe"
$newestEngineSource = Get-ChildItem -LiteralPath (Join-Path $projectRoot "engine") -Filter *.py -Recurse | Where-Object { $_.FullName -notmatch '\\tests\\' } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not (Test-Path -LiteralPath $engineExe) -or $newestEngineSource.LastWriteTime -gt (Get-Item $engineExe).LastWriteTime) {
  & $venvPython -m PyInstaller --noconfirm --clean --onefile --name art-engine --distpath (Join-Path $projectRoot "engine-dist") --workpath (Join-Path $projectRoot "engine-build") --specpath (Join-Path $projectRoot "engine-build") --paths (Join-Path $projectRoot "engine") --collect-all faster_whisper --collect-all ctranslate2 --collect-all tokenizers --collect-all av --collect-all onnxruntime --collect-data cv2 (Join-Path $projectRoot "engine\engine_entry.py")
  if ($LASTEXITCODE -ne 0) { throw "Local engine packaging failed." }
}
Copy-Item -LiteralPath $engineExe -Destination (Join-Path $resourceEngineDir "art-engine.exe") -Force
Write-Host "Desktop resources prepared." -ForegroundColor Green

$mediaDirectory = Join-Path $projectRoot "src-tauri\resources\media"
New-Item -ItemType Directory -Force -Path $mediaDirectory | Out-Null
foreach ($mediaTool in @("ffmpeg.exe", "ffprobe.exe")) {
  $mediaCommand = Get-Command $mediaTool -ErrorAction SilentlyContinue
  if (-not $mediaCommand) { throw "$mediaTool is required to build the self-contained desktop installer." }
  Copy-Item -LiteralPath $mediaCommand.Source -Destination (Join-Path $mediaDirectory $mediaTool) -Force
}
