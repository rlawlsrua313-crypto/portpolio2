@echo off
chcp 65001 >nul
set PYTHONUTF8=1
cd /d "%~dp0"
:loop
python map_server.py >> map_server_err.txt 2>&1
if %errorlevel%==3 (
  echo %date% %time% 이미 실행 중 — 60초 뒤 다시 확인>>map_server_log.txt
  ping -n 61 127.0.0.1 >nul
  goto loop
)
echo %date% %time% 서버 종료 — 10초 뒤 재시작>>map_server_log.txt
ping -n 11 127.0.0.1 >nul
goto loop
