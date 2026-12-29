param(
    [string]$PlatformRoot = 'D:\codex\app-data\tiktok-shop-platform',
    [string]$BackupRoot = 'D:\codex\app-data\tiktok-shop-platform\backups\objects',
    [ValidateRange(1, 720)]
    [int]$StaleStagingHours = 24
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
$staleBefore = [DateTime]::UtcNow.AddHours(-$StaleStagingHours)
foreach ($staging in @(
    Get-ChildItem -LiteralPath $resolvedBackupRoot -Directory -Force `
        -Filter '.staging-object-store-*' -ErrorAction SilentlyContinue
)) {
    if ($staging.LastWriteTimeUtc -ge $staleBefore) {
        continue
    }
    $resolvedStaging = [IO.Path]::GetFullPath($staging.FullName)
    if (-not $resolvedStaging.StartsWith(
            "$resolvedBackupRoot\",
            [StringComparison]::OrdinalIgnoreCase
        )) {
        throw "Stale staging path escaped backup root: $resolvedStaging"
    }
    Remove-Item -LiteralPath $resolvedStaging -Recurse -Force -ErrorAction Stop
}

$stagingPath = Join-Path $resolvedBackupRoot ".staging-object-store-$timestamp"
$backupPath = Join-Path $resolvedBackupRoot "object-store-$timestamp"
$manifestPath = "$backupPath.manifest.json"
$manifestTempPath = "$manifestPath.tmp-$PID"
$internalManifestPath = Join-Path $stagingPath 'backup-manifest.json'

if ((Test-Path -LiteralPath $stagingPath) -or
    (Test-Path -LiteralPath $backupPath) -or
    (Test-Path -LiteralPath $manifestPath)) {
    throw "Backup already exists: $backupPath"
}

$robocopyPath = Join-Path $env:SystemRoot 'System32\robocopy.exe'
if (-not (Test-Path -LiteralPath $robocopyPath -PathType Leaf)) {
    throw "System robocopy.exe missing: $robocopyPath"
}

$sourceObjectFilesAtStart = @(Get-ChildItem -LiteralPath $sourceObjects -File -Recurse -ErrorAction Stop)
$sourceManifestFilesAtStart = @(Get-ChildItem -LiteralPath $sourceManifests -File -Recurse -ErrorAction Stop)
$sourceObjectBytesAtStart = [int64](($sourceObjectFilesAtStart | Measure-Object -Property Length -Sum).Sum)
$sourceManifestBytesAtStart = [int64](($sourceManifestFilesAtStart | Measure-Object -Property Length -Sum).Sum)
$promoted = $false

try {
    [void](New-Item -ItemType Directory -Path $stagingPath -Force -ErrorAction Stop)
    $objectBackupPath = Join-Path $stagingPath 'objects\sha256'
    $manifestBackupPath = Join-Path $stagingPath 'manifests\responses'
    & $robocopyPath $sourceManifests $manifestBackupPath `
        /E /COPY:DAT /DCOPY:DAT /R:1 /W:1 /MT:32 /NFL /NDL /NP /NJH /NJS
    if ($LASTEXITCODE -ge 8) {
        throw "robocopy.exe failed to back up response manifests with exit code $LASTEXITCODE"
    }
    & $robocopyPath $sourceObjects $objectBackupPath `
        /E /COPY:DAT /DCOPY:DAT /R:1 /W:1 /MT:32 /NFL /NDL /NP /NJH /NJS
    if ($LASTEXITCODE -ge 8) {
        throw "robocopy.exe failed to back up objects with exit code $LASTEXITCODE"
    }

    $sourceObjectFilesAtEnd = @(Get-ChildItem -LiteralPath $sourceObjects -File -Recurse -ErrorAction Stop)
    $sourceManifestFilesAtEnd = @(Get-ChildItem -LiteralPath $sourceManifests -File -Recurse -ErrorAction Stop)
    $sourceObjectBytesAtEnd = [int64](($sourceObjectFilesAtEnd | Measure-Object -Property Length -Sum).Sum)
    $sourceManifestBytesAtEnd = [int64](($sourceManifestFilesAtEnd | Measure-Object -Property Length -Sum).Sum)
    if ($sourceObjectFilesAtEnd.Count -lt $sourceObjectFilesAtStart.Count -or
        $sourceManifestFilesAtEnd.Count -lt $sourceManifestFilesAtStart.Count -or
        $sourceObjectBytesAtEnd -lt $sourceObjectBytesAtStart -or
        $sourceManifestBytesAtEnd -lt $sourceManifestBytesAtStart) {
        throw 'Object store shrank while backup was running'
    }
    $sourceChanged = (
        $sourceObjectFilesAtEnd.Count -ne $sourceObjectFilesAtStart.Count -or
        $sourceManifestFilesAtEnd.Count -ne $sourceManifestFilesAtStart.Count -or
        $sourceObjectBytesAtEnd -ne $sourceObjectBytesAtStart -or
        $sourceManifestBytesAtEnd -ne $sourceManifestBytesAtStart
    )

    $restoredObjects = @(Get-ChildItem -LiteralPath $objectBackupPath -File -Recurse -ErrorAction Stop)
    $restoredManifests = @(Get-ChildItem -LiteralPath $manifestBackupPath -File -Recurse -ErrorAction Stop)
    $restoredObjectBytes = [int64](($restoredObjects | Measure-Object -Property Length -Sum).Sum)
    $restoredManifestBytes = [int64](($restoredManifests | Measure-Object -Property Length -Sum).Sum)
    if ($restoredObjects.Count -lt $sourceObjectFilesAtStart.Count -or
        $restoredManifests.Count -lt $sourceManifestFilesAtStart.Count -or
        $restoredObjectBytes -lt $sourceObjectBytesAtStart -or
        $restoredManifestBytes -lt $sourceManifestBytesAtStart) {
        throw 'Object backup is smaller than the initial source snapshot'
    }

    $manifest = [ordered]@{
        manifest_version = 2
        artifact_type = 'directory'
        created_at_utc = [DateTime]::UtcNow.ToString('o')
        archive = Split-Path -Leaf $backupPath
        archive_bytes = [int64]($restoredObjectBytes + $restoredManifestBytes)
        object_files = $restoredObjects.Count
        object_bytes = $restoredObjectBytes
        response_manifest_files = $restoredManifests.Count
        response_manifest_bytes = $restoredManifestBytes
        source_object_files_at_start = $sourceObjectFilesAtStart.Count
        source_object_files_at_end = $sourceObjectFilesAtEnd.Count
        source_manifest_files_at_start = $sourceManifestFilesAtStart.Count
        source_manifest_files_at_end = $sourceManifestFilesAtEnd.Count
        source_changed_during_copy = $sourceChanged
        snapshot_policy = 'response_manifests_first_then_content_addressed_objects'
        verification_scope = 'Every backed-up object body must hash to its filename SHA256.'
    }
    $manifestJson = $manifest | ConvertTo-Json -Depth 4
    [IO.File]::WriteAllText(
        $internalManifestPath,
        "$manifestJson`n",
        [Text.UTF8Encoding]::new($false)
    )
    if (-not (Test-Path -LiteralPath $internalManifestPath -PathType Leaf)) {
        throw 'Embedded backup manifest was not written'
    }

    [IO.Directory]::Move($stagingPath, $backupPath)
    $promoted = $true

    [IO.File]::WriteAllText(
        $manifestTempPath,
        "$manifestJson`n",
        [Text.UTF8Encoding]::new($false)
    )
    [IO.File]::Move($manifestTempPath, $manifestPath)
    $manifest | ConvertTo-Json -Compress
    exit 0
}
catch {
    if (-not $promoted -and (Test-Path -LiteralPath $stagingPath)) {
        Remove-Item -LiteralPath $stagingPath -Recurse -Force -ErrorAction SilentlyContinue
    }
    throw
}
finally {
    if (Test-Path -LiteralPath $manifestTempPath -PathType Leaf) {
        Remove-Item -LiteralPath $manifestTempPath -Force -ErrorAction SilentlyContinue
    }
}
