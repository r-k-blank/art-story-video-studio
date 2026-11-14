$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$python311 = Join-Path $env:LOCALAPPDATA "Programs\Python\Python311\python.exe"
if (-not (Test-Path -LiteralPath $python311)) {
  throw "Python 3.11 is required. Install it with: winget install Python.Python.3.11"
}
$venvDir = Join-Path $projectRoot ".venv311"
if (-not (Test-Path -LiteralPath (Join-Path $venvDir "Scripts\python.exe"))) {
  & $python311 -m venv $venvDir
  if ($LASTEXITCODE -ne 0) { throw "Could not create the Python environment." }
}
$venvPython = Join-Path $venvDir "Scripts\python.exe"
& $venvPython -m pip install --upgrade pip
if ($LASTEXITCODE -ne 0) { throw "Could not update pip." }
& $venvPython -m pip install -r (Join-Path $projectRoot "engine\requirements.txt")
if ($LASTEXITCODE -ne 0) { throw "Could not install the local media engine dependencies." }
Write-Host "Local media engine is ready." -ForegroundColor Green
