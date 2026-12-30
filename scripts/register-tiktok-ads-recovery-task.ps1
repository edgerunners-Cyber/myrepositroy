param(
    [string]$TaskName = 'TikTokAdsReportRecovery10m',
    [string]$NodePath = 'D:\workbuddy\node\node.exe'
)

$ErrorView = 'ConciseView'
$projectRoot = 'D:\codex\projects\tiktok-shop-data-platform'
$scriptPath = Join-Path $projectRoot 'scripts\recover-tiktok-ads-report.mjs'

if (-not (Test-Path -LiteralPath $NodePath -PathType Leaf)) {
    throw "Stable Node executable missing: $NodePath"
}
if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
    throw "Recovery script missing: $scriptPath"
}

$userId = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction `
    -Execute $NodePath `
    -Argument "`"$scriptPath`"" `
    -WorkingDirectory $projectRoot
$trigger = New-ScheduledTaskTrigger `
    -Once `
    -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes 10) `
    -RepetitionDuration (New-TimeSpan -Days 3650)
$principal = New-ScheduledTaskPrincipal `
    -UserId $userId `
    -LogonType Interactive `
    -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 5) `
    -MultipleInstances IgnoreNew

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Principal $principal `
    -Settings $settings `
    -Description 'Read-only TikTok Ads transport recovery monitor and safe report-task requeue.' `
    -Force | Out-Null

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
$info = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction Stop
[pscustomobject]@{
    TaskName = $task.TaskName
    State = $task.State
    UserId = $task.Principal.UserId
    LogonType = $task.Principal.LogonType
    IntervalMinutes = 10
    NextRunTime = $info.NextRunTime
} | ConvertTo-Json -Compress
