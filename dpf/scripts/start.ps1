# AIDPF 一鍵啟動（Windows）
# 由 START.bat 呼叫。可重複執行：已建立的設定與資料都會保留。
$ErrorActionPreference = 'Continue'   # 以 $LASTEXITCODE 判斷成敗；Docker 會把進度訊息寫到 stderr
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Set-Location (Split-Path -Parent $PSScriptRoot)

function Step($text) { Write-Host ""; Write-Host "▶ $text" -ForegroundColor Cyan }
function Fail($text) {
  Write-Host ""; Write-Host "✖ $text" -ForegroundColor Red
  Write-Host ""; Read-Host "按 Enter 關閉視窗"; exit 1
}

# 1. 確認 Docker Desktop 已啟動
Step "檢查 Docker Desktop…"
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Fail "找不到 docker 指令：Docker Desktop 尚未安裝成功。請先完成安裝並重新開機，再雙擊一次 START.bat。"
}
docker info *> $null
if ($LASTEXITCODE -ne 0) {
  Fail "Docker Desktop 尚未啟動。請先開啟 Docker Desktop，等左下角顯示 Engine running 後，再雙擊一次 START.bat。"
}
Write-Host "  Docker 正常"

# 2. 第一次執行時產生 .env，所有密碼都在本機隨機產生
if (Test-Path .env) {
  Step "已有 .env 設定檔，沿用現有設定"
} else {
  # 防呆：Docker 裡已經有舊資料庫時，新產生的隨機密碼會對不上，WordPress 與後台都會連不上資料庫。
  # 這通常是換了資料夾（例如重新 clone）卻沒帶上原本的 .env。
  $oldDb = docker volume ls -q --filter "name=^aidpf_(postgres|mariadb)-data$" 2>$null
  if ($oldDb) {
    Fail ("這個資料夾沒有 .env，但 Docker 裡已經有先前建立的資料庫。`n" +
          "  若產生新的密碼，會跟舊資料庫對不上而無法連線。`n`n" +
          "  請把原本資料夾裡的 .env 複製到這個資料夾，再雙擊一次 START.bat。`n" +
          "  （.env 是隱藏的設定檔；檔案總管要開啟「檢視 → 顯示 → 隱藏的項目」才看得到。）")
  }
  Step "產生 .env 設定檔（隨機密碼）…"
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  function RandomHex([int]$bytes) {
    $b = New-Object byte[] $bytes; $rng.GetBytes($b)
    -join ($b | ForEach-Object { $_.ToString('x2') })
  }
  $lines = Get-Content -Encoding UTF8 .env.example | ForEach-Object {
    if ($_ -match '^([A-Z_]+)=請改成') {
      $len = if ($Matches[1] -eq 'SESSION_SECRET') { 32 } else { 12 }
      "$($Matches[1])=$(RandomHex $len)"
    } else { $_ }
  }
  [System.IO.File]::WriteAllLines((Join-Path $PWD '.env'), $lines, (New-Object System.Text.UTF8Encoding $false))
  Write-Host "  已建立 .env（請勿分享此檔案）"
}

# A.R.T.H.U.R. 收件匣金鑰：放在 .env.arthur（由 A.R.T.H.U.R. 寫入），合併進 .env
if (Test-Path .env.arthur) {
  $env0 = [System.Collections.Generic.List[string]](Get-Content -Encoding UTF8 .env)
  foreach ($kv in (Get-Content -Encoding UTF8 .env.arthur | Where-Object { $_ -match '^(ARTHUR_[A-Z_]+)=(.+)$' })) {
    $key = ($kv -split '=', 2)[0]
    $i = $env0.FindIndex({ param($l) $l -match "^$key=" })
    if ($i -ge 0) { $env0[$i] = $kv } else { $env0.Add($kv) }
  }
  # 用 LF 換行寫回（WriteAllLines 會用 Windows 的 CRLF，值的尾巴會多一個看不見的 \r）
  [System.IO.File]::WriteAllText((Join-Path $PWD '.env'), (($env0 | ForEach-Object { $_.TrimEnd("`r") }) -join "`n") + "`n", (New-Object System.Text.UTF8Encoding $false))
  Write-Host "  已套用 A.R.T.H.U.R. 收件匣設定"
}

# 3. 建置並啟動所有服務
Step "建置並啟動服務（第一次約 5–10 分鐘，請耐心等候）…"
docker compose up -d --build
if ($LASTEXITCODE -ne 0) { Fail "服務啟動失敗。請把上方的錯誤訊息截圖給 Claude。" }

# 4. 安裝 WordPress、WooCommerce、綠界外掛
Step "安裝 WordPress、WooCommerce 與綠界外掛…"
docker compose run --rm wp-setup
if ($LASTEXITCODE -ne 0) { Fail "WordPress 設定失敗。請把上方的錯誤訊息截圖給 Claude。" }

# 5. 等管理後台就緒
Step "等待管理後台就緒…"
$ready = $false
for ($i = 0; $i -lt 60; $i++) {
  try { if ((Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 http://localhost:3000/healthz).StatusCode -eq 200) { $ready = $true; break } } catch {}
  Start-Sleep -Seconds 2
}
if (-not $ready) { Fail "管理後台 2 分鐘內沒有回應。請執行 docker compose logs app 並截圖給 Claude。" }

# 6. 顯示登入資訊並開啟瀏覽器
$envMap = @{}
Get-Content -Encoding UTF8 .env | Where-Object { $_ -match '^([A-Z_]+)=(.*)$' } | ForEach-Object { $envMap[$Matches[1]] = $Matches[2] }

Write-Host ""
Write-Host "==============================================" -ForegroundColor Green
Write-Host " ✔ 東石數位 DPF 已啟動" -ForegroundColor Green
Write-Host "==============================================" -ForegroundColor Green
Write-Host ""
Write-Host " 管理後台   http://localhost:3000"
Write-Host "   帳號：$($envMap['ADMIN_USERNAME'])"
Write-Host "   密碼：$($envMap['ADMIN_PASSWORD'])"
Write-Host ""
Write-Host " WordPress  http://localhost:8080/wp-admin"
Write-Host "   帳號：$($envMap['WP_ADMIN_USER'])"
Write-Host "   密碼：$($envMap['WP_ADMIN_PASSWORD'])"
Write-Host ""
Write-Host " 密碼也記在此資料夾的 .env 檔，請勿分享或上傳。"
Write-Host ""
function Get-Edge {
  $e = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe' -ErrorAction SilentlyContinue).'(default)'
  if (-not $e) { $e = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe" }
  return $e
}
$edge = Get-Edge
if (Test-Path $edge) { Start-Process $edge '--app=http://localhost:3000' } else { Start-Process "http://localhost:3000" }
Read-Host "按 Enter 關閉視窗（服務會繼續在背景執行）"
