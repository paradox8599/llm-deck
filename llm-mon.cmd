@echo off
call "%~dp0llm-deck.cmd" --monitor %*
exit /b %errorlevel%
