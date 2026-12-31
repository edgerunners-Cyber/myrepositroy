$ErrorView = 'ConciseView'

$projectRoot = 'D:\codex\projects\tiktok-shop-data-platform'
$nodeExecutable = 'D:\workbuddy\node\node.exe'
$runtimeDirectory = Join-Path $projectRoot '.runtime'
$runtimeConfig = Join-Path $runtimeDirectory 'pwsh-path.txt'

if (-not (Test-Path -LiteralPath $projectRoot -PathType Container)) {
    throw "Project directory missing: $projectRoot"
}
if (-not (Test-Path -LiteralPath $nodeExecutable -PathType Leaf)) {
    throw "Node executable missing: $nodeExecutable"
}

$pwshExecutable = (Get-Process -Id $PID -ErrorAction Stop).Path
if (-not (Test-Path -LiteralPath $pwshExecutable -PathType Leaf)) {
    throw "PowerShell executable missing: $pwshExecutable"
}
New-Item -ItemType Directory -Path $runtimeDirectory -Force -ErrorAction Stop |
    Out-Null
[IO.File]::WriteAllText(
    $runtimeConfig,
    $pwshExecutable,
    [Text.UTF8Encoding]::new($false)
)

$scripts = @(
    'ops-maintenance.mjs',
    'maintain-wms.mjs',
    'control-plane-worker.mjs',
    'scheduling-runtime-worker.mjs',
    'operator-api.mjs',
    'export-parquet.mjs',
    'publish-system-update.mjs',
    'collect-all-shops.mjs'
)
foreach ($script in $scripts) {
    $scriptPath = Join-Path $projectRoot "scripts\$script"
    if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
        throw "Maintenance script missing: $scriptPath"
    }
}

$legacyCollectorTaskNames = @(
    'TikTokShopOrdersHourly',
    'TikTokShopTrackingHourly',
    'TikTokShopAfterSalesHourly',
    'TikTokShopProductsDaily',
    'TikTokShopPackagesDaily',
    'TikTokAdsOfficialIncrementalReports30m',
    'TikTokAdsOfficialIncrementalMetadataDaily',
    'TikTokAdsOfficialIncrementalEntitiesDaily',
    'TikTokAdsOfficialIncrementalIdentityWeekly',
    'TikTokAdsOfficialRecovery30m',
    'TikTokShopOrderUpdates'
)
$legacyCollectorTaskStates = @()
foreach ($legacyTaskName in $legacyCollectorTaskNames) {
    $legacyTask = Get-ScheduledTask `
        -TaskName $legacyTaskName `
        -ErrorAction SilentlyContinue
    if ($null -eq $legacyTask) {
        $legacyCollectorTaskStates += [pscustomobject]@{
            name = $legacyTaskName
            state = 'missing'
        }
        continue
    }
    if ($legacyTask.State -ne 'Disabled') {
        Disable-ScheduledTask `
            -TaskName $legacyTaskName `
            -ErrorAction Stop | Out-Null
    }
    $currentLegacyTask = Get-ScheduledTask `
        -TaskName $legacyTaskName `
        -ErrorAction Stop
    $legacyCollectorTaskStates += [pscustomobject]@{
        name = $legacyTaskName
        state = $currentLegacyTask.State.ToString()
    }
}

$now = Get-Date
$quarterMinute = [int]([math]::Floor($now.Minute / 15) * 15)
$maintenanceStart = $now.Date.AddHours($now.Hour).AddMinutes($quarterMinute)
if ($maintenanceStart -le $now) {
    $maintenanceStart = $maintenanceStart.AddMinutes(15)
}
$minuteInQuarter = $now.Minute % 15
$minutesUntilWmsMaintenance = (5 - $minuteInQuarter + 15) % 15
if ($minutesUntilWmsMaintenance -eq 0) {
    $minutesUntilWmsMaintenance = 15
}
$wmsMaintenanceStart = $now.Date.AddHours($now.Hour).AddMinutes(
    $now.Minute + $minutesUntilWmsMaintenance
)
$controlPlaneStart = $now.AddMinutes(1)

$principal = New-ScheduledTaskPrincipal `
    -UserId $env:USERNAME `
    -LogonType Interactive `
    -RunLevel Limited `
    -ErrorAction Stop

