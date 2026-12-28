param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[a-z0-9][a-z0-9-]{1,62}$')]
    [string]$Name,

    [Parameter(Mandatory = $true)]
    [string]$SecretRoot
)

$ErrorView = 'ConciseView'
Add-Type -AssemblyName System.Security.Cryptography.ProtectedData -ErrorAction Stop

$plain = [Console]::In.ReadToEnd()
if ([string]::IsNullOrWhiteSpace($plain)) {
    [Console]::Error.WriteLine('No secret data received on stdin.')
    exit 2
}

$root = [IO.Path]::GetFullPath($SecretRoot)
if (-not (Test-Path -LiteralPath $root -PathType Container)) {
    New-Item -ItemType Directory -Path $root -Force -ErrorAction Stop | Out-Null
}

$plainBytes = [Text.Encoding]::UTF8.GetBytes($plain.TrimEnd("`r", "`n"))
try {
    $cipher = [Security.Cryptography.ProtectedData]::Protect(
        $plainBytes,
        $null,
        [Security.Cryptography.DataProtectionScope]::CurrentUser
    )
}
finally {
    [Array]::Clear($plainBytes, 0, $plainBytes.Length)
}

$target = Join-Path $root "$Name.dpapi"
if (Test-Path -LiteralPath $target -PathType Leaf) {
    $historyDir = Join-Path $root "history/$Name"
    New-Item -ItemType Directory -Path $historyDir -Force -ErrorAction Stop | Out-Null
    $stamp = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH-mm-ss-fffZ')
    Copy-Item -LiteralPath $target -Destination (Join-Path $historyDir "$stamp.dpapi") -ErrorAction Stop
}

$temp = Join-Path $root (".$Name." + [Guid]::NewGuid().ToString('N') + ".tmp")
try {
    [IO.File]::WriteAllBytes($temp, $cipher)
    Move-Item -LiteralPath $temp -Destination $target -Force -ErrorAction Stop
    $item = Get-Item -LiteralPath $target -Force -ErrorAction Stop
    $item.Attributes = $item.Attributes -bor [IO.FileAttributes]::Hidden
}
finally {
    if (Test-Path -LiteralPath $temp) {
        Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue
    }
}
