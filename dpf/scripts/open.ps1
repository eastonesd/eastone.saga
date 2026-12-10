# 桌面捷徑「東石數位 DPF」執行這個檔：服務已在跑就直接開 App 視窗，沒在跑就先啟動（START）。
$ErrorActionPreference = 'SilentlyContinue'
function Get-Edge {
  $e = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe' -ErrorAction SilentlyContinue).'(default)'
  if (-not $e) { $e = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe" }
  return $e
}
$ok = $false
try { $ok = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 http://localhost:3000/healthz).StatusCode -eq 200 } catch {}
if ($ok) { Start-Process (Get-Edge) '--app=http://localhost:3000' }
else { Start-Process powershell -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',"`"$PSScriptRoot\start.ps1`"" }
