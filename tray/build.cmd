@echo off
rem Rebuilds EurekaRelayTray.exe with the C# compiler that ships with Windows.
cd /d "%~dp0.."
set CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe
"%CSC%" /nologo /target:winexe /optimize+ /codepage:65001 /out:EurekaRelayTray.exe /win32icon:tray\icon.ico /win32manifest:tray\app.manifest /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll tray\Tray.cs
if errorlevel 1 pause
