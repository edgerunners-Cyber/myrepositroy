param(
    [string]$Login = 'owner',
    [string]$DisplayName = '系统维护员'
)

$ErrorView = 'ConciseView'
$projectRoot = 'D:\codex\projects\tiktok-shop-data-platform'
$scriptPath = Join-Path $projectRoot 'scripts\workbench-admin.mjs'
$nodeCommand = Get-Command node -ErrorAction Stop

if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
    throw "Workbench admin entry missing: $scriptPath"
}

$secure = Read-Host '请输入管理员密码（至少12位，输入不回显）' -AsSecureString
$confirm = Read-Host '请再次输入管理员密码' -AsSecureString
$first = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
$second = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($confirm)
$password = $null
$confirmation = $null
try {
    $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($first)
    $confirmation = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($second)
    if ($password -cne $confirmation) {
        throw '两次输入的密码不一致'
    }
    $env:WORKBENCH_BOOTSTRAP_PASSWORD = $password
    & $nodeCommand.Source $scriptPath bootstrap-owner `
        "--login=$Login" `
        "--display-name=$DisplayName"
    if ($LASTEXITCODE -ne 0) {
        throw "Workbench owner bootstrap failed with exit code $LASTEXITCODE"
    }
} finally {
    Remove-Item Env:WORKBENCH_BOOTSTRAP_PASSWORD -ErrorAction SilentlyContinue
    if ($first) {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($first)
    }
    if ($second) {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($second)
    }
    $password = $null
    $confirmation = $null
}
