#!/usr/bin/env pwsh
#Requires -Version 7.0

$ErrorActionPreference = 'Stop'
$Root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))

Push-Location $Root
try {
    Write-Host 'prepare-release: running automated tests...'
    & npm test
    if ($LASTEXITCODE -ne 0) {
        throw "npm test failed with exit code $LASTEXITCODE"
    }

    Write-Host 'prepare-release: packaging Chrome and Firefox...'
    & (Join-Path $PSScriptRoot 'package-release.ps1')
    if ($LASTEXITCODE -ne 0) {
        throw "package-release.ps1 failed with exit code $LASTEXITCODE"
    }

    Write-Host 'prepare-release: completed successfully.'
}
finally {
    Pop-Location
}
