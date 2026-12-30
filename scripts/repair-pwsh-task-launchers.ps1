param(
    [switch]$PassThru
)

$ErrorView = 'ConciseView'

$projectRoot = Split-Path -Parent $PSScriptRoot
$nodeExecutable = 'D:\workbuddy\node\node.exe'
$launcherPath = Join-Path $projectRoot 'scripts\run-pwsh-task.mjs'

if (-not (Test-Path -LiteralPath $nodeExecutable -PathType Leaf)) {
    throw "Stable Node executable missing: $nodeExecutable"
}
if (-not (Test-Path -LiteralPath $launcherPath -PathType Leaf)) {
    throw "PowerShell task launcher missing: $launcherPath"
}

$targets = [ordered]@{
    'TikTokShopPostgresStart' = 'scripts\start-postgresql.ps1'
    'TikTokShopPostgresBackup' = 'scripts\backup-postgresql.ps1'
    'TikTokShopObjectBackup' = 'scripts\backup-object-store.ps1'
    'TikTokShopTokenRefresh' = 'scripts\refresh-tokens.ps1'
    'TikTokShopOrderUpdates' = 'scripts\collect-order-updates.ps1'
}

$results = foreach ($entry in $targets.GetEnumerator()) {
    $taskName = $entry.Key
    $relativeScript = $entry.Value
    $scriptPath = Join-Path $projectRoot $relativeScript
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($null -eq $task) {
        [pscustomobject]@{
            task_name = $taskName
            action = 'missing'
            state = 'missing'
            execute = $null
             arguments = $null
        }
        continue
    }
    if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
        throw "Managed PowerShell script missing: $scriptPath"
    }
    $actionArguments =
        "`"$launcherPath`" `"$relativeScript`""
    $actionParameters = @{
        Execute = $nodeExecutable
        Argument = $actionArguments
    }
    $oldWorkingDirectory = @($task.Actions)[0].WorkingDirectory
    if (-not [string]::IsNullOrWhiteSpace($oldWorkingDirectory)) {
        $actionParameters.WorkingDirectory = $oldWorkingDirectory
    }
    $action = New-ScheduledTaskAction @actionParameters -ErrorAction Stop
    Set-ScheduledTask `
        -TaskName $taskName `
        -Action $action `
        -ErrorAction Stop | Out-Null
    $updated = Get-ScheduledTask -TaskName $taskName -ErrorAction Stop
    [pscustomobject]@{
        task_name = $taskName
        action = 'node_pwsh_launcher'
        state = $updated.State.ToString()
        execute = @($updated.Actions)[0].Execute
        arguments = @($updated.Actions)[0].Arguments
    }
}

if ($PassThru) {
    return @($results)
}
$results | ConvertTo-Json -Depth 4
