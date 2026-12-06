@echo off
echo Encerrando Local AI Gateway...

:: 1. Fecha a janela iniciada pelo iniciar_servidor.bat e toda a arvore de processos (/T)
taskkill /FI "WINDOWTITLE eq Local AI Gateway*" /T /F >nul 2>&1

:: 2. Garantia extra: mata qualquer processo que ainda esteja segurando a porta 8000
for /f "tokens=5" %%a in ('netstat -ano ^| findstr :8000 ^| findstr LISTENING') do (
    taskkill /PID %%a /T /F >nul 2>&1
)

echo Servidor encerrado com sucesso!
timeout /t 2 >nul