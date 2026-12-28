param(
    [string]$PlatformRoot = 'D:\codex\app-data\tiktok-shop-platform',
    [string]$BackupRoot = 'D:\codex\app-data\tiktok-shop-platform\backups\objects'
)

$ErrorView = 'ConciseView'
$sourceObjects = Join-Path $PlatformRoot 'objects\sha256'
$sourceManifests = Join-Path $PlatformRoot 'manifests\responses'

foreach ($source in @($sourceObjects, $sourceManifests)) {
    if (-not (Test-Path -LiteralPath $source -PathType Container)) {
        throw "Object backup source missing: $source"
    }
}

$resolvedBackupRoot = [IO.Path]::GetFullPath($BackupRoot)
$resolvedPlatformRoot = [IO.Path]::GetFullPath($PlatformRoot)
if (-not $resolvedBackupRoot.StartsWith(
        "$resolvedPlatformRoot\",
        [StringComparison]::OrdinalIgnoreCase
    )) {
    throw "BackupRoot must stay under PlatformRoot: $resolvedBackupRoot"
}

[void](New-Item -ItemType Directory -Path $resolvedBackupRoot -Force -ErrorAction Stop)
$timestamp = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ')
$backupPath = Join-Path $resolvedBackupRoot "object-store-$timestamp"
$manifestPath = "$backupPath.manifest.json"

if (Test-Path -LiteralPath $backupPath) {
    throw "Backup already exists: $backupPath"
}

$robocopyPath = Join-Path $env:SystemRoot 'System32\robocopy.exe'
if (-not (Test-Path -LiteralPath $robocopyPath -PathType Leaf)) {
    throw "System robocopy.exe missing: $robocopyPath"
}

$objectFiles = @(Get-ChildItem -LiteralPath $sourceObjects -File -Recurse -ErrorAction Stop)
$manifestFiles = @(Get-ChildItem -LiteralPath $sourceManifests -File -Recurse -ErrorAction Stop)
$objectBytes = ($objectFiles | Measure-Object -Property Length -Sum).Sum
$manifestBytes = ($manifestFiles | Measure-Object -Property Length -Sum).Sum

try {
    [void](New-Item -ItemType Directory -Path $backupPath -Force -ErrorAction Stop)
    $objectBackupPath = Join-Path $backupPath 'objects\sha256'
    $manifestBackupPath = Join-Path $backupPath 'manifests\responses'
    & $robocopyPath $sourceObjects $objectBackupPath `
        /E /COPY:DAT /DCOPY:DAT /R:1 /W:1 /MT:32 /NFL /NDL /NP /NJH /NJS
    if ($LASTEXITCODE -ge 8) {
        throw "robocopy.exe failed to back up objects with exit code $LASTEXITCODE"
    }
    & $robocopyPath $sourceManifests $manifestBackupPath `
        /E /COPY:DAT /DCOPY:DAT /R:1 /W:1 /MT:32 /NFL /NDL /NP /NJH /NJS
    if ($LASTEXITCODE -ge 8) {
        throw "robocopy.exe failed to back up response manifests with exit code $LASTEXITCODE"
    }

    $objectFilesAfter = @(Get-ChildItem -LiteralPath $sourceObjects -File -Recurse -ErrorAction Stop)
    $manifestFilesAfter = @(Get-ChildItem -LiteralPath $sourceManifests -File -Recurse -ErrorAction Stop)
    if ($objectFilesAfter.Count -ne $objectFiles.Count -or
        $manifestFilesAfter.Count -ne $manifestFiles.Count) {
        throw 'Object store changed while backup was running; stop collectors and retry'
    }

    $restoredObjects = @(Get-ChildItem -LiteralPath $objectBackupPath -File -Recurse -ErrorAction Stop)
    $restoredManifests = @(Get-ChildItem -LiteralPath $manifestBackupPath -File -Recurse -ErrorAction Stop)
    if ($restoredObjects.Count -ne $objectFiles.Count -or
        $restoredManifests.Count -ne $manifestFiles.Count) {
        throw 'Object backup file count mismatch'
    }

    $manifest = [ordered]@{
        manifest_version = 2
        artifact_type = 'directory'
        created_at_utc = [DateTime]::UtcNow.ToString('o')
        archive = Split-Path -Leaf $backupPath
        archive_bytes = [int64]($objectBytes + $manifestBytes)
        object_files = $objectFiles.Count
        object_bytes = [int64]$objectBytes
        response_manifest_files = $manifestFiles.Count
        response_manifest_bytes = [int64]$manifestBytes
        verification_scope = 'Every backed-up object body must hash to its filename SHA256.'
    }
    $manifestJson = $manifest | ConvertTo-Json -Depth 4
    [IO.File]::WriteAllText(
        $manifestPath,
        "$manifestJson`n",
        [Text.UTF8Encoding]::new($false)
    )
    $manifest | ConvertTo-Json -Compress
    exit 0
}
catch {
    if (Test-Path -LiteralPath $backupPath) {
        Remove-Item -LiteralPath $backupPath -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $manifestPath -PathType Leaf) {
        Remove-Item -LiteralPath $manifestPath -Force -ErrorAction SilentlyContinue
    }
    throw
}
