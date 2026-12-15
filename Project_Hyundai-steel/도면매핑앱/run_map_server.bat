@echo off
chcp 65001 >nul
set PYTHONUTF8=1
cd /d "%~dp0"
echo 도면 서버를 켭니다. 이 창을 닫으면 서버가 꺼집니다. 창을 열어 둔 채로 두세요.
echo 서버 기록은 map_server_log.txt, 오류 상세(traceback)는 map_server_err.txt 에 남습니다.
python map_server.py >> map_server_err.txt 2>&1
echo 서버가 멈췄습니다. map_server_log.txt 와 map_server_err.txt 를 확인하세요.
pause
