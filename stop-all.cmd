@echo off
rem Stop whatever is listening on 7301 (hub), 7788 (teamd) and 7789 (Doubao adapter).
powershell -NoProfile -Command "foreach ($p in 7301,7788,7789) { $c = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue; if ($c) { foreach ($procId in ($c.OwningProcess | Select-Object -Unique)) { try { Stop-Process -Id $procId -Force; Write-Host ('stopped port ' + $p + ' pid ' + $procId) } catch { Write-Host ('failed to stop ' + $procId) } } } else { Write-Host ('port ' + $p + ' free') } }"
pause
