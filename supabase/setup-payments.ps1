# Подключает оплату звёздами: секреты функций Supabase и webhook бота.
# Запуск из корня проекта: powershell -ExecutionPolicy Bypass -File supabase\setup-payments.ps1
# Токен вводится скрыто и никуда не записывается. Сначала должны быть выкачены миграция и функции.
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$ref = 'zpcwafdgezfuqdurtodt'
$hook = "https://$ref.supabase.co/functions/v1/bot-webhook"

$secure = Read-Host 'Токен бота из BotFather (ввод скрыт)' -AsSecureString
$token = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)).Trim()

function Invoke-Bot($method, $body) {
  try {
    $json = [Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Depth 5 -Compress))
    return (Invoke-RestMethod -Method Post -Uri "https://api.telegram.org/bot$token/$method" -ContentType 'application/json' -Body $json).result
  } catch {
    # Текст исходной ошибки может содержать адрес с токеном, поэтому не показываем его.
    throw "Telegram не принял запрос $method. Проверьте токен и интернет."
  }
}

$me = Invoke-Bot 'getMe' @{}
Write-Host "Бот: @$($me.username)"
$info = Invoke-Bot 'getWebhookInfo' @{}
if ($info.url -and $info.url -ne $hook) {
  Write-Host "Сообщения бота уже получает другой адрес: $($info.url)" -ForegroundColor Yellow
  Write-Host 'Ничего не изменено. Если подключить оплату, тот сервис перестанет получать сообщения.'
  exit 1
}
Write-Host 'Если для этого бота работает отдельная программа, она перестанет получать сообщения.'
if ((Read-Host 'Продолжить? (да/нет)').Trim() -notin @('да', 'д', 'y', 'yes')) { Write-Host 'Отменено, ничего не изменено.'; exit 1 }

$contact = (Read-Host 'Контакт поддержки, его увидят игроки (например, @имя)').Trim()
if (-not $contact) { throw 'Контакт обязателен: этого требует Telegram.' }
$owner = (Read-Host 'Ваш числовой Telegram ID для команды /refund (можно пропустить)').Trim()
if ($owner -and $owner -notmatch '^\d+$') { throw 'ID должен состоять из цифр.' }

$bytes = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$secret = -join ($bytes | ForEach-Object { $_.ToString('x2') })

$pairs = @("TELEGRAM_WEBHOOK_SECRET=$secret", "SUPPORT_CONTACT=$contact")
if ($owner) { $pairs += "OWNER_TELEGRAM_ID=$owner" }
& npx --yes supabase secrets set @pairs --yes "--remote=$ref"
if ($LASTEXITCODE -ne 0) { throw 'Supabase не сохранил секреты. Выполните npx supabase login и повторите.' }

[void](Invoke-Bot 'setWebhook' @{ url = $hook; secret_token = $secret; allowed_updates = @('message', 'pre_checkout_query') })
Write-Host 'Готово. Напишите боту /paysupport: он должен ответить вашим контактом.' -ForegroundColor Green
