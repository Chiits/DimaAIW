@echo off
cd /d "%~dp0"

:: 1. Verifica se a porta 8000 ja esta em uso
netstat -ano | findstr :8000 | findstr LISTENING >nul 2>&1
if %errorlevel% equ 0 (
    echo Servidor ja esta rodando! Abrindo interface...
    goto :ABRIR_NAVEGADOR
)

echo Iniciando Local AI Gateway em segundo plano...

:: 2. Detecta o Python correto (prioriza .venv ou venv local)
set "PYTHON_CMD=python"
if exist ".venv\Scripts\python.exe" (
    set "PYTHON_CMD=.venv\Scripts\python.exe"
) else if exist "venv\Scripts\python.exe" (
    set "PYTHON_CMD=venv\Scripts\python.exe"
)

:: 3. Sobe o Uvicorn minimizado (sem reload para nao travar processo em background)
start "Local AI Gateway" /min "%PYTHON_CMD%" -m uvicorn main:app --host 127.0.0.1 --port 8000

:: 4. Aguarda a porta 8000 responder antes de abrir o HTML
:AGUARDAR_SERVIDOR
timeout /t 1 /nobreak >nul
netstat -ano | findstr :8000 | findstr LISTENING >nul 2>&1
if %errorlevel% neq 0 goto :AGUARDAR_SERVIDOR

:ABRIR_NAVEGADOR
start "" "%~dp0..\frontend\index.html"
exit