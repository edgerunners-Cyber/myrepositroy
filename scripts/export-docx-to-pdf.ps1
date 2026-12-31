param(
    [Parameter(Mandatory = $true)]
    [string]$InputPath,

    [Parameter(Mandatory = $true)]
    [string]$OutputPath
)

$ErrorView = 'ConciseView'
$inputFull = [IO.Path]::GetFullPath($InputPath)
$outputFull = [IO.Path]::GetFullPath($OutputPath)

if (-not (Test-Path -LiteralPath $inputFull -PathType Leaf)) {
    throw "DOCX input missing: $inputFull"
}
if ([IO.Path]::GetExtension($inputFull).ToLowerInvariant() -ne '.docx') {
    throw "Input must be a .docx file: $inputFull"
}
if ([IO.Path]::GetExtension($outputFull).ToLowerInvariant() -ne '.pdf') {
    throw "Output must be a .pdf file: $outputFull"
}

$outputDirectory = Split-Path -Parent $outputFull
if ($outputDirectory) {
    New-Item -ItemType Directory -Path $outputDirectory -Force -ErrorAction Stop | Out-Null
}
$temporaryOutput = "$outputFull.$PID.tmp.pdf"

$word = $null
$document = $null
try {
    $word = New-Object -ComObject Word.Application -ErrorAction Stop
    $word.Visible = $false
    $word.DisplayAlerts = 0
    $word.AutomationSecurity = 3
    $document = $word.Documents.Open(
        $inputFull,
        $false,
        $true,
        $false
    )
    $document.ExportAsFixedFormat(
        $temporaryOutput,
        17,
        $false,
        0,
        0,
        1,
        1,
        0,
        $true,
        $true,
        1,
        $true,
        $true,
        $false
    )
} finally {
    if ($null -ne $document) {
        try { $document.Close($false) } catch {}
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($document)
    }
    if ($null -ne $word) {
        try { $word.Quit() } catch {}
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($word)
    }
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
}

if (-not (Test-Path -LiteralPath $temporaryOutput -PathType Leaf)) {
    throw "Word did not produce the PDF: $temporaryOutput"
}
$item = Get-Item -LiteralPath $temporaryOutput -ErrorAction Stop
if ($item.Length -le 0) {
    Remove-Item -LiteralPath $temporaryOutput -Force -ErrorAction SilentlyContinue
    throw "Word produced an empty PDF: $outputFull"
}
Move-Item -LiteralPath $temporaryOutput -Destination $outputFull -Force -ErrorAction Stop
$final = Get-Item -LiteralPath $outputFull -ErrorAction Stop
[pscustomobject]@{
    ok = $true
    pdfPath = $outputFull
    bytes = $final.Length
} | ConvertTo-Json -Compress
