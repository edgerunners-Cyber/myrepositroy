$ErrorView = 'ConciseView'

$nodeExecutable = 'D:\workbuddy\node\node.exe'
$entryPoint = Join-Path $PSScriptRoot 'collect-orders.mjs'

if (-not (Test-Path -LiteralPath $nodeExecutable -PathType Leaf)) {
    throw "Node executable missing: $nodeExecutable"
}
if (-not (Test-Path -LiteralPath $entryPoint -PathType Leaf)) {
    throw "Order collector missing: $entryPoint"
}

& $nodeExecutable $entryPoint --incremental --lookback-minutes=1440
exit $LASTEXITCODE