$specifications = @(
    [pscustomobject]@{
        Name = 'TikTokShopMaintenance15m'
        Script = 'scripts\ops-maintenance.mjs'
        Arguments = '--run --trigger=scheduled-15m'
        Trigger = New-ScheduledTaskTrigger `
            -Once `
            -At $maintenanceStart `
            -RepetitionInterval (New-TimeSpan -Minutes 15) `
            -ErrorAction Stop
        Limit = New-TimeSpan -Minutes 5
        Description = 'Run TikTok Shop and archived Ads integrity, freshness, change and work-order maintenance every 15 minutes.'
    },
    [pscustomobject]@{
        Name = 'TikTokParquetExportDaily'
        Script = 'scripts\export-parquet.mjs'
        Arguments = ''
        Trigger = New-ScheduledTaskTrigger -Daily -At $now.Date.AddHours(2).AddMinutes(5) -ErrorAction Stop
        Limit = New-TimeSpan -Hours 2
        Description = 'Verify, register, atomically publish and retain the daily authoritative Parquet data release.'
    },
    [pscustomobject]@{
        Name = 'TikTokWmsMaintain15m'
        Script = 'scripts\maintain-wms.mjs'
        Arguments = '--trigger=scheduled-15m'
        Trigger = New-ScheduledTaskTrigger `
            -Once `
            -At $wmsMaintenanceStart `
            -RepetitionInterval (New-TimeSpan -Minutes 15) `
            -ErrorAction Stop
        Limit = New-TimeSpan -Minutes 30
        Description = 'Retained disabled as an audited WMS rollback entry; the unified scheduler is the only WMS maintenance owner.'
    },
    [pscustomobject]@{
        Name = 'TikTokControlPlaneWorker1m'
        Script = 'scripts\control-plane-worker.mjs'
        Arguments = '--once'
        Trigger = New-ScheduledTaskTrigger `
            -Once `
            -At $controlPlaneStart `
            -RepetitionInterval (New-TimeSpan -Minutes 1) `
            -ErrorAction Stop
        Limit = New-TimeSpan -Seconds 55
        Description = 'Run the fast governed control plane once a minute without long collectors.'
    },
    [pscustomobject]@{
        Name = 'TikTokTapLinkWorker1m'
        Script = 'scripts\tap-link-worker.mjs'
        Arguments = '--limit=100'
        Trigger = New-ScheduledTaskTrigger `
            -Once `
            -At $controlPlaneStart `
            -RepetitionInterval (New-TimeSpan -Minutes 1) `
            -ErrorAction Stop
        Limit = New-TimeSpan -Seconds 55
        Description = 'Execute exact queued TAP link requests with independent credentials, single-attempt sender and encrypted output.'
    },
    [pscustomobject]@{
        Name = 'TikTokListingWorkflowWorker1m'
        Script = 'scripts\listing-workflow-worker.mjs'
        Arguments = '--limit=100'
        Trigger = New-ScheduledTaskTrigger `
            -Once `
            -At $controlPlaneStart `
            -RepetitionInterval (New-TimeSpan -Minutes 1) `
            -ErrorAction Stop
        Limit = New-TimeSpan -Seconds 55
        Description = 'Execute exact queued listing workflow nodes with fixed single-attempt adapters and official terminal evidence.'
    },
    [pscustomobject]@{
        Name = 'TikTokSchedulingRuntime1m'
        Script = 'scripts\scheduling-runtime-worker.mjs'
        Arguments = '--once'
        Trigger = New-ScheduledTaskTrigger `
            -Once `
            -At $controlPlaneStart `
            -RepetitionInterval (New-TimeSpan -Minutes 1) `
            -ErrorAction Stop
        Limit = New-TimeSpan -Minutes 30
        Description = 'Run due read-only collectors through the unified leased scheduler.'
    },
    [pscustomobject]@{
        Name = 'TikTokProductOptimizationMonitorDaily'
        Script = 'scripts\product-optimization-monitor.mjs'
        Arguments = '--execute --reoptimize --user-authorized'
        Trigger = New-ScheduledTaskTrigger -Daily -At $now.Date.AddHours(5).AddMinutes(30) -ErrorAction Stop
        Limit = New-TimeSpan -Hours 2
        Description = 'Collect official product performance, apply seven-day decisions and start a fresh optimization round only for no-effect or worse results.'
    },
    [pscustomobject]@{
        Name = 'TikTokMultiStoreDailyBriefDaily'
        Script = 'scripts\build-multistore-daily-brief.mjs'
        Arguments = ''
        Trigger = New-ScheduledTaskTrigger -Daily -At $now.Date.AddHours(10) -ErrorAction Stop
        Limit = New-TimeSpan -Minutes 10
        Description = 'Build one region-grouped daily brief covering every authorized store while distinguishing collected data from pending collection.'
    },
    [pscustomobject]@{
        Name = 'TikTokShopMultiStoreCore30m'
        Script = 'scripts\collect-all-shops.mjs'
        Arguments = '--steps=orders,finance,finance-details,after-sales --orders-mode=auto --concurrency=3'
        Trigger = New-ScheduledTaskTrigger `
            -Once `
            -At $maintenanceStart `
            -RepetitionInterval (New-TimeSpan -Minutes 30) `
            -ErrorAction Stop
        Limit = New-TimeSpan -Minutes 25
        Description = 'Refresh orders, finance, finance details and after-sales for every authorized ready store every 30 minutes with isolated store credentials.'
    },
    [pscustomobject]@{
        Name = 'TikTokShopMultiStoreProductsDaily'
        Script = 'scripts\collect-all-shops.mjs'
        Arguments = '--steps=products --concurrency=3'
        Trigger = New-ScheduledTaskTrigger -Daily -At $now.Date.AddHours(5).AddMinutes(45) -ErrorAction Stop
        Limit = New-TimeSpan -Hours 2
        Description = 'Refresh the complete product, SKU and inventory snapshot for every authorized ready store before the daily brief.'
    },
    [pscustomobject]@{
        Name = 'TikTokControlPlaneOperatorApi'
        Script = 'scripts\operator-api.mjs'
        Arguments = '--port=3210'
        Trigger = New-ScheduledTaskTrigger `
            -AtLogOn `
            -User $env:USERNAME `
            -ErrorAction Stop
        Limit = [TimeSpan]::Zero
        Description = 'Run the local CSRF-protected operator approval API on 127.0.0.1:3210 for the current Windows user.'
    },
    [pscustomobject]@{
        Name = 'TikTokSystemAutoPublish15m'
        Script = 'scripts\publish-system-update.mjs'
        Arguments = ''
        Trigger = New-ScheduledTaskTrigger `
            -Once `
            -At $maintenanceStart `
            -RepetitionInterval (New-TimeSpan -Minutes 15) `
            -ErrorAction Stop
        Limit = New-TimeSpan -Minutes 5
        Description = 'Validate, secret-scan, commit and push allowlisted system source updates every 15 minutes.'
    }
)

foreach ($specification in $specifications) {
    $scriptPath = Join-Path $projectRoot $specification.Script
    $arguments = "`"$scriptPath`""
    if ($specification.Arguments) {
        $arguments = "$arguments $($specification.Arguments)"
    }
    $action = New-ScheduledTaskAction `
        -Execute $nodeExecutable `
        -Argument $arguments `
        -WorkingDirectory $projectRoot `
        -ErrorAction Stop
    $settings = New-ScheduledTaskSettingsSet `
        -MultipleInstances IgnoreNew `
        -StartWhenAvailable `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit $specification.Limit `
        -RestartCount 2 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -ErrorAction Stop
    Register-ScheduledTask `
        -TaskName $specification.Name `
        -Action $action `
        -Trigger $specification.Trigger `
        -Settings $settings `
        -Principal $principal `
        -Description $specification.Description `
        -Force `
        -ErrorAction Stop | Out-Null
}

$pwshBackedTasks = @(
    & (Join-Path $PSScriptRoot 'repair-pwsh-task-launchers.ps1') -PassThru
)

$singleOwnerRetiredTaskNames = @(
    'TikTokWmsMaintain15m'
)
foreach ($retiredTaskName in $singleOwnerRetiredTaskNames) {
    $retiredTask = Get-ScheduledTask `
        -TaskName $retiredTaskName `
        -ErrorAction Stop
    if ($retiredTask.State -ne 'Disabled') {
        Disable-ScheduledTask `
            -TaskName $retiredTaskName `
            -ErrorAction Stop | Out-Null
    }
}

$continuouslyEnabledTaskNames = @(
    'TikTokControlPlaneWorker1m',
    'TikTokTapLinkWorker1m',
    'TikTokListingWorkflowWorker1m',
    'TikTokMultiStoreDailyBriefDaily',
    'TikTokShopMultiStoreCore30m',
    'TikTokShopMultiStoreProductsDaily',
    'TikTokSchedulingRuntime1m',
    'TikTokSystemAutoPublish15m'
)
foreach ($enabledTaskName in $continuouslyEnabledTaskNames) {
    $enabledTask = Get-ScheduledTask `
        -TaskName $enabledTaskName `
        -ErrorAction Stop
    if ($enabledTask.State -eq 'Disabled') {
        Enable-ScheduledTask `
            -TaskName $enabledTaskName `
            -ErrorAction Stop | Out-Null
    }
}

$registered = @(Get-ScheduledTask -TaskName 'TikTokShopMaintenance15m','TikTokParquetExportDaily','TikTokWmsMaintain15m','TikTokControlPlaneWorker1m','TikTokTapLinkWorker1m','TikTokListingWorkflowWorker1m','TikTokMultiStoreDailyBriefDaily','TikTokShopMultiStoreCore30m','TikTokShopMultiStoreProductsDaily','TikTokSchedulingRuntime1m','TikTokProductOptimizationMonitorDaily','TikTokControlPlaneOperatorApi','TikTokSystemAutoPublish15m' -ErrorAction Stop)

$operatorTask = Get-ScheduledTask -TaskName 'TikTokControlPlaneOperatorApi' -ErrorAction Stop
if ($operatorTask.State -ne 'Running') {
    Start-ScheduledTask -TaskName 'TikTokControlPlaneOperatorApi' -ErrorAction Stop
}

$summary = @($registered | ForEach-Object {
    [pscustomobject]@{
        name = $_.TaskName
        state = $_.State.ToString()
        next_run = (Get-ScheduledTaskInfo -TaskName $_.TaskName -ErrorAction Stop).NextRunTime
    }
})

[pscustomobject]@{
    ok = $true
    legacy_collector_tasks = $legacyCollectorTaskStates
    tasks = $summary
    pwsh_backed_tasks = $pwshBackedTasks
} | ConvertTo-Json -Depth 5
