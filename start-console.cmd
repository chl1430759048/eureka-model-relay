@echo off
cd /d "%~dp0"
node console.mjs %*
if errorlevel 1 pause
