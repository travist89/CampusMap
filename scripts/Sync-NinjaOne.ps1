<#
.SYNOPSIS
    Triggers a live NinjaOne API v2 sync against the running Campus Map server.

.DESCRIPTION
    Configure your NinjaOne API v2 Client ID & Client Secret once inside the web app
    (Import & Sync -> NinjaOne API v2), then run this script manually or via Windows Task Scheduler
    every 15-60 minutes so logged-in users and online status stay automatically up to date.

.EXAMPLE
    .\Sync-NinjaOne.ps1 -ServerUrl "http://localhost:5150"
#>
[CmdletBinding()]
param(
    [string]$ServerUrl = "http://localhost:5150",
    [ValidateSet("merge", "replace")]
    [string]$Mode = "replace"
)

$ErrorActionPreference = "Stop"
$uri = "$($ServerUrl.TrimEnd('/'))/api/ninja/sync?mode=$Mode"
Write-Host "Triggering NinjaOne API sync at $uri ..." -ForegroundColor Cyan

$resp = Invoke-RestMethod -Uri $uri -Method Post
Write-Host "NinjaOne sync succeeded: Imported=$($resp.importedCount), Updated=$($resp.updatedCount), Removed=$($resp.removedCount), RemovedFromMap=$($resp.removedFromMapCount), Relocated=$($resp.relocatedCount), Total=$($resp.totalCount)" -ForegroundColor Green
