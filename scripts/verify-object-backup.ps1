param(
    [Parameter(Mandatory = $true)]
    [string]$BackupFile,
    [string]$PlatformRoot = 'D:\codex\app-data\tiktok-shop-platform'
)

$ErrorView = 'ConciseView'
$archivePath = (Resolve-Path -LiteralPath $BackupFile -ErrorAction Stop).Path
$siblingManifestPath = "$archivePath.manifest.json"
$embeddedManifestPath = Join-Path $archivePath 'backup-manifest.json'
if (Test-Path -LiteralPath $siblingManifestPath -PathType Leaf) {
    $manifestPath = $siblingManifestPath
}
elseif (Test-Path -LiteralPath $embeddedManifestPath -PathType Leaf) {
    $manifestPath = $embeddedManifestPath
}
else {
    throw "Object backup manifest missing: $siblingManifestPath or $embeddedManifestPath"
}
$manifest = Get-Content -LiteralPath $manifestPath -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
$archive = Get-Item -LiteralPath $archivePath -ErrorAction Stop
if ($manifest.archive -ne [IO.Path]::GetFileName($archivePath)) {
    throw "Object backup manifest archive name mismatch: $manifestPath"
}
$isDirectorySnapshot = $manifest.artifact_type -eq 'directory'
if ($isDirectorySnapshot) {
    if (-not $archive.PSIsContainer) {
        throw "Object directory backup missing: $archivePath"
    }
    $nodePath = 'D:\workbuddy\node\node.exe'
    if (-not (Test-Path -LiteralPath $nodePath -PathType Leaf)) {
        $nodeCommand = Get-Command -Name node.exe -ErrorAction Stop
        $nodePath = $nodeCommand.Source
    }
    & $nodePath (Join-Path $PSScriptRoot 'verify-object-backup.mjs') --backup $archivePath
    exit $LASTEXITCODE
}
else {
    $archiveHash = Get-FileHash -LiteralPath $archivePath -Algorithm SHA256 -ErrorAction Stop
    if ($archive.Length -ne $manifest.archive_bytes) {
        throw "Object backup byte size mismatch"
    }
    if ($archiveHash.Hash.ToLowerInvariant() -ne $manifest.archive_sha256) {
        throw "Object backup SHA256 mismatch"
    }
}

$runtimeRoot = [IO.Path]::GetFullPath((Join-Path $PlatformRoot 'runtime'))
$drillRoot = [IO.Path]::GetFullPath(
    (Join-Path $runtimeRoot "object-restore-drills\$([Guid]::NewGuid().ToString('N'))")
)
if (-not $drillRoot.StartsWith(
        "$runtimeRoot\",
        [StringComparison]::OrdinalIgnoreCase
    )) {
    throw "Restore drill path escaped runtime root: $drillRoot"
}

try {
    $restoreRoot = $drillRoot
    if ($isDirectorySnapshot) {
        $restoreRoot = $archivePath
    }
    else {
        [void](New-Item -ItemType Directory -Path $drillRoot -Force -ErrorAction Stop)
        if ([IO.Path]::GetExtension($archivePath) -ieq '.tar') {
            $tarPath = Join-Path $env:SystemRoot 'System32\tar.exe'
            if (-not (Test-Path -LiteralPath $tarPath -PathType Leaf)) {
                throw "System tar.exe missing: $tarPath"
            }
            & $tarPath -x -f $archivePath -C $drillRoot
            if ($LASTEXITCODE -ne 0) {
                throw "tar.exe failed to restore object backup with exit code $LASTEXITCODE"
            }
        }
        else {
            Expand-Archive -LiteralPath $archivePath -DestinationPath $drillRoot -ErrorAction Stop
        }
    }
    $objectsRoot = Join-Path $restoreRoot 'objects\sha256'
    $manifestsRoot = Join-Path $restoreRoot 'manifests\responses'
    if (-not (Test-Path -LiteralPath $objectsRoot -PathType Container)) {
        throw "Restored object directory missing"
    }
    if (-not (Test-Path -LiteralPath $manifestsRoot -PathType Container)) {
        throw "Restored response-manifest directory missing"
    }

    $objectFiles = @(
        Get-ChildItem -LiteralPath $objectsRoot -File -Recurse -Filter '*.body' -ErrorAction Stop
    )
    $manifestFiles = @(
        Get-ChildItem -LiteralPath $manifestsRoot -File -Recurse -Filter '*.json' -ErrorAction Stop
    )
    $verifiedObjects = 0
    $hashFailures = 0
    $totalObjectBytes = [int64]0
    $sha256 = [Security.Cryptography.SHA256]::Create()
    foreach ($file in $objectFiles) {
        $expectedHash = [IO.Path]::GetFileNameWithoutExtension($file.Name).ToLowerInvariant()
        $stream = [IO.File]::OpenRead($file.FullName)
        try {
            $actualHash = [Convert]::ToHexString($sha256.ComputeHash($stream)).ToLowerInvariant()
        }
        finally {
            $stream.Dispose()
        }
        if ($actualHash -eq $expectedHash) {
            $verifiedObjects += 1
            $totalObjectBytes += $file.Length
        }
        else {
            $hashFailures += 1
        }
    }
    $sha256.Dispose()

    $ok = (
        $hashFailures -eq 0 -and
        $objectFiles.Count -eq $manifest.object_files -and
        $totalObjectBytes -eq $manifest.object_bytes -and
        $manifestFiles.Count -eq $manifest.response_manifest_files
    )
    [ordered]@{
        ok = $ok
        artifact_type = if ($isDirectorySnapshot) { 'directory' } else { 'archive' }
        archive_sha256 = if ($isDirectorySnapshot) { $null } else { $archiveHash.Hash.ToLowerInvariant() }
        objects_restored = $objectFiles.Count
        objects_verified = $verifiedObjects
        object_hash_failures = $hashFailures
        object_bytes = $totalObjectBytes
        response_manifests_restored = $manifestFiles.Count
    } | ConvertTo-Json -Compress
    if (-not $ok) {
        exit 1
    }
}
finally {
    if (Test-Path -LiteralPath $drillRoot) {
        Remove-Item -LiteralPath $drillRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}
