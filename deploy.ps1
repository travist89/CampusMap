<#
.SYNOPSIS
    Publishes CampusMap and deploys it safely to an IIS folder without touching saved data/.

.DESCRIPTION
    Builds a clean Release publish into a local staging folder, verifies that no data/ directory
    is included, brings the IIS app offline via app_offline.htm so file locks release cleanly,
    mirrors the application files with robocopy (/MIR /XD data /XF app_offline.htm), and removes
    app_offline.htm in a finally block so the site always comes back online.

    All server paths and URLs are passed as parameters or environment variables so this script
    stays clean and safe to commit to GitHub.

.PARAMETER TargetPath
    Destination IIS site directory (local path or UNC share).
    Can also be supplied via the CAMPUSMAP_DEPLOY_PATH environment variable.

.PARAMETER Configuration
    Build configuration passed to dotnet publish. Defaults to Release.

.PARAMETER PublishDir
    Optional custom staging output directory. Defaults to .\.publish-staging (cleaned after deploy).

.PARAMETER HealthUrl
    Optional health-check URL polled after deployment completes (for example http://iis-server:8081/api/health).
    Can also be supplied via the CAMPUSMAP_HEALTH_URL environment variable.

.PARAMETER IisServer
    Optional remote IIS server name for stopping/starting AppPoolName via WinRM (Invoke-Command).
    Leave empty to manage the App Pool locally. Can also be supplied via CAMPUSMAP_IIS_SERVER.

.PARAMETER AppPoolName
    Optional IIS App Pool name to stop cleanly before robocopy and restart afterward (guaranteed in finally).
    Can also be supplied via CAMPUSMAP_APP_POOL.

.PARAMETER ShutdownWaitSeconds
    Initial seconds to wait after placing app_offline.htm before checking file locks. Defaults to 2.

.PARAMETER MaxLockWaitSeconds
    Maximum additional seconds to poll CampusMap.dll until IIS releases the lock. Defaults to 35.

.PARAMETER SkipBuild
    Skip dotnet publish and deploy from an existing PublishDir.

.PARAMETER WhatIfDeploy
    Dry-run mode: publishes (unless -SkipBuild) and previews robocopy changes with /L without modifying TargetPath.

.PARAMETER ForceInitialDeploy
    Allow deploying into a non-empty folder that does not yet contain CampusMap.dll or web.config.

.EXAMPLE
    .\deploy.ps1 -TargetPath "\\iis-server\c$\inetpub\CampusMap" -HealthUrl "http://iis-server:8081/api/health"

.EXAMPLE
    .\deploy.ps1 -TargetPath "C:\inetpub\CampusMap" -WhatIfDeploy
#>
[CmdletBinding()]
param(
    [string]$TargetPath = $env:CAMPUSMAP_DEPLOY_PATH,
    [string]$Configuration = "Release",
    [string]$PublishDir = "",
    [string]$HealthUrl = $env:CAMPUSMAP_HEALTH_URL,
    [string]$IisServer = $env:CAMPUSMAP_IIS_SERVER,
    [string]$AppPoolName = $env:CAMPUSMAP_APP_POOL,
    [int]$ShutdownWaitSeconds = 2,
    [int]$MaxLockWaitSeconds = 35,
    [switch]$SkipBuild,
    [switch]$WhatIfDeploy,
    [switch]$ForceInitialDeploy
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($TargetPath)) {
    Write-Host "TargetPath is required. Pass -TargetPath or set CAMPUSMAP_DEPLOY_PATH." -ForegroundColor Red
    Write-Host ""
    Write-Host "Examples:" -ForegroundColor Yellow
    Write-Host '  .\deploy.ps1 -TargetPath "\\iis-server\c$\inetpub\CampusMap" -HealthUrl "http://iis-server:8081/api/health"'
    Write-Host '  .\deploy.ps1 -TargetPath "C:\inetpub\CampusMap" -WhatIfDeploy'
    exit 1
}

if (-not (Test-Path -LiteralPath $TargetPath -PathType Container)) {
    Write-Host "Target directory does not exist or is unreachable: $TargetPath" -ForegroundColor Red
    exit 1
}

# Safety guard: ensure TargetPath is actually the CampusMap app root (or an empty folder)
# so robocopy /MIR can never wipe a nested app/ folder and its saved data/ directory.
$hasRootDll = Test-Path -LiteralPath (Join-Path $TargetPath "CampusMap.dll") -PathType Leaf
$hasRootWebConfig = Test-Path -LiteralPath (Join-Path $TargetPath "web.config") -PathType Leaf
$isEmptyTarget = @(Get-ChildItem -LiteralPath $TargetPath -Force -ErrorAction SilentlyContinue).Count -eq 0

if (-not $hasRootDll -and -not $hasRootWebConfig -and -not $isEmptyTarget -and -not $ForceInitialDeploy) {
    $nestedCandidates = @(
        Get-ChildItem -LiteralPath $TargetPath -Directory -ErrorAction SilentlyContinue |
            Where-Object {
                (Test-Path -LiteralPath (Join-Path $_.FullName "CampusMap.dll") -PathType Leaf) -or
                (Test-Path -LiteralPath (Join-Path $_.FullName "web.config") -PathType Leaf)
            }
    )

    Write-Host "Safety abort: TargetPath does not appear to be the CampusMap app root (missing CampusMap.dll and web.config): $TargetPath" -ForegroundColor Red
    if ($nestedCandidates.Count -gt 0) {
        Write-Host "Detected possible CampusMap app root inside a subfolder:" -ForegroundColor Yellow
        foreach ($cand in $nestedCandidates) {
            Write-Host "  -> $($cand.FullName)" -ForegroundColor Yellow
        }
    }
    Write-Host "Aborting so robocopy /MIR cannot delete unrelated folders or a nested data/ directory." -ForegroundColor Red
    Write-Host "Pass -ForceInitialDeploy only for an intentional first-time deploy into a non-empty folder." -ForegroundColor Yellow
    exit 1
}

$useDefaultStaging = [string]::IsNullOrWhiteSpace($PublishDir)
if ($useDefaultStaging) {
    $PublishDir = Join-Path $PSScriptRoot ".publish-staging"
}

$projectPath = Join-Path $PSScriptRoot "CampusMap.csproj"
$appOfflinePath = Join-Path $TargetPath "app_offline.htm"
$appOfflineCreated = $false
$appPoolStopped = $false

$stopAppPoolBlock = {
    param([string]$PoolName)
    Import-Module WebAdministration -ErrorAction Stop
    $state = (Get-WebAppPoolState -Name $PoolName -ErrorAction Stop).Value
    if ($state -ne "Stopped") {
        Stop-WebAppPool -Name $PoolName -ErrorAction Stop
    }

    $pattern = '-ap\s+"' + [regex]::Escape($PoolName) + '"'
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
        $poolState = (Get-WebAppPoolState -Name $PoolName -ErrorAction SilentlyContinue).Value
        $procs = @(Get-CimInstance Win32_Process -Filter "Name='w3wp.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -match $pattern })
        if ($poolState -eq "Stopped" -and $procs.Count -eq 0) {
            return "stopped"
        }
        Start-Sleep -Milliseconds 500
    }

    $hanging = @(Get-CimInstance Win32_Process -Filter "Name='w3wp.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match $pattern })
    if ($hanging.Count -gt 0) {
        foreach ($p in $hanging) {
            Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
        }
        Start-Sleep -Seconds 1
        return "force-stopped"
    }
    return "stopped"
}

$startAppPoolBlock = {
    param([string]$PoolName)
    Import-Module WebAdministration -ErrorAction Stop
    $state = (Get-WebAppPoolState -Name $PoolName -ErrorAction Stop).Value
    if ($state -ne "Started") {
        Start-WebAppPool -Name $PoolName -ErrorAction Stop
    }
}

try {
    # 1. Publish application into staging folder (aborts before touching IIS if build fails)
    if (-not $SkipBuild) {
        if (-not (Test-Path -LiteralPath $projectPath -PathType Leaf)) {
            throw "Project file not found: $projectPath"
        }

        if (Test-Path -LiteralPath $PublishDir) {
            Remove-Item -LiteralPath $PublishDir -Recurse -Force
        }

        Write-Host "Publishing CampusMap ($Configuration) to $PublishDir ..." -ForegroundColor Cyan
        & dotnet publish $projectPath -c $Configuration -o $PublishDir
        if ($LASTEXITCODE -ne 0) {
            throw "dotnet publish failed with exit code $LASTEXITCODE. Deployment aborted; IIS target was not touched."
        }
    }
    elseif (-not (Test-Path -LiteralPath $PublishDir -PathType Container)) {
        throw "PublishDir does not exist for -SkipBuild: $PublishDir"
    }

    # 2. Safety check: never allow a data/ folder inside the staging payload
    $stagingDataDir = Join-Path $PublishDir "data"
    if (Test-Path -LiteralPath $stagingDataDir) {
        throw "Safety abort: staging folder contains a 'data' directory ($stagingDataDir). Remove it before deploying."
    }

    # 3. Preview-only mode
    if ($WhatIfDeploy) {
        Write-Host "Previewing deploy (WhatIfDeploy) -> $TargetPath (excluding data/ and app_offline.htm) ..." -ForegroundColor Yellow
        & robocopy $PublishDir $TargetPath /MIR /XD data /XF app_offline.htm /L /NP /NDL
        $rc = $LASTEXITCODE
        if ($rc -ge 8) {
            throw "robocopy preview failed with exit code $rc."
        }
        Write-Host "Preview completed cleanly (robocopy exit code $rc). No files were modified." -ForegroundColor Green
        exit 0
    }

    # 4. Drop app_offline.htm so IIS / AspNetCoreModuleV2 releases locks cleanly
    $offlineHtml = @"
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="refresh" content="5" />
  <title>CampusMap — Updating</title>
  <style>
    body { font-family: "Segoe UI", sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 28px 34px; text-align: center; max-width: 420px; }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 0; color: #cbd5e1; font-size: 14px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h1>CampusMap is updating</h1>
    <p>A quick maintenance update is in progress. This page will automatically reload in a few seconds.</p>
  </div>
</body>
</html>
"@

    Write-Host "Placing app_offline.htm in $TargetPath ..." -ForegroundColor Cyan
    Set-Content -LiteralPath $appOfflinePath -Value $offlineHtml -Encoding UTF8
    $appOfflineCreated = $true

    if (-not [string]::IsNullOrWhiteSpace($AppPoolName)) {
        $targetLabel = if ([string]::IsNullOrWhiteSpace($IisServer)) { "local IIS" } else { $IisServer }
        Write-Host "Stopping IIS App Pool '$AppPoolName' on $targetLabel ..." -ForegroundColor Cyan
        $appPoolStopped = $true
        if ([string]::IsNullOrWhiteSpace($IisServer)) {
            $stopResult = & $stopAppPoolBlock -PoolName $AppPoolName
        }
        else {
            $stopResult = Invoke-Command -ComputerName $IisServer -ScriptBlock $stopAppPoolBlock -ArgumentList $AppPoolName -ErrorAction Stop
        }
        if ($stopResult -eq "force-stopped") {
            Write-Host "App Pool '$AppPoolName' worker did not exit within 15s and was force-stopped." -ForegroundColor Yellow
        }
        else {
            Write-Host "App Pool '$AppPoolName' stopped cleanly." -ForegroundColor Green
        }
    }

    if ($ShutdownWaitSeconds -gt 0) {
        Write-Host "Waiting $ShutdownWaitSeconds second(s) for IIS to release file locks..." -ForegroundColor Cyan
        Start-Sleep -Seconds $ShutdownWaitSeconds
    }

    # Actively wait for CampusMap.dll to unlock (e.g. while IIS drains open SSE connections)
    $targetDll = Join-Path $TargetPath "CampusMap.dll"
    if ((Test-Path -LiteralPath $targetDll -PathType Leaf) -and $MaxLockWaitSeconds -gt 0) {
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $unlocked = $false
        $reportedWait = $false
        while ($sw.Elapsed.TotalSeconds -lt $MaxLockWaitSeconds) {
            try {
                $fs = [System.IO.File]::Open($targetDll, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
                $fs.Close()
                $fs.Dispose()
                $unlocked = $true
                break
            }
            catch [System.IO.IOException] {
                if (-not $reportedWait) {
                    Write-Host "Waiting up to ${MaxLockWaitSeconds}s for IIS to unlock CampusMap.dll..." -ForegroundColor Yellow
                    $reportedWait = $true
                }
                Start-Sleep -Milliseconds 500
            }
        }
        $sw.Stop()
        $elapsed = [math]::Round($sw.Elapsed.TotalSeconds, 1)
        if ($unlocked) {
            Write-Host "IIS released CampusMap.dll after ${elapsed}s." -ForegroundColor Green
        }
        else {
            Write-Warning "CampusMap.dll is still locked after ${MaxLockWaitSeconds}s (check if an IIS App Pool or process is still running)."
        }
    }

    # 5. Mirror code files while strictly preserving data/ and keeping app_offline.htm until copy finishes
    Write-Host "Syncing published files to $TargetPath (preserving data/) ..." -ForegroundColor Cyan
    & robocopy $PublishDir $TargetPath /MIR /XD data /XF app_offline.htm /R:5 /W:2 /NP /NDL
    $rc = $LASTEXITCODE
    if ($rc -ge 8) {
        throw "robocopy failed with exit code $rc."
    }

    Write-Host "File sync complete (robocopy exit code $rc)." -ForegroundColor Green
}
finally {
    # Always remove app_offline.htm so IIS brings CampusMap back online
    if ($appOfflineCreated -and (Test-Path -LiteralPath $appOfflinePath)) {
        Write-Host "Removing app_offline.htm to bring site back online..." -ForegroundColor Cyan
        Remove-Item -LiteralPath $appOfflinePath -Force -ErrorAction SilentlyContinue
    }

    # Always restart the IIS App Pool if we stopped it
    if ($appPoolStopped -and -not [string]::IsNullOrWhiteSpace($AppPoolName)) {
        try {
            $targetLabel = if ([string]::IsNullOrWhiteSpace($IisServer)) { "local IIS" } else { $IisServer }
            Write-Host "Starting IIS App Pool '$AppPoolName' on $targetLabel ..." -ForegroundColor Cyan
            if ([string]::IsNullOrWhiteSpace($IisServer)) {
                & $startAppPoolBlock -PoolName $AppPoolName
            }
            else {
                Invoke-Command -ComputerName $IisServer -ScriptBlock $startAppPoolBlock -ArgumentList $AppPoolName -ErrorAction Stop
            }
            Write-Host "App Pool '$AppPoolName' started." -ForegroundColor Green
        }
        catch {
            Write-Warning "Failed to restart IIS App Pool '$AppPoolName': $($_.Exception.Message)"
        }
    }

    # Clean up default staging directory
    if ($useDefaultStaging -and (Test-Path -LiteralPath $PublishDir)) {
        Remove-Item -LiteralPath $PublishDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# 6. Optional health probe
if (-not [string]::IsNullOrWhiteSpace($HealthUrl)) {
    Write-Host "Checking health endpoint: $HealthUrl ..." -ForegroundColor Cyan
    $deadline = (Get-Date).AddSeconds(15)
    $healthy = $false
    while ((Get-Date) -lt $deadline) {
        try {
            $resp = Invoke-RestMethod -Uri $HealthUrl -Method Get -TimeoutSec 5
            if ($resp.status -eq "ok") {
                $healthy = $true
                break
            }
        }
        catch {
            Start-Sleep -Seconds 2
        }
    }

    if ($healthy) {
        Write-Host "Health check passed! CampusMap is online." -ForegroundColor Green
    }
    else {
        Write-Warning "Health check did not return ok within 15 seconds: $HealthUrl"
        exit 1
    }
}
