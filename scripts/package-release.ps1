#!/usr/bin/env pwsh
#Requires -Version 7.0

<#
.SYNOPSIS
    Dependency-free local release packaging for the Zebra Stripes extension.

.DESCRIPTION
    Runs the existing npm build commands for both browser targets, then zips
    each staged payload plus the repository LICENSE into
    dist/release/zebra-stripes-<target>-<version>.zip.

    No external dependencies: the npm builds are the only build steps, and
    compression uses the approved .NET System.IO.Compression classes. The
    script works on Windows (PowerShell 7) and on GitHub Actions ubuntu
    runners without any tool installation.

    Version contract: the version in manifest.json is authoritative and must
    equal package.json. An optional -Tag v<version> must match that version
    exactly; a mismatch fails before any build or write happens.

    Output safety: dist/release is inspected like the build's validateTarget
    gate (no symlink/junction, must resolve inside the repository root).
    Replacement of an existing archive is exact-path only, never a broad
    delete. The staged payload is re-checked against the fixed allowlist
    after the npm builds so only the exact runtime payload is zipped.

    The archives are unsigned, unpacked extension payloads. No store or
    signing metadata is produced.

.USAGE
    pwsh -NoProfile -File ./scripts/package-release.ps1
    pwsh -NoProfile -File ./scripts/package-release.ps1 -Tag v0.2.5
#>

[CmdletBinding()]
param(
    [Parameter()]
    [string]$Tag = ''
)

$ErrorActionPreference = 'Stop'

function Fail {
    param([Parameter(Mandatory)][string]$Message)
    [Console]::Error.WriteLine("package-release: $Message")
    exit 1
}

# ---------------------------------------------------------------------------
# Repository root
# ---------------------------------------------------------------------------

$Root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))

function Read-JsonFile {
    param([Parameter(Mandatory)][string]$Path)
    try {
        $raw = Get-Content -Raw -LiteralPath $Path -Encoding utf8
        return ($raw | ConvertFrom-Json)
    }
    catch {
        Fail "${Path}: could not be read or parsed ($($_.Exception.Message))"
    }
}

$manifestPath = Join-Path $Root 'manifest.json'
$packagePath = Join-Path $Root 'package.json'
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    Fail "manifest.json not found at the repository root ($Root)"
}
if (-not (Test-Path -LiteralPath $packagePath -PathType Leaf)) {
    Fail "package.json not found at the repository root ($Root)"
}

$manifest = Read-JsonFile $manifestPath
$pkg = Read-JsonFile $packagePath

$version = [string]$manifest.version
if (-not $version) { Fail 'manifest.json: missing version' }
if ($version -notmatch '^\d+(\.\d+)*$') {
    Fail "manifest.json: version '$version' is not a dotted numeric version"
}
if ([string]$pkg.version -ne $version) {
    Fail "package.json version '$($pkg.version)' does not match manifest.json version '$version'"
}

# Tag check happens before any build or write.
if ($Tag) {
    $expectedTag = "v$version"
    if ($Tag -cne $expectedTag) {
        Fail "-Tag '$Tag' does not match manifest.json/package.json version '$version' (expected '$expectedTag')"
    }
}

Write-Output "package-release: version $version"

# ---------------------------------------------------------------------------
# Output safety: dist/release must be a plain directory inside the repository
# ---------------------------------------------------------------------------

$ReleaseDir = Join-Path (Join-Path $Root 'dist') 'release'

function Assert-SafeReleaseDir {
    $full = [System.IO.Path]::GetFullPath($ReleaseDir)
    $rootPrefix = $Root + [System.IO.Path]::DirectorySeparatorChar
    if (-not $full.StartsWith($rootPrefix, [System.StringComparison]::Ordinal)) {
        Fail "release output escapes the repository root: $full"
    }
    $distParent = Split-Path $full -Parent
    foreach ($p in @($full, $distParent)) {
        if (Test-Path -LiteralPath $p) {
            $item = Get-Item -LiteralPath $p -Force
            if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
                Fail "release output is a symlink or junction: $p"
            }
        }
    }
    if (-not (Test-Path -LiteralPath $full)) {
        New-Item -ItemType Directory -Path $full -Force | Out-Null
    }
}

