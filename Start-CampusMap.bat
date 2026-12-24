@echo off
title Interactive 2.5D Workstation & User Map
cd /d "%~dp0"

set PORT=5150
if /I "%1"=="LAN" (
    set ASPNETCORE_URLS=http://0.0.0.0:%PORT%
    echo Starting Campus Map in LAN-accessible mode on port %PORT%...
) else (
    set ASPNETCORE_URLS=http://localhost:%PORT%
    echo Starting Campus Map locally on http://localhost:%PORT%...
)

start "" cmd /c "timeout /t 3 /nobreak >nul && start http://localhost:%PORT%"
dotnet run --project CampusMap.csproj
pause
