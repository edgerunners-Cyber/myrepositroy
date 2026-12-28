$ErrorView = 'ConciseView'

$projectRoot = Split-Path -Parent $PSScriptRoot
$entryPoint = Join-Path $PSScriptRoot 'refresh-tokens.mjs'
$nodeExecutable = 'D:\workbuddy\node\node.exe'
$pwshExecutable = Join-Path $PSHOME 'pwsh.exe'

if (-not (Test-Path -LiteralPath $nodeExecutable -PathType Leaf)) {
    throw "Node executable missing: $nodeExecutable"
}
if (-not (Test-Path -LiteralPath $pwshExecutable -PathType Leaf)) {
    throw "PowerShell executable missing: $pwshExecutable"
}

$env:TIKTOK_SHOP_PWSH_PATH = $pwshExecutable
& $nodeExecutable $entryPoint
exit $LASTEXITCODE
