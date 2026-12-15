@echo off
chcp 65001 >nul
cd /d "%~dp0"
python map_schedule.py --delete
pause
