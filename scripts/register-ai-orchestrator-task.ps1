param(
    [ValidateSet('test-timer', 'event-listener')]
    [string]$Mode = 'test-timer'
)

$ErrorView = 'ConciseView'
$projectRoot = 'D:\codex\projects\tiktok-shop-data-platform'
$nodeExecutable = 'D:\workbuddy\node\node.exe'
$entrypoint = Join-Path $projectRoot 'scripts\run-ai-orchestrator.mjs'
$testTaskName = 'TikTokAiOrchestratorTest1m'
$listenerTaskName = 'TikTokAiOrchestratorEvent'

if (-not (Test-Path -LiteralPath $entrypoint -PathType Leaf)) {
    throw "AI orchestrator entrypoint missing: $entrypoint"
}
if (-not (Test-Path -LiteralPath $nodeExecutable -PathType Leaf)) {
    throw "Node executable missing: $nodeExecutable"
}

$principal = New-ScheduledTaskPrincipal `
    -UserId $env:USERNAME `
    -LogonType Interactive `
    -RunLevel Limited `
    -ErrorAction Stop
$settings = New-ScheduledTaskSettingsSet `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -RestartCount 2 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ErrorAction Stop

if ($Mode -eq 'event-listener') {
    $action = New-ScheduledTaskAction `
        -Execute $nodeExecutable `
        -Argument "`"$entrypoint`" --listen" `
        -WorkingDirectory $projectRoot `
        -ErrorAction Stop
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME -ErrorAction Stop
    Register-ScheduledTask `
        -TaskName $listenerTaskName `
        -Action $action `
        -Trigger $trigger `
        -Settings $settings `
        -Principal $principal `
        -Description 'Event-driven AI orchestrator using PostgreSQL LISTEN/NOTIFY; no periodic polling.' `
        -Force `
        -ErrorAction Stop | Out-Null
    if (Get-ScheduledTask -TaskName $testTaskName -ErrorAction SilentlyContinue) {
        Disable-ScheduledTask -TaskName $testTaskName -ErrorAction Stop | Out-Null
    }
    $task = Get-ScheduledTask -TaskName $listenerTaskName -ErrorAction Stop
    if ($task.State -ne 'Running') {
        Start-ScheduledTask -TaskName $listenerTaskName -ErrorAction Stop
    }
    [pscustomobject]@{
        ok = $true
        mode = $Mode
        task = $listenerTaskName
        state = (Get-ScheduledTask -TaskName $listenerTaskName).State.ToString()
    } | ConvertTo-Json -Compress
    return
}

$now = Get-Date
$startAt = $now.Date.AddHours($now.Hour).AddMinutes($now.Minute + 1).AddSeconds(15)
$action = New-ScheduledTaskAction `
    -Execute $nodeExecutable `
    -Argument "`"$entrypoint`" --once" `
    -WorkingDirectory $projectRoot `
    -ErrorAction Stop
$trigger = New-ScheduledTaskTrigger `
    -Once `
    -At $startAt `
    -RepetitionInterval (New-TimeSpan -Minutes 1) `
    -ErrorAction Stop
$testSettings = New-ScheduledTaskSettingsSet `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 5) `
    -RestartCount 2 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ErrorAction Stop
Register-ScheduledTask `
    -TaskName $testTaskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $testSettings `
    -Principal $principal `
    -Description 'Test-phase AI event worker. Production should switch to the event-listener task.' `
    -Force `
    -ErrorAction Stop | Out-Null
if (Get-ScheduledTask -TaskName $listenerTaskName -ErrorAction SilentlyContinue) {
    Disable-ScheduledTask -TaskName $listenerTaskName -ErrorAction Stop | Out-Null
}
$task = Get-ScheduledTask -TaskName $testTaskName -ErrorAction Stop
$info = Get-ScheduledTaskInfo -TaskName $testTaskName -ErrorAction Stop
[pscustomobject]@{
    ok = $true
    mode = $Mode
    task = $testTaskName
    state = $task.State.ToString()
    nextRun = $info.NextRunTime
} | ConvertTo-Json -Compress
