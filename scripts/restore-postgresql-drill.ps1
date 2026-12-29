param(
    [Parameter(Mandatory = $true)]
    [string]$BackupFile,
    [string]$Port = '55432',
    [string]$ToolsRoot = 'D:\codex\tools\postgresql-18.7\pgsql',
    [string]$ProjectRoot = 'D:\codex\projects\tiktok-shop-data-platform'
)

$ErrorView = 'ConciseView'
Add-Type -AssemblyName System.Security.Cryptography.ProtectedData -ErrorAction Stop
$startedAtUtc = [DateTime]::UtcNow

$vaultPath = Join-Path $ProjectRoot '.secrets\postgresql\postgres-superuser.dpapi'
$psql = Join-Path $ToolsRoot 'bin\psql.exe'
$createdb = Join-Path $ToolsRoot 'bin\createdb.exe'
$dropdb = Join-Path $ToolsRoot 'bin\dropdb.exe'
$pgRestore = Join-Path $ToolsRoot 'bin\pg_restore.exe'
$sourceDatabase = 'tiktok_shop_platform'
$targetDatabase = "tiktok_shop_restore_drill_$([DateTime]::UtcNow.ToString('yyyyMMddTHHmmss'))_$PID".ToLowerInvariant()

foreach ($tool in @($vaultPath, $psql, $createdb, $dropdb, $pgRestore)) {
    if (-not (Test-Path -LiteralPath $tool -PathType Leaf)) {
        throw "PostgreSQL restore dependency missing: $tool"
    }
}
if ($targetDatabase -notmatch '^tiktok_shop_restore_drill_[a-z0-9_]+$') {
    throw "Invalid restore drill database name: $targetDatabase"
}
if ($targetDatabase -eq $sourceDatabase) {
    throw 'Restore drill must not target the source database'
}

