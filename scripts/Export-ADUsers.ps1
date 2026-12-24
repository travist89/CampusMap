<#
.SYNOPSIS
    Exports Active Directory users for the Interactive 2.5D Campus Map.

.DESCRIPTION
    Works on any domain-joined Windows PC:
    - Uses the RSAT ActiveDirectory module (Get-ADUser) if installed.
    - Automatically falls back to native .NET ADSI (DirectorySearcher) if RSAT is NOT installed.
    - Saves JSON (and optional CSV) and can optionally push directly into the running Campus Map server.

.EXAMPLE
    .\Export-ADUsers.ps1
    Exports enabled users to .\ad-users.json for drag-and-drop upload in the web UI.

.EXAMPLE
    .\Export-ADUsers.ps1 -PushUrl "http://localhost:5150/api/import/ad?mode=replace"
    Exports AD users and immediately syncs them into the running Campus Map web app (great for Task Scheduler!).

.EXAMPLE
    .\Export-ADUsers.ps1 -SearchBase "OU=Users,DC=example,DC=local" -IncludeDisabled
#>
[CmdletBinding()]
param(
    [string]$OutJson = ".\ad-users.json",
    [string]$OutCsv = "",
    [string]$SearchBase = "",
    [switch]$IncludeDisabled,
    [string]$PushUrl = ""
)

$ErrorActionPreference = "Stop"
$results = [System.Collections.Generic.List[object]]::new()

function Clean-ManagerCn([string]$dn) {
    if ([string]::IsNullOrWhiteSpace($dn)) { return "" }
    if ($dn -match '^CN=([^,]+)') { return $Matches[1] }
    return $dn
}

if (Get-Module -ListAvailable -Name ActiveDirectory) {
    Write-Host "Using RSAT ActiveDirectory module..." -ForegroundColor Cyan
    Import-Module ActiveDirectory

    $params = @{
        Filter     = if ($IncludeDisabled) { "*" } else { "Enabled -eq 'True'" }
        Properties = @("DisplayName", "Title", "Department", "Mail", "TelephoneNumber", "ipPhone", "Office", "Manager", "Enabled")
    }
    if (-not [string]::IsNullOrWhiteSpace($SearchBase)) {
        $params["SearchBase"] = $SearchBase
    }

    $adUsers = Get-ADUser @params
    foreach ($u in $adUsers) {
        if ([string]::IsNullOrWhiteSpace($u.SamAccountName)) { continue }
        $results.Add([PSCustomObject]@{
            samAccountName    = $u.SamAccountName
            userPrincipalName = $u.UserPrincipalName
            displayName       = if ($u.DisplayName) { $u.DisplayName } else { $u.Name }
            title             = [string]$u.Title
            department        = [string]$u.Department
            email             = [string]$u.Mail
            phone             = [string]$u.TelephoneNumber
            extension         = [string]$u.ipPhone
            office            = [string]$u.Office
            manager           = Clean-ManagerCn ([string]$u.Manager)
            enabled           = [bool]$u.Enabled
        })
    }
}
else {
    Write-Host "RSAT ActiveDirectory module not detected; using built-in Windows ADSI DirectorySearcher..." -ForegroundColor Yellow

    $root = if (-not [string]::IsNullOrWhiteSpace($SearchBase)) {
        New-Object System.DirectoryServices.DirectoryEntry("LDAP://$SearchBase")
    } else {
        New-Object System.DirectoryServices.DirectoryEntry
    }

    $searcher = New-Object System.DirectoryServices.DirectorySearcher($root)
    $searcher.PageSize = 1000
    $searcher.Filter = if ($IncludeDisabled) {
        "(&(objectCategory=person)(objectClass=user)(sAMAccountName=*))"
    } else {
        "(&(objectCategory=person)(objectClass=user)(sAMAccountName=*)(!(userAccountControl:1.2.840.113556.1.4.803:=2)))"
    }

    @(
        "samaccountname", "userprincipalname", "displayname", "cn", "title",
        "department", "mail", "telephonenumber", "ipphone", "physicaldeliveryofficename",
        "manager", "useraccountcontrol"
    ) | ForEach-Object { [void]$searcher.PropertiesToLoad.Add($_) }

    function Get-Prop($entry, [string]$name) {
        if ($entry.Properties[$name] -and $entry.Properties[$name].Count -gt 0) {
            return [string]$entry.Properties[$name][0]
        }
        return ""
    }

    $found = $searcher.FindAll()
    try {
        foreach ($entry in $found) {
            $sam = Get-Prop $entry "samaccountname"
            if ([string]::IsNullOrWhiteSpace($sam)) { continue }
            $uac = 0
            [void][int]::TryParse((Get-Prop $entry "useraccountcontrol"), [ref]$uac)
            $isDisabled = (($uac -band 2) -ne 0)

            $display = Get-Prop $entry "displayname"
            if ([string]::IsNullOrWhiteSpace($display)) { $display = Get-Prop $entry "cn" }

            $results.Add([PSCustomObject]@{
                samAccountName    = $sam
                userPrincipalName = Get-Prop $entry "userprincipalname"
                displayName       = $display
                title             = Get-Prop $entry "title"
                department        = Get-Prop $entry "department"
                email             = Get-Prop $entry "mail"
                phone             = Get-Prop $entry "telephonenumber"
                extension         = Get-Prop $entry "ipphone"
                office            = Get-Prop $entry "physicaldeliveryofficename"
                manager           = Clean-ManagerCn (Get-Prop $entry "manager")
                enabled           = (-not $isDisabled)
            })
        }
    }
    finally {
        $found.Dispose()
    }
}

Write-Host "Exported $($results.Count) Active Directory user(s)." -ForegroundColor Green

$json = $results | ConvertTo-Json -Depth 4
if (-not [string]::IsNullOrWhiteSpace($OutJson)) {
    [System.IO.File]::WriteAllText((Join-Path (Get-Location) $OutJson), $json, (New-Object System.Text.UTF8Encoding $false))
    Write-Host "Saved JSON: $OutJson" -ForegroundColor Green
}

if (-not [string]::IsNullOrWhiteSpace($OutCsv)) {
    $results | Export-Csv -Path $OutCsv -NoTypeInformation -Encoding UTF8
    Write-Host "Saved CSV:  $OutCsv" -ForegroundColor Green
}

if (-not [string]::IsNullOrWhiteSpace($PushUrl)) {
    Write-Host "Uploading directly to $PushUrl ..." -ForegroundColor Cyan
    $resp = Invoke-RestMethod -Uri $PushUrl -Method Post -ContentType "application/json; charset=utf-8" -Body $json
    Write-Host "Sync complete: Imported=$($resp.importedCount), Updated=$($resp.updatedCount), Total=$($resp.totalCount)" -ForegroundColor Green
}
