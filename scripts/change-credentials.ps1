# 修改帳密：管理後台（東石數位）或 WordPress 商店後台。由「修改帳密.bat」呼叫。
# 新密碼只在這台電腦上輸入，寫進本資料夾的 .env，不會上傳到任何地方。
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Set-Location (Split-Path -Parent $PSScriptRoot)

function Done($text, $color = 'Green') { Write-Host ""; Write-Host $text -ForegroundColor $color; Write-Host ""; Read-Host "按 Enter 關閉視窗"; exit }
if (-not (Test-Path .env)) { Done "找不到 .env：請先雙擊 START.bat 完成第一次啟動。" Red }

$lines = [System.Collections.Generic.List[string]](Get-Content -Encoding UTF8 .env | ForEach-Object { $_.TrimEnd("`r") })
function Get-Env($key) { foreach ($l in $lines) { if ($l -match "^$key=(.*)$") { return $Matches[1] } }; return '' }
function Set-Env($key, $value) {
  for ($i = 0; $i -lt $lines.Count; $i++) { if ($lines[$i] -match "^$key=") { $lines[$i] = "$key=$value"; return } }
  $lines.Add("$key=$value")
}
function Save-Env { [System.IO.File]::WriteAllText((Join-Path $PWD '.env'), ($lines -join "`n") + "`n", (New-Object System.Text.UTF8Encoding $false)) }

function Read-NewPassword([int]$min) {
  while ($true) {
    $a = Read-Host "新密碼（至少 $min 個字元；輸入時不會顯示）" -AsSecureString
    $b = Read-Host "再輸入一次" -AsSecureString
    $p1 = [System.Net.NetworkCredential]::new('', $a).Password
    $p2 = [System.Net.NetworkCredential]::new('', $b).Password
    if ($p1 -ne $p2) { Write-Host "  兩次輸入不一樣，請重來。" -ForegroundColor Yellow; continue }
    if ($p1.Length -lt $min) { Write-Host "  太短了，至少 $min 個字元。" -ForegroundColor Yellow; continue }
    # 這些符號會讓 .env 或 Docker 讀錯，先排除
    if ($p1 -match '[\s"''#$`\\]') { Write-Host "  請不要用空白、引號、#、$、`` 或 \ 這幾個符號。" -ForegroundColor Yellow; continue }
    return $p1
  }
}
function Read-NewUser($current) {
  while ($true) {
    $u = Read-Host "新帳號（直接按 Enter＝沿用 $current）"
    if (-not $u) { return $current }
    if ($u -match '^[A-Za-z0-9._-]{3,32}$') { return $u }
    Write-Host "  帳號只能用英文字母、數字、. _ -，長度 3～32。" -ForegroundColor Yellow
  }
}

Write-Host ""
Write-Host " 要修改哪一組帳密？" -ForegroundColor Cyan
Write-Host "   1  東石數位管理後台（http://localhost:3000）"
Write-Host "   2  WordPress 商店後台"
$pick = Read-Host "請輸入 1 或 2"

if ($pick -eq '1') {
  $user = Read-NewUser (Get-Env 'ADMIN_USERNAME')
  $pass = Read-NewPassword 12
  Set-Env 'ADMIN_USERNAME' $user; Set-Env 'ADMIN_PASSWORD' $pass; Save-Env
  Write-Host "  重新啟動管理後台…"
  docker compose up -d --force-recreate app *> $null
  if ($LASTEXITCODE -ne 0) { Done "已寫入 .env，但重新啟動失敗：請確認 Docker Desktop 有開，再雙擊 START.bat。" Yellow }
  Done "完成。管理後台帳號：$user（新密碼已生效，舊的登入狀態會被登出）"
}
elseif ($pick -eq '2') {
  $old = Get-Env 'WP_ADMIN_USER'
  $user = Read-NewUser $old
  $pass = Read-NewPassword 12
  Write-Host "  更新 WordPress…"
  $wp = @('compose', '--profile', 'setup', 'run', '--rm', '--entrypoint', 'wp', 'wp-setup')
  docker @wp user update $old "--user_pass=$pass" --skip-email *> $null
  if ($LASTEXITCODE -ne 0) { Done "WordPress 密碼更新失敗：請確認 Docker Desktop 與商店都在執行（先雙擊 START.bat）。" Red }
  if ($user -ne $old) {
    # WordPress 本身不允許改帳號名稱，只能直接改資料庫（帳號已檢查過只含英數與 . _ -）
    docker @wp db query "UPDATE wp_users SET user_login='$user', user_nicename='$($user.ToLower())' WHERE user_login='$old'" *> $null
    if ($LASTEXITCODE -ne 0) { Set-Env 'WP_ADMIN_PASSWORD' $pass; Save-Env; Done "密碼已更新，但帳號名稱改不成功，仍是 $old。" Yellow }
  }
  Set-Env 'WP_ADMIN_USER' $user; Set-Env 'WP_ADMIN_PASSWORD' $pass; Save-Env
  Done "完成。WordPress 後台帳號：$user（新密碼已生效）"
}
else { Done "沒有選擇，未做任何修改。" Yellow }
