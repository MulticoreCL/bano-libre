@echo off
chcp 65001 >nul
title Baño Libre
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  No se encontro Node.js.
  echo  Instala Node.js 18 o superior desde https://nodejs.org y vuelve a ejecutar este archivo.
  echo.
  pause
  exit /b 1
)

node server.js
echo.
pause
