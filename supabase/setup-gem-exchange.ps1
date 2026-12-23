# Включает обмен алмазов на FDFI в тестовой сети только для указанных Telegram ID.
# Запуск из корня проекта: powershell -ExecutionPolicy Bypass -File supabase\setup-gem-exchange.ps1
# Сначала должны быть выкачены миграция и функции gem-exchange, gem-payouts.
$ErrorActionPreference = 'Stop'
$ref = 'zpcwafdgezfuqdurtodt'
# Повторный запуск ради нового ключа не должен переключать сеть обмена.
$testers = (Read-Host 'Ваш числовой Telegram ID (несколько - через запятую). Пусто - только сменить ключ меню') -replace '\s', ''
if ($testers -and $testers -notmatch '^\d+(,\d+)*$') { throw 'ID должен состоять из цифр.' }

# Ключ меню владельца: меняет только статусы заявок, доступа к токенам не даёт. Папка temp не попадает в Git.
$bytes = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$key = -join ($bytes | ForEach-Object { $_.ToString('x2') })
$temp = Join-Path $PSScriptRoot '..\contracts\exchange\temp'
[void](New-Item -ItemType Directory -Force $temp)

$pairs = @("GEM_PAYOUT_KEY=$key")
if ($testers) { $pairs += @('GEM_EXCHANGE_NETWORK=testnet', "GEM_EXCHANGE_TESTERS=$testers") }
& npx --yes supabase secrets set @pairs --yes "--remote=$ref"
if ($LASTEXITCODE -ne 0) { throw 'Supabase не сохранил секреты. Выполните npx supabase login и повторите.' }
Set-Content -Path (Join-Path $temp 'payout-key') -Value $key -Encoding ascii -NoNewline
Write-Host 'Готово. Ключ меню владельца сохранён.' -ForegroundColor Green
if ($testers) { Write-Host 'Откройте игру в Telegram: в окне алмазов появится строка «Токены FDFI».' }
