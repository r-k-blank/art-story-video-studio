$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
$executable = Join-Path $projectRoot "src-tauri\target\release\art-story-video-studio.exe"
if (-not (Test-Path -LiteralPath $executable)) { throw "Build the desktop application first." }
$testDirectory = Join-Path $projectRoot (".engine-test\native-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $testDirectory | Out-Null
$env:ART_VIDEO_DATA_DIR = $testDirectory
$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $testDirectory "webview"
# Keep the smoke test away from a real MyVoice installation: the desktop shell
# would otherwise start its shared voice service, which outlives this test.
$missingVoiceDirectory = Join-Path $testDirectory "MyVoice-not-installed"
$env:ART_VIDEO_MYVOICE_DIR = $missingVoiceDirectory
$env:OLLAMA_URL = "http://127.0.0.1:1"
$env:GEMINI_API_KEY = ""
$env:GROQ_API_KEY = ""
$env:OPENAI_API_KEY = ""
$application = Start-Process -FilePath $executable -WorkingDirectory (Split-Path -Parent $executable) -WindowStyle Hidden -PassThru
try {
  $backendUrl = $null
  for ($attempt = 0; $attempt -lt 60; $attempt++) {
    if ($application.HasExited) { throw "The desktop process exited before its backend became ready." }
    $log = Join-Path $testDirectory "backend-output.log"
    if (Test-Path -LiteralPath $log) {
      $line = Get-Content -LiteralPath $log -Raw
      if ($line -match 'http://127\.0\.0\.1:\d+') { $backendUrl = $Matches[0]; break }
    }
    Start-Sleep -Milliseconds 250
  }
  if (-not $backendUrl) { throw "The native backend did not start. Logs: $testDirectory" }
  $identity = Invoke-RestMethod -Uri "$backendUrl/desktop-ready" -TimeoutSec 5
  if ($identity -eq "art-story-video-studio:development" -or $identity -notlike 'art-story-video-studio:*') { throw "The native app connected to the wrong backend." }
  $studioPage = Invoke-WebRequest -Uri $backendUrl -SessionVariable studioSession -UseBasicParsing -TimeoutSec 10
  if (-not $studioPage.Content.Contains('id="myvoice-directory"')) { throw "The MyVoice settings panel is missing from the desktop package." }
  if ($studioPage.Content -notmatch 'name="studio-token" content="([a-f0-9]+)"') { throw "The desktop session token is missing." }
  $studioHeaders = @{ 'X-Studio-Token' = $Matches[1] }
  $voiceSettings = Invoke-RestMethod -Uri "$backendUrl/api/settings" -WebSession $studioSession -TimeoutSec 10
  if ($voiceSettings.myvoice_directory -ne $missingVoiceDirectory) { throw "The desktop backend did not use the isolated MyVoice folder." }
  $voiceSettingsBody = @{ myvoice_directory = $missingVoiceDirectory; myvoice_voice_id = $voiceSettings.myvoice_voice_id } | ConvertTo-Json
  $null = Invoke-RestMethod -Method Put -Uri "$backendUrl/api/settings" -WebSession $studioSession -Headers $studioHeaders -ContentType 'application/json' -Body $voiceSettingsBody -TimeoutSec 10
  $voiceCheck = Invoke-RestMethod -Method Post -Uri "$backendUrl/api/voice/providers/myvoice/preflight" -WebSession $studioSession -Headers $studioHeaders -ContentType 'application/json' -Body '{"check_engines":false}' -TimeoutSec 15
  if ($voiceCheck.ready -or $voiceCheck.issues.Count -eq 0 -or $voiceCheck.voice_id -ne $voiceSettings.myvoice_voice_id) { throw "The packaged MyVoice checker did not diagnose the missing installation." }
  if (Test-Path -LiteralPath $missingVoiceDirectory) { throw "The read-only MyVoice checker created an installation directory." }
  $health = Invoke-RestMethod -Uri "$backendUrl/api/health" -WebSession $studioSession -TimeoutSec 15
  $captionModule = Invoke-WebRequest -Uri "$backendUrl/static/caption-layout.js" -WebSession $studioSession -UseBasicParsing -TimeoutSec 10
  if (-not $captionModule.Content.Contains('buildCaptionTimeline')) { throw "The shared caption layout module is missing from the desktop package." }
  $effectsModule = Invoke-WebRequest -Uri "$backendUrl/static/visual-effects.js" -WebSession $studioSession -UseBasicParsing -TimeoutSec 10
  if (-not $effectsModule.Content.Contains('effectStrength')) { throw "The shared visual effects module is missing from the desktop package." }
  if (-not $health.ffmpeg.available -or -not $health.ffmpeg.bundled -or -not $health.local_engine.available) { throw "The packaged media tools were not available." }
  Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class StudioSmokeWindows {
  public delegate bool WindowCallback(IntPtr window, IntPtr parameter);
  [DllImport("user32.dll")] public static extern bool EnumWindows(WindowCallback callback, IntPtr parameter);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr window, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
}
'@
  $script:studioSmokePid = $application.Id
  $script:studioSmokeClosed = $false
  for ($attempt = 0; $attempt -lt 40 -and -not $script:studioSmokeClosed; $attempt++) {
    $callback = [StudioSmokeWindows+WindowCallback] {
      param($window, $parameter)
      [uint32]$windowProcess = 0
      $null = [StudioSmokeWindows]::GetWindowThreadProcessId($window, [ref]$windowProcess)
      if ($windowProcess -eq $script:studioSmokePid) {
        $title = New-Object System.Text.StringBuilder 256
        $null = [StudioSmokeWindows]::GetWindowText($window, $title, 256)
        # Versioned products title their window "Art Story Video Studio 1.2", etc.
        if ($title.ToString() -like "Art Story Video Studio*") {
          $null = [StudioSmokeWindows]::PostMessage($window, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
          $script:studioSmokeClosed = $true
        }
      }
      return $true
    }
    $null = [StudioSmokeWindows]::EnumWindows($callback, [IntPtr]::Zero)
    if (-not $script:studioSmokeClosed) { Start-Sleep -Milliseconds 250 }
  }
  if (-not $script:studioSmokeClosed) { throw "The native editor window was not created." }
  if (-not $application.WaitForExit(15000)) { throw "The desktop app did not shut down after closing its window." }
  $backendStillRunning = $false
  try { $null = Invoke-RestMethod -Uri "$backendUrl/desktop-ready" -TimeoutSec 2; $backendStillRunning = $true } catch {}
  if ($backendStillRunning) { throw "The desktop backend survived application shutdown." }
  Write-Host "PASS: native startup, unique backend identity, authenticated session, MyVoice settings and read-only preflight, bundled FFmpeg/FFprobe and engine, clean backend shutdown."
  Write-Host "Isolated logs: $testDirectory"
} finally {
  $application.Refresh()
  if (-not $application.HasExited) {
    $cleanup = Start-Process -FilePath taskkill.exe -ArgumentList @("/PID", [string]$application.Id, "/T", "/F") -WindowStyle Hidden -PassThru
    $cleanup.WaitForExit()
  }
}
