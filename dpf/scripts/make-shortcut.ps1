# 在桌面建立（或更新）「東石數位 DPF」捷徑：雙擊就以 App 視窗開啟後台，服務沒在跑會自動啟動。
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$ico  = Join-Path $PSScriptRoot 'dpf.ico'
$open = Join-Path $PSScriptRoot 'open.ps1'
$lnk  = Join-Path ([Environment]::GetFolderPath('Desktop')) '東石數位 DPF.lnk'
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
$s.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$s.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$open`""
$s.IconLocation = "$ico,0"
$s.WorkingDirectory = $repo
$s.Description = '東石數位 DPF：AI 數位商品工廠'
$s.Save()
try { Start-Process -FilePath "$env:SystemRoot\System32\ie4uinit.exe" -ArgumentList '-show' -WindowStyle Hidden -Wait } catch { }
Write-Host "OK：桌面已建立「東石數位 DPF」捷徑"
Write-Host '想放到工作列：從桌面開啟後，在工作列圖示上按右鍵「釘選到工作列」。'
