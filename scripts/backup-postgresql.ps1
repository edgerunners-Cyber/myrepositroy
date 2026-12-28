param(
    [string]$Database = 'tiktok_shop_platform',
    [string]$Port = '55432',
    [string]$ToolsRoot = 'D:\codex\tools\postgresql-18.7\pgsql',
    [string]$PlatformRoot = 'D:\codex\app-data\tiktok-shop-platform',
    [string]$ProjectRoot = 'D:\codex\projects\tiktok-shop-data-platform'
)

$ErrorView = 'ConciseView'
Add-Type -AssemblyName System.Security.Cryptography.ProtectedData -ErrorAction Stop

$vaultPath = Join-Path $ProjectRoot '.secrets\postgresql\postgres-superuser.dpapi'
$pgDump = Join-Path $ToolsRoot 'bin\pg_dump.exe'
$backupRoot = Join-Path $PlatformRoot 'backups\postgresql'

if (-not (Test-Path -LiteralPath $vaultPath -PathType Leaf)) {
    throw "PostgreSQL credential vault missing: $vaultPath"
}
if (-not (Test-Path -LiteralPath $pgDump -PathType Leaf)) {
    throw "pg_dump missing: $pgDump"
}
if (-not (Test-Path -LiteralPath $backupRoot -PathType Container)) {
    New-Item -ItemType Directory -Path $backupRoot -Force -ErrorAction Stop | Out-Null
}

$timestamp = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ')
$backupName = "${Database}-${timestamp}.dump"
$manifestName = "${Database}-${timestamp}.json"
$backupPath = Join-Path $backupRoot $backupName
$manifestPath = Join-Path $backupRoot $manifestName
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

    & $pgDump -Fc -Z 6 -h 127.0.0.1 -p $Port -U postgres -d $Database -f $backupPath
    if ($LASTEXITCODE -ne 0) {
        throw "pg_dump failed with exit code $LASTEXITCODE"
    }
    $backup = Get-Item -LiteralPath $backupPath -ErrorAction Stop
    if ($backup.Length -le 0) {
        throw 'pg_dump produced an empty backup'
    }
    $sha256 = (Get-FileHash -LiteralPath $backupPath -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
    $manifest = [ordered]@{
        database = $Database
        createdAtUtc = [DateTime]::UtcNow.ToString('o')
        file = $backupName
        bytes = $backup.Length
        sha256 = $sha256
        format = 'postgresql-custom'
        compressionLevel = 6
    }
    $manifest | ConvertTo-Json -Compress |
        Set-Content -LiteralPath $manifestPath -Encoding utf8NoBOM -ErrorAction Stop
    [pscustomobject]@{
        ok = $true
        file = $backupPath
        bytes = $backup.Length
        sha256 = $sha256
    } | ConvertTo-Json -Compress
}
finally {
    Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
    if ($cipher) {
        [Array]::Clear($cipher, 0, $cipher.Length)
    }
}