$resolvedBackup = (Resolve-Path -LiteralPath $BackupFile -ErrorAction Stop).Path
$backup = Get-Item -LiteralPath $resolvedBackup -ErrorAction Stop
$backupDirectory = Split-Path -Parent $resolvedBackup
$backupStem = [IO.Path]::GetFileNameWithoutExtension($backup.Name)
$manifestPath = Join-Path $backupDirectory "$backupStem.json"
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    throw "PostgreSQL backup manifest missing: $manifestPath"
}
$manifest = Get-Content -LiteralPath $manifestPath -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
$actualHash = (Get-FileHash -LiteralPath $resolvedBackup -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
if ($backup.Length -ne $manifest.bytes -or $actualHash -ne $manifest.sha256) {
    throw "PostgreSQL backup does not match manifest: $resolvedBackup"
}

$cipher = [IO.File]::ReadAllBytes($vaultPath)
$plain = $null
$createdTarget = $false
try {
    $plainBytes = [Security.Cryptography.ProtectedData]::Unprotect(
        $cipher,
        $null,
        [Security.Cryptography.DataProtectionScope]::CurrentUser
    )
    try {
        $plain = [Text.Encoding]::UTF8.GetString($plainBytes)
    }
    finally {
        [Array]::Clear($plainBytes, 0, $plainBytes.Length)
    }
    $env:PGPASSWORD = $plain

    $exists = & $psql -X -h 127.0.0.1 -p $Port -U postgres -d postgres -Atc `
        "SELECT 1 FROM pg_database WHERE datname = '$targetDatabase'"
    if ($LASTEXITCODE -ne 0) {
        throw "Restore target existence check failed with exit code $LASTEXITCODE"
    }
    if (($exists | Out-String).Trim() -eq '1') {
        throw "Restore drill target already exists: $targetDatabase"
    }

    & $createdb -h 127.0.0.1 -p $Port -U postgres -E UTF8 -T template0 $targetDatabase
    if ($LASTEXITCODE -ne 0) {
        throw "Restore drill database creation failed with exit code $LASTEXITCODE"
    }
    $createdTarget = $true

    & $pgRestore --exit-on-error --no-owner --no-privileges `
        -h 127.0.0.1 -p $Port -U postgres -d $targetDatabase $resolvedBackup
    if ($LASTEXITCODE -ne 0) {
        throw "pg_restore failed with exit code $LASTEXITCODE"
    }

    $countQuery = @'
SELECT json_build_object(
  'schema_migrations', (SELECT count(*)::int FROM meta.schema_migration),
  'product_versions', (SELECT count(*)::int FROM core.product_snapshot),
  'sku_versions', (SELECT count(*)::int FROM core.product_sku_snapshot),
  'inventory_versions', (SELECT count(*)::int FROM core.product_inventory_snapshot),
  'order_versions', (SELECT count(*)::int FROM core.order_snapshot),
  'line_item_versions', (SELECT count(*)::int FROM core.order_line_item_snapshot),
  'package_versions', (SELECT count(*)::int FROM core.order_package_snapshot),
  'finance_statement_versions', (SELECT count(*)::int FROM core.finance_statement_snapshot),
  'finance_transaction_versions', (SELECT count(*)::int FROM core.finance_transaction_snapshot),
  'finance_unsettled_versions', (SELECT count(*)::int FROM core.finance_unsettled_transaction_snapshot),
  'finance_payment_versions', (SELECT count(*)::int FROM core.finance_payment_snapshot),
  'finance_statement_total_versions', (SELECT count(*)::int FROM core.finance_statement_total_snapshot),
  'finance_statement_transaction_versions', (SELECT count(*)::int FROM core.finance_statement_transaction_snapshot),
  'warehouse_versions', (SELECT count(*)::int FROM core.warehouse_snapshot),
  'return_versions', (SELECT count(*)::int FROM core.return_snapshot),
  'return_line_item_versions', (SELECT count(*)::int FROM core.return_line_item_snapshot),
  'fulfillment_package_versions', (SELECT count(*)::int FROM core.fulfillment_package_snapshot),
  'tracking_response_versions', (SELECT count(*)::int FROM core.order_tracking_snapshot),
  'tracking_event_versions', (SELECT count(*)::int FROM core.order_tracking_event_snapshot),
  'tracking_collection_states', (SELECT count(*)::int FROM core.order_tracking_collection_state)
)::text;
'@
    $countsJson = & $psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -p $Port -U postgres `
        -d $targetDatabase -Atc $countQuery
    if ($LASTEXITCODE -ne 0) {
        throw "Restored database count query failed with exit code $LASTEXITCODE"
    }
    $counts = ($countsJson | Out-String).Trim() | ConvertFrom-Json -ErrorAction Stop
    $ok = (
        $counts.schema_migrations -ge 9 -and
        $counts.product_versions -gt 0 -and
        $counts.sku_versions -gt 0 -and
        $counts.inventory_versions -gt 0 -and
        $counts.order_versions -gt 0 -and
        $counts.line_item_versions -gt 0 -and
        $counts.package_versions -gt 0 -and
        $counts.finance_statement_versions -gt 0 -and
        $counts.finance_transaction_versions -gt 0 -and
        $counts.finance_unsettled_versions -gt 0 -and
        $counts.finance_payment_versions -gt 0 -and
        $counts.finance_statement_total_versions -gt 0 -and
        $counts.finance_statement_transaction_versions -gt 0 -and
        $counts.warehouse_versions -gt 0 -and
        $counts.return_versions -gt 0 -and
        $counts.return_line_item_versions -gt 0 -and
        $counts.fulfillment_package_versions -gt 0 -and
        $counts.tracking_response_versions -gt 0 -and
        $counts.tracking_event_versions -gt 0 -and
        $counts.tracking_collection_states -gt 0
    )
    $restoreCompletedAtUtc = [DateTime]::UtcNow
    [ordered]@{
        ok = $ok
        manifest_verified = $true
        backup_file = $backup.Name
        backup_bytes = [int64]$backup.Length
        backup_sha256 = $actualHash
        restored_database = $targetDatabase
        started_at_utc = $startedAtUtc.ToString('o')
        restore_completed_at_utc = $restoreCompletedAtUtc.ToString('o')
        restore_elapsed_seconds = [math]::Round(
            ($restoreCompletedAtUtc - $startedAtUtc).TotalSeconds,
            3
        )
        counts = $counts
    } | ConvertTo-Json -Compress -Depth 4
    if (-not $ok) {
        throw 'Restored database is missing required data'
    }
}
finally {
    if ($createdTarget) {
        & $dropdb --if-exists -h 127.0.0.1 -p $Port -U postgres $targetDatabase
        if ($LASTEXITCODE -ne 0) {
            Write-Error "Failed to drop restore drill database ${targetDatabase}: exit $LASTEXITCODE" -ErrorAction Stop
        }
    }
    Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
    if ($cipher) {
        [Array]::Clear($cipher, 0, $cipher.Length)
    }
}
