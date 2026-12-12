@echo off
rem NOTE: keep this file ASCII-only. cmd.exe parses .cmd with the OEM/ANSI
rem code page; UTF-8 Chinese bytes here break line parsing and the script
rem aborts silently (the window flashes and closes).
rem Same class of bug as the GBK/UTF-8 path mojibake we hit before.
setlocal
cd /d "%~dp0"
if not exist "logs" mkdir "logs"

echo [1/3] starting hub on http://127.0.0.1:7301 ...
start "team-platform hub" /min cmd /c "node packages\hub\main.ts > logs\hub-launch.log 2>&1"

echo [2/3] starting teamd on http://127.0.0.1:7788 ...
start "team-platform teamd" /min cmd /c "node apps\teamd\main.ts > logs\teamd-launch.log 2>&1"

echo [3/3] waiting for teamd ...
timeout /t 3 >nul

powershell -NoProfile -Command "try { $s = Invoke-RestMethod http://127.0.0.1:7788/api/status -TimeoutSec 4; $p = if ($s.project) { $s.project.name } else { 'none - create or join a project first' }; Write-Host ('OK  teamd is up, project=' + $p) } catch { Write-Host 'FAIL teamd did not respond' }"

echo.
powershell -NoProfile -Command "if (Test-Path 'logs\teamd-launch.log') { $t = Get-Content 'logs\teamd-launch.log' -Tail 15; if ($t) { Write-Host '--- teamd output (tail) ---'; $t } }"

echo.
echo Keep the two minimized windows open. Run stop-all.cmd to stop.
pause
