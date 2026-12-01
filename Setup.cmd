@echo off
rem Double-click to install or update the Muhandes Manager office server (asks for administrator rights).
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile -ExecutionPolicy Bypass -File \"%~dp0deploy\windows\Install-MuhandesManager.ps1\"'"
