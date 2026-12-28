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
    'collect-orders.mjs',
    'collect-tracking.mjs',
    'collect-after-sales.mjs',
    'collect-products.mjs',
    'collect-packages.mjs',
    'collect-tiktok-ads-official-incremental.mjs',
    'verify-tiktok-ads-official-recovery.mjs',
    'maintain-wms.mjs',
    'control-plane-worker.mjs',
    'operator-api.mjs',
    'export-parquet.mjs',
    'publish-system-update.mjs'
)
foreach ($script in $scripts) {
    $scriptPath = Join-Path $projectRoot "scripts\$script"
    if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
        throw "Maintenance script missing: $scriptPath"
    }
}

$now = Get-Date
$nextHour = $now.Date.AddHours($now.Hour + 1)
$nextHalfHour = if ($now.Minute -lt 30) {
    $now.Date.AddHours($now.Hour).AddMinutes(30)
} else {
    $nextHour
}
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
        Name = 'TikTokShopOrdersHourly'
        Script = 'scripts\collect-orders.mjs'
        Arguments = '--incremental --lookback-minutes=1440'
        Trigger = New-ScheduledTaskTrigger `
            -Once `
            -At $nextHour.AddMinutes(2) `
            -RepetitionInterval (New-TimeSpan -Hours 1) `
            -ErrorAction Stop
        Limit = New-TimeSpan -Minutes 30
        Description = 'Collect TikTok Shop SG order and order-line updates every hour.'
    },
    [pscustomobject]@{
        Name = 'TikTokShopTrackingHourly'
        Script = 'scripts\collect-tracking.mjs'
        Arguments = ''
        Trigger = New-ScheduledTaskTrigger `
            -Once `
            -At $nextHour.AddMinutes(6) `
            -RepetitionInterval (New-TimeSpan -Hours 1) `
            -ErrorAction Stop
        Limit = New-TimeSpan -Minutes 30
        Description = 'Collect due TikTok Shop SG tracking updates every hour.'
    },
    [pscustomobject]@{
        Name = 'TikTokShopAfterSalesHourly'
        Script = 'scripts\collect-after-sales.mjs'
        Arguments = ''
        Trigger = New-ScheduledTaskTrigger `
            -Once `
            -At $nextHour.AddMinutes(10) `
            -RepetitionInterval (New-TimeSpan -Hours 1) `
            -ErrorAction Stop
        Limit = New-TimeSpan -Minutes 30
        Description = 'Collect TikTok Shop SG returns and refunds every hour.'
    },
    [pscustomobject]@{
        Name = 'TikTokShopProductsDaily'
        Script = 'scripts\collect-products.mjs'
        Arguments = ''
        Trigger = New-ScheduledTaskTrigger -Daily -At $now.Date.AddMinutes(30) -ErrorAction Stop
        Limit = New-TimeSpan -Hours 2
        Description = 'Collect TikTok Shop SG products, SKUs and inventory every day.'
    },
    [pscustomobject]@{
        Name = 'TikTokShopPackagesDaily'
        Script = 'scripts\collect-packages.mjs'
        Arguments = '--mode=auto'
        Trigger = New-ScheduledTaskTrigger -Daily -At $now.Date.AddMinutes(50) -ErrorAction Stop
        Limit = New-TimeSpan -Hours 4
        Description = 'Collect TikTok Shop SG fulfillment packages daily with automatic reconciliation.'
    },
    [pscustomobject]@{
        Name = 'TikTokAdsOfficialRecovery30m'
        Script = 'scripts\verify-tiktok-ads-official-recovery.mjs'
        Arguments = '--run --only-failures'
        Trigger = New-ScheduledTaskTrigger `
            -Once `
            -At $nextHour.AddMinutes(14) `
            -RepetitionInterval (New-TimeSpan -Minutes 30) `
            -ErrorAction Stop
        Limit = New-TimeSpan -Minutes 15
        Description = 'Retry only currently failed official TikTok Ads read-only tools without changing collection freshness.'
    },
    [pscustomobject]@{
        Name = 'TikTokAdsOfficialIncrementalReports30m'
        Script = 'scripts\collect-tiktok-ads-official-incremental.mjs'
        Arguments = '--profile=reports'
        Trigger = New-ScheduledTaskTrigger `
            -Once `
            -At $nextHalfHour `
            -RepetitionInterval (New-TimeSpan -Minutes 30) `
            -ErrorAction Stop
        Limit = New-TimeSpan -Minutes 15
        Description = 'Collect official read-only TikTok Ads reports with rolling reconciliation and safe watermarks every 30 minutes.'
    },
    [pscustomobject]@{
        Name = 'TikTokAdsOfficialIncrementalMetadataDaily'
        Script = 'scripts\collect-tiktok-ads-official-incremental.mjs'
        Arguments = '--profile=metadata'
        Trigger = New-ScheduledTaskTrigger -Daily -At $now.Date.AddHours(1).AddMinutes(5) -ErrorAction Stop
        Limit = New-TimeSpan -Minutes 15
        Description = 'Refresh official TikTok Ads advertiser, store and GMV Max store metadata daily.'
    },
    [pscustomobject]@{
        Name = 'TikTokAdsOfficialIncrementalEntitiesDaily'
        Script = 'scripts\collect-tiktok-ads-official-incremental.mjs'
        Arguments = '--profile=entities'
        Trigger = New-ScheduledTaskTrigger -Daily -At $now.Date.AddHours(1).AddMinutes(20) -ErrorAction Stop
        Limit = New-TimeSpan -Minutes 30
        Description = 'Refresh official read-only TikTok Ads campaigns, ad groups and ads daily.'
    },
    [pscustomobject]@{
        Name = 'TikTokAdsOfficialIncrementalIdentityWeekly'
        Script = 'scripts\collect-tiktok-ads-official-incremental.mjs'
        Arguments = '--profile=identity'
        Trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Sunday -At $now.Date.AddHours(2).AddMinutes(10) -ErrorAction Stop
        Limit = New-TimeSpan -Hours 4
        Description = 'Refresh the official TikTok Ads identity video inventory weekly without shortening successful identity expiry.'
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
        Description = 'Run read-only WMS snapshot, detail, reconciliation, freshness, integrity and work-order maintenance every 15 minutes.'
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
        Description = 'Route received signals, recover and dispatch approved work, and project operations cases once a minute.'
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

$legacyOrders = Get-ScheduledTask -TaskName 'TikTokShopOrderUpdates' -ErrorAction SilentlyContinue
if ($null -ne $legacyOrders) {
    Disable-ScheduledTask -TaskName 'TikTokShopOrderUpdates' -ErrorAction Stop | Out-Null
}

$registered = @(Get-ScheduledTask -TaskName 'TikTokShopMaintenance15m','TikTokShopOrdersHourly','TikTokShopTrackingHourly','TikTokShopAfterSalesHourly','TikTokShopProductsDaily','TikTokShopPackagesDaily','TikTokAdsOfficialRecovery30m','TikTokAdsOfficialIncrementalReports30m','TikTokAdsOfficialIncrementalMetadataDaily','TikTokAdsOfficialIncrementalEntitiesDaily','TikTokAdsOfficialIncrementalIdentityWeekly','TikTokParquetExportDaily','TikTokWmsMaintain15m','TikTokControlPlaneWorker1m','TikTokControlPlaneOperatorApi','TikTokSystemAutoPublish15m' -ErrorAction Stop)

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
    legacy_order_task = if ($null -ne $legacyOrders) {
        (Get-ScheduledTask -TaskName 'TikTokShopOrderUpdates' -ErrorAction Stop).State.ToString()
    } else {
        'missing'
    }
    tasks = $summary
} | ConvertTo-Json -Depth 5
