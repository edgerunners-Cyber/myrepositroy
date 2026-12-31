$ErrorView = 'ConciseView'

$projectRoot = 'D:\codex\projects\tiktok-shop-data-platform'
$nodeExecutable = 'D:\workbuddy\node\node.exe'
$entrypoint = Join-Path $projectRoot 'scripts\workbench-api.mjs'
$taskName = 'TikTokWorkbenchPortalLocalTest'

if (-not (Test-Path -LiteralPath $entrypoint -PathType Leaf)) {
    throw "Workbench entrypoint missing: $entrypoint"
}
if (-not (Test-Path -LiteralPath $nodeExecutable -PathType Leaf)) {
    throw "Node executable missing: $nodeExecutable"
}

$principal = New-ScheduledTaskPrincipal `
    -UserId $env:USERNAME `
    -LogonType Interactive `
    -RunLevel Limited `
    -ErrorAction Stop
$action = New-ScheduledTaskAction `
    -Execute $nodeExecutable `
    -Argument "`"$entrypoint`" --auth-mode=local-test --host=127.0.0.1 --port=3211" `
    -WorkingDirectory $projectRoot `
    -ErrorAction Stop
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME -ErrorAction Stop
$settings = New-ScheduledTaskSettingsSet `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -RestartCount 2 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ErrorAction Stop

Register-ScheduledTask `
    -TaskName $taskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Principal $principal `
    -Description 'Loopback-only no-login workbench portal for local testing. Never expose this task externally.' `
    -Force `
    -ErrorAction Stop | Out-Null

$task = Get-ScheduledTask -TaskName $taskName -ErrorAction Stop
if ($task.State -ne 'Running') {
    Start-ScheduledTask -TaskName $taskName -ErrorAction Stop
}

$deadline = (Get-Date).AddSeconds(15)
do {
    Start-Sleep -Milliseconds 500
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction Stop
} while ($task.State -ne 'Running' -and (Get-Date) -lt $deadline)

[pscustomobject]@{
    ok = $task.State -eq 'Running'
    task = $taskName
    state = $task.State.ToString()
    url = 'http://127.0.0.1:3211'
    authMode = 'local-test'
} | ConvertTo-Json -Compress
