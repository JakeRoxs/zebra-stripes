#!/usr/bin/env pwsh
#Requires -Version 7.0

[CmdletBinding()]
param(
    [Parameter(Mandatory, Position = 0)]
    [ValidateSet('chrome', 'firefox', 'build-both', 'verify', 'bump-and-build', 'test', 'package', 'prepare')]
    [string]$Action,

    [Parameter(Position = 1)]
    [ValidateSet('patch', 'minor', 'major')]
    [string]$Bump = ''
)

$ErrorActionPreference = 'Stop'
$Root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
Push-Location $Root
try {
    switch ($Action) {
        'chrome' {
            Write-Host 'vscode-task: building Chrome dev extension...'
            & node scripts/build.js
        }
        'firefox' {
            Write-Host 'vscode-task: building Firefox dev extension...'
            & node scripts/build.js --target firefox
        }
        'build-both' {
            Write-Host 'vscode-task: building and verifying both dev extensions...'
            & node scripts/dev-workflow.js build
        }
        'verify' {
            Write-Host 'vscode-task: verifying dev build versions...'
            & node scripts/dev-workflow.js verify
        }
        'bump-and-build' {
            if (-not $Bump) {
                throw 'Choose patch, minor, or major for the version bump.'
            }
            Write-Host "vscode-task: bumping $Bump and rebuilding both dev extensions..."
            & node scripts/dev-workflow.js bump-and-build $Bump
        }
        'test' {
            Write-Host 'vscode-task: running automated tests...'
            & npm test
        }
        'package' {
            Write-Host 'vscode-task: packaging release ZIPs...'
            & (Join-Path $PSScriptRoot 'package-release.ps1')
        }
        'prepare' {
            & (Join-Path $PSScriptRoot 'prepare-release.ps1')
        }
    }

    if ($LASTEXITCODE -ne 0) {
        throw "Action '$Action' failed with exit code $LASTEXITCODE"
    }
    Write-Host "vscode-task: action '$Action' completed."
}
finally {
    Pop-Location
}
