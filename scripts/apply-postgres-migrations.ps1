param(
    [string]$Database = 'tiktok_shop_platform',
    [string]$Port = '55432',
    [string]$ToolsRoot = 'D:\codex\tools\postgresql-18.7\pgsql',
    [string]$ProjectRoot = 'D:\codex\projects\tiktok-shop-data-platform',
    [string]$Layer = '',
    [string]$Migration = ''
)

$ErrorView = 'ConciseView'
Add-Type -AssemblyName System.Security.Cryptography.ProtectedData -ErrorAction Stop
$requestedLayer = $Layer
$requestedMigration = $Migration

$vaultPath = Join-Path $ProjectRoot '.secrets\postgresql\postgres-superuser.dpapi'
$psql = Join-Path $ToolsRoot 'bin\psql.exe'
$createdb = Join-Path $ToolsRoot 'bin\createdb.exe'

if (-not (Test-Path -LiteralPath $vaultPath -PathType Leaf)) {
    throw "PostgreSQL credential vault missing: $vaultPath"
}
if (-not (Test-Path -LiteralPath $psql -PathType Leaf)) {
    throw "psql missing: $psql"
}

$cipher = [IO.File]::ReadAllBytes($vaultPath)
$plain = $null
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

    $exists = & $psql -X -h 127.0.0.1 -p $Port -U postgres -d postgres -Atc "SELECT 1 FROM pg_database WHERE datname = '$Database'"
    if ($LASTEXITCODE -ne 0) {
        throw "database check failed with exit code $LASTEXITCODE"
    }
    if (($exists | Out-String).Trim() -ne '1') {
        & $createdb -h 127.0.0.1 -p $Port -U postgres -E UTF8 -T template0 $Database
        if ($LASTEXITCODE -ne 0) {
            throw "createdb failed with exit code $LASTEXITCODE"
        }
    }

    $migrationRoots = @(
        [pscustomobject]@{
            layer = 'data_platform'
            path = Join-Path $ProjectRoot 'database\migrations'
        },
        [pscustomobject]@{
            layer = 'business_platform'
            path = Join-Path $ProjectRoot 'business-platform\migrations'
        },
        [pscustomobject]@{
            layer = 'tool_factory'
            path = Join-Path $ProjectRoot 'tool-factory\migrations'
        },
        [pscustomobject]@{
            layer = 'operations_platform'
            path = Join-Path $ProjectRoot 'operations-platform\migrations'
        },
        [pscustomobject]@{
            layer = 'intelligence_platform'
            path = Join-Path $ProjectRoot 'intelligence-platform\migrations'
        },
        [pscustomobject]@{
            layer = 'source_platform'
            path = Join-Path $ProjectRoot 'source-platform\migrations'
        },
        [pscustomobject]@{
            layer = 'scheduling_platform'
            path = Join-Path $ProjectRoot 'scheduling-platform\migrations'
        },
        [pscustomobject]@{
            layer = 'agent_platform'
            path = Join-Path $ProjectRoot 'agent-platform\migrations'
        },
        [pscustomobject]@{
            layer = 'collaboration_platform'
            path = Join-Path $ProjectRoot 'collaboration-platform\migrations'
        },
        [pscustomobject]@{
            layer = 'observability_platform'
            path = Join-Path $ProjectRoot 'observability-platform\migrations'
        },
        [pscustomobject]@{
            layer = 'workflow_platform'
            path = Join-Path $ProjectRoot 'workflow-platform\migrations'
        }
    )
    $migrations = @(
        $migrationRoots | ForEach-Object {
            $layer = $_.layer
            $root = $_.path
            if (-not (Test-Path -LiteralPath $root -PathType Container)) {
                throw "Migration directory missing: $root"
            }
            Get-ChildItem -LiteralPath $root -File -Filter '*.sql' |
                Sort-Object Name |
                ForEach-Object {
                    [pscustomobject]@{
                        layer = $layer
                        name = $_.Name
                        full_name = $_.FullName
                    }
                }
        }
    )
    $filterLayer = $requestedLayer
    $filterMigration = $requestedMigration
    if (-not [string]::IsNullOrWhiteSpace($filterLayer)) {
        $migrations = @($migrations | Where-Object { $_.layer -eq $filterLayer })
    }
    if (-not [string]::IsNullOrWhiteSpace($filterMigration)) {
        $migrations = @($migrations | Where-Object { $_.name -eq $filterMigration })
    }
    if ($migrations.Count -eq 0) {
        throw "No migration matched layer '$filterLayer' and migration '$filterMigration'"
    }
    $applied = @()
    $skipped = @()
    foreach ($pendingMigration in $migrations) {
        $fileStem = [IO.Path]::GetFileNameWithoutExtension(
            $pendingMigration.name
        )
        if ($fileStem -match '^[0-9a-z_]+$') {
            $alreadyApplied = & $psql -X -h 127.0.0.1 -p $Port `
                -U postgres -d $Database -Atc `
                "SELECT CASE WHEN to_regclass('meta.schema_migration') IS NULL THEN '0' ELSE COALESCE((SELECT '1' FROM meta.schema_migration WHERE version = '$fileStem' LIMIT 1), '0') END"
            if ($LASTEXITCODE -ne 0) {
                throw "applied migration check failed: $($pendingMigration.layer)/$($pendingMigration.name), exit code $LASTEXITCODE"
            }
            if (($alreadyApplied | Out-String).Trim() -eq '1') {
                $skipped += "$($pendingMigration.layer)/$($pendingMigration.name)"
                continue
            }
        }
        & $psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -p $Port -U postgres -d $Database -f $pendingMigration.full_name
        if ($LASTEXITCODE -ne 0) {
            throw "migration failed: $($pendingMigration.layer)/$($pendingMigration.name), exit code $LASTEXITCODE"
        }
        $applied += "$($pendingMigration.layer)/$($pendingMigration.name)"
    }

    [pscustomobject]@{
        database = $Database
        applied = $applied
        skipped = $skipped
        ok = $true
    } | ConvertTo-Json -Compress
}
finally {
    Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
    if ($cipher) {
        [Array]::Clear($cipher, 0, $cipher.Length)
    }
}
