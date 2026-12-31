$ErrorView = 'ConciseView'

$projectRoot = 'D:\codex\projects\tiktok-shop-data-platform'
$nodeExecutable = 'D:\workbuddy\node\node.exe'
$entrypoint = Join-Path $projectRoot 'scripts\run-ads-plan-automation.mjs'
$taskName = 'TikTokAdsPlanAutomation15m'

if (-not (Test-Path -LiteralPath $entrypoint -PathType Leaf)) {
    throw "Ads automation entrypoint missing: $entrypoint"
}
if (-not (Test-Path -LiteralPath $nodeExecutable -PathType Leaf)) {
    throw "Node executable missing: $nodeExecutable"
}

$now = Get-Date
$minutesToQuarter = (15 - ($now.Minute % 15)) % 15
if ($minutesToQuarter -eq 0) { $minutesToQuarter = 15 }
$startAt = $now.AddMinutes($minutesToQuarter).AddSeconds(15)

$principal = New-ScheduledTaskPrincipal `
    -UserId $env:USERNAME `
    -LogonType Interactive `
    -RunLevel Limited `
    -ErrorAction Stop
$action = New-ScheduledTaskAction `
    -Execute $nodeExecutable `
    -Argument "`"$entrypoint`"" `
    -WorkingDirectory $projectRoot `
    -ErrorAction Stop
$trigger = New-ScheduledTaskTrigger `
    -Once `
    -At $startAt `
    -RepetitionInterval (New-TimeSpan -Minutes 15) `
    -ErrorAction Stop
$settings = New-ScheduledTaskSettingsSet `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 10) `
    -RestartCount 2 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ErrorAction Stop

Register-ScheduledTask `
    -TaskName $taskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Principal $principal `
    -Description 'Run read-only daily Ads monitoring for approved and verified plans that opted into automation.' `
    -Force `
    -ErrorAction Stop | Out-Null

$task = Get-ScheduledTask -TaskName $taskName -ErrorAction Stop
$info = Get-ScheduledTaskInfo -TaskName $taskName -ErrorAction Stop
[pscustomobject]@{
    ok = $true
    task = $taskName
    state = $task.State.ToString()
    nextRun = $info.NextRunTime
} | ConvertTo-Json -Compress
