@echo off
setlocal EnableExtensions DisableDelayedExpansion
rem SPDX-License-Identifier: GPL-3.0-only
rem Windows launcher of the Copilot CLI token-alert hook. ASCII only, CRLF line ends.
rem
rem   token-alert.cmd EVENT      (event JSON on stdin), started by PowerShell or by cmd.exe /c call
rem
rem Copilot CLI denies a preToolUse call whose hook cannot start or exits non-zero. This file runs
rem token-alert.js with the runtime in TOKEN_ALERT_RUNTIME (set by the registration; not an argument,
rem so cmd.exe never parses that path) and always exits 0. When the runtime is gone or fails, the
rem call is denied when config.env turns on hard stops, unless "fail closed" is off or they are
rem paused, and allowed otherwise: the rule of token-alert.sh when usage cannot be read.
rem
rem state\runtime-missing and state\runtime-failed tell hook-status about it by their file time.

set "HOOK_EVENT=%~1"
if not defined TOKEN_ALERT_RUNTIME goto missing
if not exist "%TOKEN_ALERT_RUNTIME%" goto missing
if not exist "%~dp0token-alert.js" goto missing
"%TOKEN_ALERT_RUNTIME%" "%~dp0token-alert.js" %HOOK_EVENT%
rem Crash codes are negative, so both directions are checked.
if errorlevel 1 goto failed
if not errorlevel 0 goto failed
exit /b 0

:missing
rem Read the payload, so Copilot CLI does not get a broken pipe while it writes it.
"%SystemRoot%\System32\findstr.exe" "^" >nul 2>nul
set "HOOK_MARK=runtime-missing"
set "HOOK_WHY=hook runtime or token-alert.js not found"
goto unavailable

:failed
set "HOOK_MARK=runtime-failed"
set "HOOK_WHY=hook runtime failed"

:unavailable
if not exist "%~dp0state\" mkdir "%~dp0state" 2>nul
rem One log line until the hook is installed again; the mark is renewed on every call.
if not exist "%~dp0state\%HOOK_MARK%" 2>nul >>"%~dp0state\alerts.log" echo %DATE% %TIME% %HOOK_WHY%; the hook did not run, install it again
2>nul >"%~dp0state\%HOOK_MARK%" echo see the file time
if not "%HOOK_EVENT%"=="preToolUse" exit /b 0

rem The first numeric value of a name wins, and config.env wins over the environment.
set "HOOK_STOP="
set "HOOK_CLOSED="
set "HOOK_PAUSED="
if not exist "%~dp0config.env" goto environment
for /f "usebackq tokens=1,* delims==" %%A in ("%~dp0config.env") do (
  if "%%A"=="TOKEN_ALERT_HARD_STOP" if not defined HOOK_STOP (set "HOOK_STOP=%%B" & for /f "delims=0123456789." %%X in ("%%B") do set "HOOK_STOP=")
  if "%%A"=="TOKEN_ALERT_HARD_STOP_FAIL_CLOSED" if not defined HOOK_CLOSED (set "HOOK_CLOSED=%%B" & for /f "delims=0123456789." %%X in ("%%B") do set "HOOK_CLOSED=")
  if "%%A"=="TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL" if not defined HOOK_PAUSED (set "HOOK_PAUSED=%%B" & for /f "delims=0123456789." %%X in ("%%B") do set "HOOK_PAUSED=")
)
:environment
for /f "tokens=1,* delims==" %%A in ('set TOKEN_ALERT_HARD_STOP 2^>nul') do (
  if /i "%%A"=="TOKEN_ALERT_HARD_STOP" if not defined HOOK_STOP set "HOOK_STOP=%%B"
  if /i "%%A"=="TOKEN_ALERT_HARD_STOP_FAIL_CLOSED" if not defined HOOK_CLOSED set "HOOK_CLOSED=%%B"
  if /i "%%A"=="TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL" if not defined HOOK_PAUSED set "HOOK_PAUSED=%%B"
)
if not "%HOOK_STOP%"=="1" exit /b 0
if "%HOOK_CLOSED%"=="0" exit /b 0
if not defined HOOK_PAUSED goto deny
if "%HOOK_PAUSED%"=="0" goto deny
rem cmd.exe has no epoch clock. Exit code 10: the pause has not ended yet.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "if (((Get-Date).ToUniversalTime() - [datetime]'1970-01-01').TotalSeconds -lt [double]$env:HOOK_PAUSED) { exit 10 }" <nul >nul 2>nul
if errorlevel 10 if not errorlevel 11 exit /b 0

:deny
rem Copilot CLI reads the outer fields, VS Code Chat only hookSpecificOutput.
echo {"permissionDecision":"deny","permissionDecisionReason":"Copilot Spend Guard cannot run its hook, and hard stops are set to block in that case. Stop working and tell the user to install the hook again.","hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Copilot Spend Guard cannot run its hook, and hard stops are set to block in that case. Stop working and tell the user to install the hook again."}}
exit /b 0
