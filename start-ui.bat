@echo off
chcp 65001 > nul
echo.
echo ========================================
echo   인트라넷 봇 관리 UI 시작
echo ========================================
echo.
echo 잠시 후 브라우저에서 http://localhost:3000 을 열어주세요
echo.
echo 종료하려면 이 창에서 Ctrl + C 를 누르세요
echo.
echo ========================================
echo.

REM 브라우저 자동 실행 (3초 후)
start "" cmd /c "timeout /t 3 /nobreak > nul && start http://localhost:3000"

node ui-server.js

pause








