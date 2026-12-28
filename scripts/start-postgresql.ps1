param(
    [string]$ToolsRoot = 'D:\codex\tools\postgresql-18.7\pgsql',
    [string]$PlatformRoot = 'D:\codex\app-data\tiktok-shop-platform'
)

$ErrorView = 'ConciseView'
$pgCtl = Join-Path $ToolsRoot 'bin\pg_ctl.exe'
$dataRoot = Join-Path $PlatformRoot 'postgres'
$logRoot = Join-Path $PlatformRoot 'logs'
$logFile = Join-Path $logRoot 'postgresql.log'

if (-not (Test-Path -LiteralPath $pgCtl -PathType Leaf)) {
    throw "pg_ctl missing: $pgCtl"
}
if (-not (Test-Path -LiteralPath $dataRoot -PathType Container)) {
    throw "PostgreSQL data directory missing: $dataRoot"
}
if (-not (Test-Path -LiteralPath $logRoot -PathType Container)) {
    New-Item -ItemType Directory -Path $logRoot -Force -ErrorAction Stop | Out-Null
}

& $pgCtl status -D $dataRoot
if ($LASTEXITCODE -eq 0) {
    exit 0
}

& $pgCtl start -D $dataRoot -l $logFile -w -t 30
if ($LASTEXITCODE -ne 0) {
    throw "pg_ctl start failed with exit code $LASTEXITCODE"
}

& $pgCtl status -D $dataRoot
if ($LASTEXITCODE -ne 0) {
    throw "PostgreSQL health check failed with exit code $LASTEXITCODE"
}
