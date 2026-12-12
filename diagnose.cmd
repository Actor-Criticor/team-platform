@echo off
rem Diagnostics for team-platform startup problems.
rem ASCII only - see the note in start-all.cmd.
setlocal
cd /d "%~dp0"

echo === node ===
where node
node -v
echo.

echo === ports 7788 / 7301 ===
netstat -ano | findstr /R ":7788 :7301"
echo.

echo === data dir ===
if exist "%USERPROFILE%\.team-platform" (
  dir /b "%USERPROFILE%\.team-platform"
) else (
  echo no data dir yet - will be created on first run
)
echo.

echo === config.json ===
if exist "%USERPROFILE%\.team-platform\config.json" (
  type "%USERPROFILE%\.team-platform\config.json"
) else (
  echo missing
)
echo.

echo === last teamd log lines ===
for /f "delims=" %%f in ('dir /b /o-d "%USERPROFILE%\.team-platform\logs\teamd-*.log" 2^>nul') do (
  echo --- %%f ---
  powershell -NoProfile -Command "Get-Content ('%USERPROFILE%\.team-platform\logs\%%f') -Tail 10"
  goto :logs_done
)
echo no teamd log yet
:logs_done
echo.

echo === running teamd in FOREGROUND (Ctrl+C to stop) ===
node apps\teamd\main.ts
echo.
echo teamd exited with code %ERRORLEVEL%
pause