# ---------------------------------------------------------------------------
# Existing npm builds
# ---------------------------------------------------------------------------

if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    Fail 'npm was not found on PATH; install Node.js (>= 24) before packaging'
}

function Invoke-NpmBuild {
    param([Parameter(Mandatory)][string]$ScriptName)
    Write-Output "package-release: npm run $ScriptName"
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    Push-Location $Root
    try {
        $output = & npm run $ScriptName 2>&1
        $code = $LASTEXITCODE
    }
    finally {
        Pop-Location
        $ErrorActionPreference = $previous
    }
    foreach ($line in $output) { Write-Output $line }
    if ($code -ne 0) { Fail "npm run $ScriptName failed with exit code $code" }
}

# ---------------------------------------------------------------------------
# Staged payload verification (fixed allowlist from scripts/lib)
# ---------------------------------------------------------------------------

$ExpectedStaged = @(
    'manifest.json'
    'shared/config.js'
    'content.js'
    'content.css'
    'popup.html'
    'popup.js'
    'popup.css'
    'icons/zebra-stripes16.png'
    'icons/zebra-stripes32.png'
    'icons/zebra-stripes48.png'
    'icons/zebra-stripes128.png'
)

function Get-StagedFiles {
    param([Parameter(Mandatory)][string]$Dir)
    Get-ChildItem -LiteralPath $Dir -Recurse -File -Force | ForEach-Object {
        $_.FullName.Substring($Dir.Length + 1) -replace '\\', '/'
    }
}

function Assert-StagedPayload {
    param([Parameter(Mandatory)][string]$Dir)
    $actual = @(Get-StagedFiles $Dir | Sort-Object)
    $expected = @($ExpectedStaged | Sort-Object)
    if (($actual -join '|') -cne ($expected -join '|')) {
        Fail "dist payload drift for $Dir; expected [$($expected -join ', ')] got [$($actual -join ', ')]"
    }
}

# ---------------------------------------------------------------------------
# Archive creation (approved .NET compression, no external dependencies)
# ---------------------------------------------------------------------------

Add-Type -AssemblyName System.IO.Compression.FileSystem

function New-ReleaseZip {
    param(
        [Parameter(Mandatory)][string]$ZipPath,
        [Parameter(Mandatory)][string]$StagedDir
    )

    # Replace only the exact target archive; never a broad delete.
    if (Test-Path -LiteralPath $ZipPath) {
        $item = Get-Item -LiteralPath $ZipPath -Force
        if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
            Fail "release archive is a symlink or junction: $ZipPath"
        }
        Remove-Item -LiteralPath $ZipPath -Force
    }

    $license = Join-Path $Root 'LICENSE'
    if (-not (Test-Path -LiteralPath $license -PathType Leaf)) {
        Fail 'LICENSE is missing from the repository root; it is required at the archive root'
    }

    $zip = [System.IO.Compression.ZipFile]::Open($ZipPath, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($file in Get-ChildItem -LiteralPath $StagedDir -Recurse -File -Force) {
            $rel = $file.FullName.Substring($StagedDir.Length + 1) -replace '\\', '/'
            [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $file.FullName, $rel) | Out-Null
        }
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $license, 'LICENSE') | Out-Null
    }
    finally {
        $zip.Dispose()
    }
}

# ---------------------------------------------------------------------------
# Main flow
# ---------------------------------------------------------------------------

Assert-SafeReleaseDir
Invoke-NpmBuild 'build'
Invoke-NpmBuild 'build:firefox'

foreach ($target in @('chrome', 'firefox')) {
    $stagedDir = Join-Path (Join-Path $Root 'dist') $target
    Assert-StagedPayload $stagedDir
    $zipPath = Join-Path $ReleaseDir "zebra-stripes-${target}-${version}.zip"
    New-ReleaseZip $zipPath $stagedDir
}

foreach ($target in @('chrome', 'firefox')) {
    $zipPath = Join-Path $ReleaseDir "zebra-stripes-${target}-${version}.zip"
    $size = (Get-Item -LiteralPath $zipPath).Length
    Write-Output "package-release: wrote $([System.IO.Path]::GetFileName($zipPath)) ($size bytes)"
}
Write-Output "package-release: packaged $version for chrome and firefox"
exit 0
