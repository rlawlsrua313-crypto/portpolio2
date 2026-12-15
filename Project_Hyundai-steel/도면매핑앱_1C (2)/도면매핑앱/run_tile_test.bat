@echo off
chcp 65001 >nul
cd /d "%~dp0"
if "%~1"=="" (
  echo PDF 파일을 이 run_tile_test.bat 위로 끌어다 놓으세요.
  pause
  exit /b 1
)
python tile_test.py "%~1"
pause
