param(
    [string]$ToolsRoot = 'D:\codex\tools\postgresql-18.7\pgsql',
    [string]$PlatformRoot = 'D:\codex\app-data\tiktok-shop-platform',
    [string]$ProjectRoot = 'D:\codex\projects\tiktok-shop-data-platform',
    [int]$Port = 55432
)

$ErrorView = 'ConciseView'
Add-Type -AssemblyName System.Security.Cryptography.ProtectedData -ErrorAction Stop

$bin = Join-Path $ToolsRoot 'bin'
$initdb = Join-Path $bin 'initdb.exe'
$dataRoot = Join-Path $PlatformRoot 'postgres'
$vaultRoot = Join-Path $ProjectRoot '.secrets\postgresql'
$vaultPath = Join-Path $vaultRoot 'postgres-superuser.dpapi'

if (-not (Test-Path -LiteralPath $initdb -PathType Leaf)) {
    throw "initdb missing: $initdb"
}
if ((Test-Path -LiteralPath $dataRoot) -or (Test-Path -LiteralPath $vaultPath)) {
    throw 'PostgreSQL initialization already exists or is incomplete. Refusing to overwrite it.'
}

$runtimeRoot = Join-Path $PlatformRoot 'runtime'
New-Item -ItemType Directory -Path $runtimeRoot -Force -ErrorAction Stop | Out-Null
New-Item -ItemType Directory -Path $vaultRoot -Force -ErrorAction Stop | Out-Null

$randomBytes = [byte[]]::new(32)
[Security.Cryptography.RandomNumberGenerator]::Fill($randomBytes)
$password = [Convert]::ToBase64String($randomBytes).TrimEnd('=').Replace('+', 'A').Replace('/', 'B')
[Array]::Clear($randomBytes, 0, $randomBytes.Length)

$plainBytes = [Text.Encoding]::UTF8.GetBytes($password)
$cipher = $null
$passwordFile = Join-Path $runtimeRoot ('.initdb-' + [Guid]::NewGuid().ToString('N') + '.tmp')
try {
    $cipher = [Security.Cryptography.ProtectedData]::Protect(
        $plainBytes,
        $null,
        [Security.Cryptography.DataProtectionScope]::CurrentUser
    )
    [IO.File]::WriteAllBytes($vaultPath, $cipher)
    (Get-Item -LiteralPath $vaultPath -Force -ErrorAction Stop).Attributes =
        (Get-Item -LiteralPath $vaultPath -Force -ErrorAction Stop).Attributes -bor
        [IO.FileAttributes]::Hidden

    [IO.File]::WriteAllText($passwordFile, "$password`n", [Text.UTF8Encoding]::new($false))
    & $initdb `
        --pgdata=$dataRoot `
        --username=postgres `
        --pwfile=$passwordFile `
        --auth-host=scram-sha-256 `
        --auth-local=scram-sha-256 `
        --encoding=UTF8 `
        --locale=C
    if ($LASTEXITCODE -ne 0) {
        throw "initdb failed with exit code $LASTEXITCODE"
    }
}
finally {
    [Array]::Clear($plainBytes, 0, $plainBytes.Length)
    if ($cipher) {
        [Array]::Clear($cipher, 0, $cipher.Length)
    }
    if (Test-Path -LiteralPath $passwordFile -PathType Leaf) {
        Remove-Item -LiteralPath $passwordFile -Force -ErrorAction SilentlyContinue
    }
}

$configPath = Join-Path $dataRoot 'postgresql.conf'
$settings = @(
    ''
    '# TikTok Shop platform managed settings'
    "listen_addresses = '127.0.0.1'"
    "port = $Port"
    "timezone = 'UTC'"
    "log_timezone = 'UTC'"
    'password_encryption = scram-sha-256'
)
Add-Content -LiteralPath $configPath -Value $settings -Encoding utf8 -ErrorAction Stop

[pscustomobject]@{
    dataRoot = $dataRoot
    port = $Port
    vaultPath = $vaultPath
    initialized = $true
} | ConvertTo-Json -Compress
